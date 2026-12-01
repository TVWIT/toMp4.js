/**
 * A published MP4 (byte-range requests) as a timed sample source for long
 * downloads. Only the moov stays in memory; media is fetched a few seconds at a
 * time, in parallel, whether or not the file is interleaved. Sample entries are
 * copied as they are, so any video codec works.
 *
 * Times are presentation times (the file's edit lists are applied).
 *
 * @module stream/mp4-source
 */
import { findBox, findAllBoxes, boxType, parseElst, parseMdhd, parseMp4a, parseMvhdTimescale, parseTkhd } from '../parsers/mp4.js';
import { fetchBytes, prefetchOrdered } from './fetch.js';
import { frameSeconds } from './hls-source.js';
import { UnsupportedMediaError, mp3FrameHeader } from './ts-demux.js';

const BATCH_SECONDS = 6;
const BATCH_BYTES = 8 * 1024 * 1024;
const GAP = 128 * 1024;
/** Far past any real file (a 24 h file's index is about 60 MB); a damaged size must not be fetched or walked. */
const MAX_MOOV = 256 * 1024 * 1024, MAX_SAMPLES = 2 ** 25;

/** One trak: header facts, and a cursor over its sample tables that needs no per-sample objects. */
class Mp4Track {
  constructor(moov, trak, movieTimescale) {
    const inside = (type, b) => findBox(moov, type, b.offset + 8, b.offset + b.size);
    const need = (type, b) => {
      const r = inside(type, b);
      if (!r) throw new UnsupportedMediaError(`The MP4 has no ${type} box.`);
      return r;
    };
    const mdia = need('mdia', trak);
    this.type = boxType(moov, need('hdlr', mdia).offset + 16);
    const mdhd = parseMdhd(moov, need('mdhd', mdia).offset);
    this.timescale = mdhd.timescale;
    this.duration = mdhd.duration;
    const tk = need('tkhd', trak);
    Object.assign(this, (({ width, height }) => ({ width, height }))(parseTkhd(moov, tk.offset)));
    this.enabled = (moov[tk.offset + 11] & 1) === 1;
    if (this.type !== 'vide' && this.type !== 'soun') return;
    const stbl = need('stbl', need('minf', mdia));
    const stsd = need('stsd', stbl);
    this.stsd = moov.slice(stsd.offset, stsd.offset + stsd.size);
    const v = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
    const ROW = { stts: 8, ctts: 8, stsc: 12, stss: 4, stco: 4, co64: 8 };
    const table = (type) => {
      const b = inside(type, stbl);
      if (b && v.getUint32(b.offset + 12) * ROW[type] > b.size - 16) throw new UnsupportedMediaError(`The MP4 is damaged (${type}).`);
      return b ? { at: b.offset + 16, n: v.getUint32(b.offset + 12), version: moov[b.offset + 8], box: b } : null;
    };
    this.v = v;
    this.stts = table('stts');
    this.ctts = table('ctts');
    this.stsc = table('stsc');
    this.stss = table('stss');
    const stsz = inside('stsz', stbl);
    if (!stsz || !this.stts || !this.stsc) throw new UnsupportedMediaError('The MP4 sample tables are incomplete.');
    this.fixedSize = v.getUint32(stsz.offset + 12);
    this.count = v.getUint32(stsz.offset + 16);
    this.sizesAt = stsz.offset + 20;
    if (this.count > MAX_SAMPLES || (!this.fixedSize && this.count * 4 > stsz.size - 20)) throw new UnsupportedMediaError('The MP4 is damaged (stsz).');
    this.stco = table('stco');
    this.co64 = this.stco ? null : table('co64');
    if (!this.stco && !this.co64) throw new UnsupportedMediaError('The MP4 has no chunk offsets.');

    const edts = inside('edts', trak);
    const elst = edts ? inside('elst', edts) : null;
    const edits = elst ? parseElst(moov, elst.offset) : [];
    const media = edits.filter((e) => e.mediaTime !== -1);
    if (media.length > 1 || media.some((e) => e.mediaRate !== 1)) throw new UnsupportedMediaError('The MP4 has a multi-part edit list.');
    let empty = 0;
    for (const e of edits) { if (e.mediaTime !== -1) break; empty += e.segmentDuration / movieTimescale; }
    /** Added to composition times (track units) to get presentation times. */
    this.shift = Math.round(empty * this.timescale) - (media[0]?.mediaTime || 0);
  }

