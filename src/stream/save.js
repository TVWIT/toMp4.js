/**
 * Where a long download is written, best first:
 *
 *   file    the save dialog (File System Access: Chrome, Edge). Streams to disk; the
 *           browser swaps the file in only when it is closed, so a failed or cancelled
 *           download leaves no partial file.
 *   opfs    the browser's private storage (Safari, Firefox), then an ordinary download
 *           of the finished file. Needs up to twice the space for a moment.
 *   memory  a Blob, for small files where neither exists. Refuses past a limit.
 *
 * All are StreamTargets with two more methods: `abort()` discards everything, and
 * `save(name)` hands the finished file to the viewer (nothing to do for `file`).
 *
 * @module stream/save
 */

export class SaveError extends Error {
  constructor(message, code, cause) { super(message, cause ? { cause } : undefined); this.name = 'SaveError'; this.code = code; }
}

function writeError(e) {
  if (e instanceof SaveError || e?.name === 'AbortError') return e;
  if (e?.name === 'QuotaExceededError') return new SaveError('There is not enough disk space for the file.', 'no_space', e);
  return new SaveError(`The file could not be written: ${e?.message || e}`, 'write_failed', e);
}

/** Safari writes a view's whole ArrayBuffer, not just the view (27.2): hand it exactly the bytes. */
const exact = (b) => (b.byteLength === b.buffer.byteLength ? b : b.slice());

class BaseTarget {
  constructor(kind) { this.kind = kind; this.position = 0; this.state = 'open'; }
  async save() {}
}

/** A FileSystemWritableFileStream (save dialog or OPFS). */
class WritableTarget extends BaseTarget {
  constructor(kind, handle, writable) { super(kind); this.handle = handle; this._w = writable; }
  async write(chunk) {
    try { await this._w.write({ type: 'write', position: this.position, data: exact(chunk) }); } catch (e) { throw writeError(e); }
    this.position += chunk.length;
  }
  async writeAt(position, chunk) {
    try { await this._w.write({ type: 'write', position, data: exact(chunk) }); } catch (e) { throw writeError(e); }
  }
  async close() {
    try { await this._w.close(); } catch (e) { throw writeError(e); }
    this.state = 'closed';
  }
  async abort() {
    if (this.state !== 'open') return;
    this.state = 'aborted';
    try { await this._w.abort(); } catch { /* already gone */ }
  }
}

class PickedFileTarget extends WritableTarget {
  constructor(handle, writable, wasEmpty) { super('file', handle, writable); this._wasEmpty = wasEmpty; }
  async abort() {
    if (this.state !== 'open') return;
    await super.abort();
    // The dialog leaves a 0-byte file where none was. A file the viewer chose to replace still has
    // its old contents: leave it.
    try {
      if (this._wasEmpty && (await this.handle.getFile()).size === 0) await this.handle.remove?.();
    } catch { /* not allowed or already gone */ }
  }
}

const DIR = 'tomp4-downloads';

/** Files in browser storage whose tab has gone (a crash, or a finished download). */
async function cleanUp(dir) {
  let held;
  try { held = new Set((await navigator.locks.query()).held.map((l) => l.name)); } catch { return; } // cannot tell whose files these are: leave them
  for await (const name of dir.keys()) {
    if (!held.has(`${DIR}/${name}`)) await dir.removeEntry(name).catch(() => {});
  }
}

const WORKER = `let h, f;
onmessage = async ({ data: m }) => {
  try {
    if (m.op === 'open') {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle(m.dir, { create: true });
      f = await d.getFileHandle(m.name, { create: true });
      h = await f.createSyncAccessHandle();
    } else if (m.op === 'write') {
      let o = 0;
      while (o < m.data.length) {
        const n = h.write(m.data.subarray(o), { at: m.at + o });
        if (!n) { const e = new Error('no space'); e.name = 'QuotaExceededError'; throw e; }
        o += n;
      }
      m.data.buffer.transfer?.(0);
    } else if (m.op === 'close') { h.flush(); h.close(); }
    postMessage({ id: m.id });
  } catch (e) { postMessage({ id: m.id, error: { name: e.name, message: e.message } }); }
};`;

/** OPFS through a worker's synchronous handle, for browsers without createWritable there. */
class WorkerWritable {
  constructor() {
    this.url = URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' }));
    this.w = new Worker(this.url);
    this.waiting = new Map();
    this.n = 0;
    const fail = (e) => { for (const p of this.waiting.values()) p.reject(e); this.waiting.clear(); };
    this.w.onerror = (e) => fail(new Error(e.message || 'worker failed'));
    this.w.onmessage = ({ data }) => {
      const p = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      if (data.error) p?.reject(Object.assign(new Error(data.error.message), { name: data.error.name }));
      else p?.resolve();
    };
  }
  call(m, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = ++this.n;
      this.waiting.set(id, { resolve, reject });
      this.w.postMessage({ ...m, id }, transfer);
    });
  }
  write({ position, data }) { const d = data.slice(); return this.call({ op: 'write', at: position, data: d }, [d.buffer]); }
  async close() { await this.call({ op: 'close' }); this.end(); }
  async abort() { try { await this.call({ op: 'close' }); } catch { /* not open */ } this.end(); }
  end() { this.w.terminate(); URL.revokeObjectURL(this.url); }
}

