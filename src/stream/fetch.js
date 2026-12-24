/**
 * Fetching for long downloads: retries with backoff, a stall timeout, truncation
 * checks, and ordered parallel prefetch with a bounded buffer.
 *
 * @module stream/fetch
 */

/** A download step failed for good (after its retries). */
export class DownloadError extends Error {
  constructor(message, { code = 'network', status, url, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'DownloadError';
    this.code = code;
    this.status = status;
    this.url = url;
  }
}

/** A URL fit for an error message: no query (signed URLs carry keys there), fragment or login. */
export function cleanUrl(url) {
  const s = String(url);
  if (!/^https?:/i.test(s)) return /^\w+:/.test(s) ? `${s.split(':')[0]}:` : s.replace(/[?#].*$/s, '');
  return s.replace(/[?#].*$/s, '').replace(/^(\w+:\/\/)[^/]*@/, '$1');
}

/**
 * Give a buffer's memory back now. The garbage collector takes its time with big buffers, and a long
 * download makes gigabytes of them; a phone closes the page first. For bytes nothing else looks at.
 */
export function free(bytes) {
  if (bytes.byteLength === bytes.buffer.byteLength) bytes.buffer.transfer?.(0);
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Cancelled', 'AbortError');
}

/** Resolve after `ms`, once the browser is online, or reject on abort. */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const done = (fn) => () => { clearTimeout(t); signal?.removeEventListener('abort', abort); globalThis.removeEventListener?.('online', resume); fn(); };
    const abort = done(() => reject(signal.reason instanceof Error ? signal.reason : new DOMException('Cancelled', 'AbortError')));
    const resume = done(resolve);
    const t = setTimeout(() => { if (globalThis.navigator?.onLine === false) globalThis.addEventListener('online', resume); else resume(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

const RETRYABLE = (s) => s === 408 || s === 425 || s === 429 || s >= 500;

/**
 * GET bytes. Retries network errors, stalls, short bodies and 408/425/429/5xx; a CDN's 404 is
 * retried once (an edge can be behind), other 4xx fail at once.
 * @param {string} url
 * @param {object} [o]
 * @param {[number, number]} [o.range] first and last byte, inclusive
 * @param {boolean} [o.exact] the whole range or a failure: without it a range may end early at the end of the file
 * @param {AbortSignal} [o.signal]
 * @param {number} [o.retries=6]
 * @param {number} [o.stallMs=30000] give up on an attempt that sends nothing for this long
 * @param {{at?: number}} [o.pulse] shared by requests that go out together: on a slow line one can wait long
 *   for its turn, and none has stalled while any of them still gets data
 * @param {number} [o.backoffMs=500] first delay; doubles, at most 15 s
 * @param {typeof fetch} [o.fetch]
 * @returns {Promise<{bytes: Uint8Array, total: number|null}>} total: the file's size, with a range
 */
export async function fetchBytes(url, o = {}) {
  const { range, exact = false, signal, retries = 6, stallMs = 30000, backoffMs = 500, pulse = {} } = o;
  const doFetch = o.fetch || globalThis.fetch;
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let timer, last = performance.now();
    const alive = () => { last = pulse.at = performance.now(); };
    const watch = () => {
      const quiet = performance.now() - Math.max(last, pulse.at || 0);
      if (quiet >= stallMs - 1) ctl.abort(new Error('stalled')); else timer = setTimeout(watch, stallMs - quiet);
    };
    let failure, body, reader;
    try {
      watch();
      const res = await doFetch(url, {
        signal: ctl.signal, credentials: 'omit',
        ...(range ? { headers: { Range: `bytes=${range[0]}-${range[1]}` } } : {}),
      });
      body = res.body;
      if (!res.ok) {
        failure = new DownloadError(`HTTP ${res.status} for ${cleanUrl(url)}`, { code: 'http', status: res.status, url });
        if (!(RETRYABLE(res.status) || (res.status === 404 && attempt < 1))) failure.final = true;
        throw failure;
      }
      let total = null;
      if (range) {
        if (res.status !== 206) {
          failure = new DownloadError(`The server ignored a byte-range request for ${cleanUrl(url)}`, { code: 'no_range', status: res.status, url });
          failure.final = true;
          throw failure;
        }
        total = Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') || '')?.[1]) || null;
      }
      // The fewest bytes a whole body can have. A range is sent as it is (fetch asks for no encoding
      // with one), but may stop at the end of the file. A whole file can be compressed, and then
      // Content-Length is the compressed size; cross-origin the page sees Content-Length and not
      // Content-Encoding. So a longer body is fine, and where the encoding could be hidden so is one
      // shorter by what gzip adds to data it cannot shrink. (Cut connections also fail in the browser.)
      const { least, most } = (() => {
        if (range) {
          const all = range[1] - range[0] + 1;
          const want = exact || total === null ? all : Math.min(all, total - range[0]);
          return { least: exact || total !== null ? want : 0, most: want };
        }
        const len = Number(res.headers.get('content-length')) || 0;
        const encoding = res.headers.get('content-encoding');
        if (encoding && encoding !== 'identity') return { least: 0, most: Infinity };
        const hidden = !encoding && res.type !== 'basic';
        return { least: hidden ? len - 64 - Math.ceil(len / 2048) : len, most: Infinity };
      })();
      const chunks = [];
      let n = 0;
      reader = body?.getReader?.();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          alive();
          chunks.push(value);
          n += value.length;
        }
      } else {
        const b = new Uint8Array(await res.arrayBuffer());
        chunks.push(b);
        n = b.length;
      }
      if (n < least || n > most) {
        throw new DownloadError(`${n < least ? 'Short' : 'Long'} read (${n} bytes, not ${n < least ? least : most}) from ${cleanUrl(url)}`, { code: 'truncated', url });
      }
      if (chunks.length === 1) return { bytes: chunks[0], total };
      const out = new Uint8Array(n);
      let p = 0;
      for (const c of chunks) { out.set(c, p); p += c.length; if (!o.fetch) free(c); }
      return { bytes: out, total };
    } catch (err) {
      throwIfAborted(signal);
      failure = err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // an unread body keeps its connection; three of those and an HTTP/1.1 host stops answering
      if (failure) ctl.abort();
    }
    if (failure.final || attempt >= retries) {
      if (failure instanceof DownloadError) throw failure;
      const why = String(failure?.message || failure).split(url).join(cleanUrl(url));
      throw new DownloadError(`Download failed: ${why} (${cleanUrl(url)})`, { url, cause: failure });
    }
    await pause(Math.min(15000, backoffMs * 2 ** attempt) * (0.75 + Math.random() * 0.5), signal);
  }
}

/** Give the page a turn (a macrotask that background tabs do not throttle). */
export function yieldToPage() {
  if (typeof MessageChannel === 'undefined') return new Promise((r) => setTimeout(r, 0));
  return new Promise((resolve) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => { c.port1.close(); resolve(); };
    c.port2.postMessage(0);
  });
}

/**
 * Run `load(item)` for items in parallel, yielding results in order. At most `concurrency` run at
 * once and at most `maxAhead` results wait for the consumer. No more start once those waiting and
 * those on their way (taken to be of the usual size; big, until one has come) add up to `maxBytes`.
 * Leaving the loop early aborts whatever is in flight.
 * @param {Iterable<any>} items
 * @param {(item: any, signal: AbortSignal) => Promise<any>} load
 */
export async function* prefetchOrdered(items, load, { concurrency = 6, maxAhead = concurrency + 2, maxBytes = 64 * 1024 * 1024, sizeOf = (r) => r?.length || r?.bytes?.length || 0, signal } = {}) {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort(signal.reason);
  if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  const it = items[Symbol.iterator]();
  const slots = []; // in order: {promise, done, size}
  let running = 0, bytes = 0, closed = false;
  let loaded = 0, total = 0; // how many results so far, and their size
  const room = () => slots.length === 0 || bytes + running * (loaded ? total / loaded : maxBytes / 4) < maxBytes;
  const fill = () => {
    while (!closed && running < concurrency && slots.length < maxAhead && room()) {
      const { done, value } = it.next();
      if (done) { closed = true; return; }
      const slot = { size: 0 };
      running++;
      slot.promise = load(value, ctl.signal).then(
        (r) => { slot.size = sizeOf(r); bytes += slot.size; total += slot.size; loaded++; running--; fill(); return r; },
        (e) => { running--; closed = true; throw e; },
      );
      slot.promise.catch(() => {}); // reported when the consumer reaches it
      slots.push(slot);
    }
  };
  try {
    for (;;) {
      fill();
      if (!slots.length) return;
      const r = await slots[0].promise;
      bytes -= slots.shift().size;
      yield r;
      throwIfAborted(signal);
    }
  } finally {
    closed = true;
    signal?.removeEventListener('abort', onAbort);
    ctl.abort(new DOMException('Cancelled', 'AbortError'));
  }
}