  /** @returns a function giving the next sample {offset, size, dts, pts, duration, key, desc} or null */
  cursor() {
    const { v, stts, ctts, stsc, stss, count, fixedSize, sizesAt } = this;
    const offs = this.stco || this.co64;
    let i = 0, dts = this.shift, tt = 0, ttLeft = stts.n ? v.getUint32(stts.at) : 0;
    let ct = 0, ctLeft = ctts?.n ? v.getUint32(ctts.at) : 0;
    // a composition offset far from those on both sides of it is damaged: the one before it stands in
    const far = Math.max(2 * this.timescale, 4 * (stts.n ? v.getUint32(stts.at + 4) : 0)), raw = (k) => v.getInt32(ctts.at + k * 8 + 4);
    let lastOffset = null;
    const offset = (k) => {
      const x = raw(k);
      const around = [k > 0 ? lastOffset ?? raw(k - 1) : null, k + 1 < ctts.n ? raw(k + 1) : null].filter((y) => y !== null);
      if (around.length && around.every((y) => Math.abs(x - y) > far)) { (this.badOffsets ||= new Set()).add(k); return (lastOffset = around[0]); }
      return (lastOffset = x);
    };
    let chunk = -1, inChunk = 0, sc = -1, at = 0, sync = 0, desc = 1;
    const perChunk = () => {
      while (sc + 1 < stsc.n && v.getUint32(stsc.at + (sc + 1) * 12) <= chunk + 1) sc++;
      desc = v.getUint32(stsc.at + sc * 12 + 8) || 1;
      return v.getUint32(stsc.at + sc * 12 + 4);
    };
    return () => {
      if (i >= count) return null;
      while (inChunk === 0) {
        chunk++;
        if (chunk >= offs.n) return null;
        at = this.stco ? v.getUint32(offs.at + chunk * 4) : Number(v.getBigUint64(offs.at + chunk * 8));
        inChunk = perChunk();
      }
      while (ttLeft === 0 && tt + 1 < stts.n) { tt++; ttLeft = v.getUint32(stts.at + tt * 8); }
      const duration = v.getUint32(stts.at + tt * 8 + 4);
      let cto = 0;
      if (ctts?.n) {
        while (ctLeft === 0 && ct + 1 < ctts.n) { ct++; ctLeft = v.getUint32(ctts.at + ct * 8); }
        cto = offset(ct);
        ctLeft--;
      }
      let key = !stss;
      if (stss) {
        while (sync < stss.n && v.getUint32(stss.at + sync * 4) < i + 1) sync++;
        key = sync < stss.n && v.getUint32(stss.at + sync * 4) === i + 1;
      }
      const size = fixedSize || v.getUint32(sizesAt + i * 4);
      const s = { offset: at, size, dts, pts: dts + cto, duration, key, desc };
      at += size;
      dts += duration;
      ttLeft--;
      inChunk--;
      i++;
      return s;
    };
  }
}

/** Walk one track's and the other's samples together, in time order, as fetchable batches. */
function* planBatches(video, audio) {
  const nextV = video?.cursor(), nextA = audio?.cursor();
  let v = nextV?.() || null, a = nextA?.() || null;
  let start = null;
  while (v || a) {
    const tv = v ? v.dts / video.timescale : Infinity, ta = a ? a.dts / audio.timescale : Infinity;
    start = Math.min(tv, ta);
    const batch = { video: [], audio: [] };
    let bytes = 0;
    for (;;) {
      const x = v ? v.dts / video.timescale : Infinity, y = a ? a.dts / audio.timescale : Infinity;
      const t = Math.min(x, y);
      if (t === Infinity || t >= start + BATCH_SECONDS || (bytes >= BATCH_BYTES)) break;
      if (x <= y) { batch.video.push(v); bytes += v.size; v = nextV(); }
      else { batch.audio.push(a); bytes += a.size; a = nextA(); }
    }
    yield batch;
  }
}

/** Byte ranges covering the samples, joining those at most GAP apart. */
function ranges(samples) {
  const out = [];
  for (const s of [...samples].sort((a, b) => a.offset - b.offset)) {
    const last = out[out.length - 1];
    if (last && s.offset <= last.end + GAP) last.end = Math.max(last.end, s.offset + s.size);
    else out.push({ start: s.offset, end: s.offset + s.size });
  }
  return out;
}

export class Mp4RangeSource {
  /** @param {string} url @param {object} [o] - { fetch, concurrency, retries, stallMs, backoffMs, audioOnly } */
  constructor(url, o = {}) {
    this.url = url;
    this.o = o;
    this.warnings = [];
    this.origin = 0;
  }

  async _range(from, to, signal, exact = true) { // inclusive
    const { fetch, retries, stallMs, backoffMs } = this.o;
    return fetchBytes(this.url, { range: [from, to], exact, fetch, retries, stallMs, backoffMs, signal });
  }