class OpfsTarget extends WritableTarget {
  constructor(dir, name, handle, writable, release) {
    super('opfs', handle, writable);
    Object.assign(this, { _dir: dir, _name: name, _release: release });
  }
  async abort() {
    if (this.state === 'removed') return;
    if (this.state === 'open') await super.abort();
    await this.dispose();
  }
  async save(name) {
    const file = await this.handle.getFile();
    this._url = URL.createObjectURL(file);
    clickDownload(this._url, name);
  }
  /** Delete the stored copy. The browser's own download of it may still be copying: call late. */
  async dispose() {
    this.state = 'removed';
    if (this._url) URL.revokeObjectURL(this._url);
    await this._dir.removeEntry(this._name).catch(() => {});
    this._release?.();
  }
}

/** Parts of a Blob, refused past `limit` bytes. */
export class MemoryTarget extends BaseTarget {
  constructor(type, limit = 512 * 1024 * 1024) {
    super('memory');
    this.type = type;
    this.limit = limit;
    this._parts = []; // Blobs, so the browser may keep them out of the page's memory
    this._head = null; // the first write stays in memory for writeAt
  }
  async write(chunk) {
    if (this.position + chunk.length > this.limit) {
      throw new SaveError(`This browser cannot save files over ${Math.round(this.limit / 1048576)} MB. Use a current Chrome, Edge, Safari or Firefox window that is not private.`, 'too_large');
    }
    if (!this._head) this._head = chunk.slice(); else this._parts.push(new Blob([exact(chunk)]));
    this.position += chunk.length;
  }
  async writeAt(position, chunk) {
    if (!this._head || position + chunk.length > this._head.length) throw new Error('MemoryTarget: can only patch the first write');
    this._head.set(chunk, position);
  }
  async close() { this.state = 'closed'; this.blob = new Blob([this._head || new Uint8Array(0), ...this._parts], { type: this.type }); this._parts = []; this._head = null; }
  async abort() { this.state = 'aborted'; this._parts = []; this._head = null; this.blob = null; }
  async save(name) {
    const url = URL.createObjectURL(this.blob);
    clickDownload(url, name);
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }
}

function clickDownload(url, name) {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
}

/** Browsers refuse the save dialog in a frame of another origin than the page's. */
function mayShowDialog() {
  try { return !window.top || window.top === window || Boolean(window.top.document); } catch { return false; }
}

/** 'file' | 'opfs' | 'memory': where this browser would save (OPFS may still refuse in private windows). */
export function saveKind() {
  if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function' && mayShowDialog()) return 'file';
  if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) return 'opfs';
  return 'memory';
}

async function openOpfs(estimatedBytes) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(DIR, { create: true });
  await cleanUp(dir);
  const { quota, usage } = (await navigator.storage.estimate?.().catch(() => null)) || {};
  if (estimatedBytes && quota && estimatedBytes * 1.1 > quota - (usage || 0)) {
    throw new SaveError(`The file needs about ${Math.ceil(estimatedBytes / 1048576)} MB and the browser allows ${Math.floor((quota - (usage || 0)) / 1048576)} MB.`, 'no_space');
  }
  const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let release;
  const lockHeld = navigator.locks ? new Promise((ready) => {
    navigator.locks.request(`${DIR}/${name}`, () => { ready(); return new Promise((r) => { release = r; }); }).catch(() => ready());
  }) : null;
  await lockHeld;
  try {
    const handle = await dir.getFileHandle(name, { create: true });
    let writable;
    if (typeof handle.createWritable === 'function') writable = await handle.createWritable();
    else {
      writable = new WorkerWritable();
      try { await writable.call({ op: 'open', dir: DIR, name }); } catch (e) { writable.end(); throw e; }
    }
    return new OpfsTarget(dir, name, handle, writable, release);
  } catch (e) {
    await dir.removeEntry(name).catch(() => {});
    release?.();
    throw e;
  }
}

/**
 * Open a place to save to. Call it straight from the click: the save dialog needs the gesture.
 * Rejects with an AbortError when the viewer closes the dialog. Where the dialog is not allowed (a frame
 * of another origin, or too late after the click) the file goes to browser storage, unless `prefer` is 'file'.
 * @param {{suggestedName: string, mime?: string, estimatedBytes?: number, prefer?: 'file'|'opfs'|'memory', memoryLimit?: number}} o
 */
export async function openSaveTarget({ suggestedName, mime = 'video/mp4', estimatedBytes, prefer, memoryLimit }) {
  let kind = prefer || saveKind();
  if (kind === 'file') {
    const ext = /\.[a-z0-9]+$/i.exec(suggestedName)?.[0] || '.mp4';
    let handle = null;
    try {
      handle = await window.showSaveFilePicker({ suggestedName, types: [{ accept: { [mime]: [ext] } }] });
    } catch (e) {
      if (prefer || e?.name !== 'SecurityError') throw e;
    }
    if (handle) {
      const wasEmpty = (await handle.getFile()).size === 0;
      return new PickedFileTarget(handle, await handle.createWritable(), wasEmpty);
    }
    kind = 'opfs';
  }
  if (kind === 'opfs') {
    try {
      return await openOpfs(estimatedBytes);
    } catch (e) {
      if (e instanceof SaveError || prefer) throw e; // out of space is out of space; anything else: no OPFS here
    }
  }
  return new MemoryTarget(mime, memoryLimit);
}
