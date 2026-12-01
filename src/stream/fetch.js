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

export function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Cancelled', 'AbortError');
}

/** Resolve after `ms`, when the browser is back online, or reject on abort. */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const done = (fn) => () => { clearTimeout(t); signal?.removeEventListener('abort', abort); fn(); };
    const abort = done(() => reject(signal.reason instanceof Error ? signal.reason : new DOMException('Cancelled', 'AbortError')));
    const t = setTimeout(done(resolve), ms);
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
 * @param {AbortSignal} [o.signal]
 * @param {number} [o.retries=6]
 * @param {number} [o.stallMs=30000] give up on an attempt that sends nothing for this long
 * @param {number} [o.backoffMs=500] first delay; doubles, at most 15 s
 * @param {typeof fetch} [o.fetch]
 * @returns {Promise<{bytes: Uint8Array, total: number|null}>} total: the file's size, with a range
 */
export async function fetchBytes(url, o = {}) {
  const { range, signal, retries = 6, stallMs = 30000, backoffMs = 500 } = o;
  const doFetch = o.fetch || globalThis.fetch;
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let timer;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(new Error('stalled')), stallMs); };
    let failure, body, reader;
    try {
      alive();
      const res = await doFetch(url, {
        signal: ctl.signal, credentials: 'omit',
        ...(range ? { headers: { Range: `bytes=${range[0]}-${range[1]}` } } : {}),
      });
      body = res.body;
      if (!res.ok) {
        failure = new DownloadError(`HTTP ${res.status} for ${url}`, { code: 'http', status: res.status, url });
        if (!(RETRYABLE(res.status) || (res.status === 404 && attempt < 1))) failure.final = true;
        throw failure;
      }
      let total = null;
      if (range) {
        if (res.status !== 206) {
          failure = new DownloadError(`The server ignored a byte-range request for ${url}`, { code: 'no_range', status: res.status, url });
          failure.final = true;
          throw failure;
        }
        total = Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') || '')?.[1]) || null;
      }
      const expected = range ? (total !== null ? Math.min(range[1], total - 1) : range[1]) - range[0] + 1
        : res.headers.get('content-encoding') ? null : Number(res.headers.get('content-length')) || null;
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
      if (expected !== null && n !== expected && !(range && total === null && n < expected)) {
        throw new DownloadError(`Short read (${n} of ${expected} bytes) from ${url}`, { code: 'truncated', url });
      }
      if (chunks.length === 1) return { bytes: chunks[0], total };
      const out = new Uint8Array(n);
      let p = 0;
      for (const c of chunks) { out.set(c, p); p += c.length; }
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
      throw new DownloadError(`Download failed: ${failure?.message || failure} (${url})`, { url, cause: failure });
    }
    await pause(Math.min(15000, backoffMs * 2 ** attempt) * (0.75 + Math.random() * 0.5), signal);
  }
}

/**
 * Run `load(item)` for items in parallel, yielding results in order. At most `concurrency` run at
 * once and at most `maxAhead` results (or `maxBytes` of them) wait for the consumer. Leaving the
 * loop early aborts whatever is in flight.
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
  const fill = () => {
    while (!closed && running < concurrency && slots.length < maxAhead && (bytes < maxBytes || slots.length === 0)) {
      const { done, value } = it.next();
      if (done) { closed = true; return; }
      const slot = { size: 0 };
      running++;
      slot.promise = load(value, ctl.signal).then(
        (r) => { slot.size = sizeOf(r); bytes += slot.size; running--; fill(); return r; },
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