  async open(signal) {
    let pos = 0, total = null, moov = null;
    for (let guard = 0; guard < 200 && !moov; guard++) {
      const r = await this._range(pos, pos + 65535, signal, false);
      total = r.total ?? total;
      const b = r.bytes, v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      let o = 0;
      while (o + 16 <= b.length) {
        let size = v.getUint32(o);
        const type = boxType(b, o + 4);
        if (size === 1) size = Number(v.getBigUint64(o + 8));
        else if (size === 0) size = total === null ? Infinity : total - pos - o;
        if (size < 8) throw new UnsupportedMediaError('Not an MP4 file.');
        if (type === 'moof') throw new UnsupportedMediaError('Fragmented MP4 files are not supported.');
        if (type === 'moov') {
          if (size > MAX_MOOV) throw new UnsupportedMediaError('The MP4 index is too large.');
          moov = size <= b.length - o ? b.slice(o, o + size) : (await this._range(pos + o, pos + o + size - 1, signal)).bytes;
          break;
        }
        o += size;
      }
      pos += o;
      if (!moov && (o < 8 || !Number.isSafeInteger(pos) || (total !== null && pos >= total))) throw new UnsupportedMediaError('The MP4 has no moov box.');
    }
    if (!moov) throw new UnsupportedMediaError('The MP4 has no moov box.');
    this.size = total;
    if (findBox(moov, 'mvex', 8)) throw new UnsupportedMediaError('Fragmented MP4 files are not supported.');
    const M = parseMvhdTimescale(moov);
    const tracks = findAllBoxes(moov, 'trak', 8).map((t) => new Mp4Track(moov, t, M));
    this._v = tracks.find((t) => t.type === 'vide' && t.count > 0) || null;
    const sound = tracks.filter((t) => t.type === 'soun' && t.count > 0);
    this._a = sound.find((t) => t.enabled) || sound[0] || null;
    if (!this._v && !this._a) throw new UnsupportedMediaError('The MP4 has no video or audio.');
    this.video = this._v ? { timescale: this._v.timescale, width: this._v.width, height: this._v.height, stsd: this._v.stsd } : null;
    if (this._v) {
      const next = this._v.cursor(), dts = [];
      for (let s; dts.length < 300 && (s = next());) dts.push(s.dts / this._v.timescale);
      this.frameSeconds = frameSeconds(dts);
    }
    this.duration = Math.max(0, ...[this._v, this._a].filter(Boolean).map((t) => (t.duration + t.shift) / t.timescale));
    this.audio = null;
    if (this._a) {
      const stsd = this._a.stsd;
      const type = boxType(stsd, 20);
      const m = type === 'mp4a' ? parseMp4a(stsd, 16) : null;
      if (m?.asc?.bytes && [2, 5, 29].includes(m.asc.objectType)) {
        this.audio = { codec: 'aac', sampleRate: m.asc.sampleRate, channels: m.asc.channelConfiguration || m.channels, config: m.asc.bytes, samplesPerFrame: 1024, stsd };
      } else if (type === '.mp3' || [0x69, 0x6B].includes(m?.objectTypeIndication)) {
        const first = this._a.cursor()();
        const h = mp3FrameHeader((await this._range(first.offset, first.offset + first.size - 1, signal)).bytes, 0);
        if (!h) throw new UnsupportedMediaError('The MP4’s MP3 audio could not be read.');
        this.audio = { codec: 'mp3', sampleRate: h.sampleRate, channels: h.channels, config: null, samplesPerFrame: h.samples, stsd };
      } else throw new UnsupportedMediaError(`The audio codec (${type}) is not supported.`);
    }
    return this;
  }

  async _load(batch, signal) {
    const { _a: A } = this;
    const all = [...batch.video, ...batch.audio];
    const parts = await Promise.all(ranges(all).map(async (r) => ({ ...r, bytes: (await this._range(r.start, r.end - 1, signal)).bytes })));
    const data = (s) => {
      const p = parts.find((x) => s.offset >= x.start && s.offset + s.size <= x.end);
      return p.bytes.subarray(s.offset - p.start, s.offset - p.start + s.size);
    };
    return {
      bytes: parts.reduce((n, p) => n + p.bytes.length, 0),
      video: batch.video.map((s) => ({ data: data(s), pts: s.pts, dts: s.dts, duration: s.duration, key: s.key, desc: s.desc })),
      audio: batch.audio.map((s) => ({ data: data(s), time: s.pts / A.timescale, channels: this.audio.channels, header: null })),
    };
  }

  async sampleAudio(n, signal) {
    const A = this._a;
    if (!A) return [];
    const total = A.count, run = Math.ceil(6 * this.audio.sampleRate / this.audio.samplesPerFrame);
    const starts = Array.from({ length: n }, (_, i) => Math.max(0, Math.floor((i + 0.5) * total / n - run / 2)));
    const runs = starts.map(() => []);
    const next = A.cursor();
    for (let i = 0, s; (s = next()); i++) starts.forEach((b, k) => { if (i >= b && i < b + run) runs[k].push(s); });
    const out = [];
    for await (const r of prefetchOrdered(runs.filter((x) => x.length), (x, sig) => this._load({ video: [], audio: x }, sig), { concurrency: 4, signal })) out.push(r.audio);
    return out;
  }

  async *batches(signal) {
    const { concurrency = 4, maxAhead, maxBytes } = this.o;
    const plan = planBatches(this.o.audioOnly ? null : this._v, this._a);
    yield* prefetchOrdered(plan, (b, sig) => this._load(b, sig), { concurrency, maxAhead, maxBytes, sizeOf: (r) => r.bytes, signal });
    const bad = this._v?.badOffsets?.size;
    if (bad) this.warnings.push(`${bad} damaged video composition offsets were replaced by their neighbours'.`);
  }
}
