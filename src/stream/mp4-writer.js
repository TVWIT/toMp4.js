/**
 * Streaming multi-track MP4 writer.
 *
 * ftyp + mdat (64-bit size, patched at the end) + moov. Media bytes go to the
 * target as they arrive; only compact sample tables stay in memory (about
 * 4 bytes a sample plus the run-length tables: ~6 MB for a 4 h, two-audio-track
 * file). Chunk offsets are written as co64 once any of them passes 4 GiB, and
 * movie/track/edit times as 64-bit when they need it.
 *
 * Every track has its own edit list, so AAC/MP3 priming, B-frame delay and
 * tracks that start late stay in sync:
 *   presentation time = media time - edit.mediaTime + edit.delay
 *
 * @module stream/mp4-writer
 */
import { createBox, createFullBox } from '../muxers/mp4.js';

const MAX32 = 0xFFFFFFFF;

/** A growable typed array. */
export class Growable {
  constructor(Type, initial = 1024) { this._a = new Type(initial); this.length = 0; }
  push(v) {
    if (this.length === this._a.length) {
      const b = new this._a.constructor(this.length * 2);
      b.set(this._a);
      this._a = b;
    }
    this._a[this.length++] = v;
  }
  get(i) { return this._a[i]; }
  get last() { return this._a[this.length - 1]; }
  set last(v) { this._a[this.length - 1] = v; }
}

/** Run-length table of (count, value). */
class Runs {
  constructor(Type) { this.counts = new Growable(Uint32Array, 64); this.values = new Growable(Type, 64); }
  push(v, n = 1) {
    if (this.values.length && this.values.last === v) this.counts.last += n;
    else { this.counts.push(n); this.values.push(v); }
  }
  get length() { return this.values.length; }
}

class Bytes {
  constructor(size) { this.u8 = new Uint8Array(size); this.v = new DataView(this.u8.buffer); this.o = 0; }
  u32(x) { this.v.setUint32(this.o, x); this.o += 4; return this; }
  i32(x) { this.v.setInt32(this.o, x); this.o += 4; return this; }
  u16(x) { this.v.setUint16(this.o, x); this.o += 2; return this; }
  u64(x) { this.v.setBigUint64(this.o, BigInt(x)); this.o += 8; return this; }
  i64(x) { this.v.setBigInt64(this.o, BigInt(x)); this.o += 8; return this; }
}
const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const cstr = (s) => { const b = new TextEncoder().encode(s); const o = new Uint8Array(b.length + 1); o.set(b); return o; };
const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];

/** ISO 639-2 code as the packed 15-bit mdhd language. */
function packLanguage(code) {
  const c = /^[a-z]{3}$/.test(code || '') ? code : 'und';
  return ((c.charCodeAt(0) - 0x60) << 10) | ((c.charCodeAt(1) - 0x60) << 5) | (c.charCodeAt(2) - 0x60);
}

class Track {
  constructor(id, opts) {
    Object.assign(this, {
      id, type: opts.type, timescale: opts.timescale, entries: [...(opts.sampleEntries || [])],
      stsd: opts.stsd || null, // a whole stsd box copied from the source, instead of entries
      width: opts.width || 0, height: opts.height || 0, language: opts.language || 'und',
      name: opts.name || (opts.type === 'video' ? 'Video' : 'Audio'),
      enabled: opts.enabled !== false, alternateGroup: opts.alternateGroup || 0,
      describesVideo: opts.describesVideo === true,
      /** Presentation zero on this track's media clock, or null: the first sample's pts. */
      origin: opts.origin ?? null,
      /** Presented length in seconds (trims encoder padding), or null: to the end of the media. */
      presentedSeconds: null,
    });
    this.sizes = new Growable(Uint32Array);
    this.stts = new Runs(Uint32Array);
    this.ctts = new Runs(Int32Array);
    this.sync = this.type === 'video' ? new Growable(Uint32Array, 256) : null;
    this.chunkOffsets = new Growable(Float64Array, 256);
    this.stsc = []; // [firstChunk, samplesPerChunk, descriptionIndex]
    this.chunkSamples = 0;
    this.chunkDesc = 1;
    this.firstDts = null;
    this.firstPts = Infinity; // smallest composition time
    this.lastDts = 0;
    this.lastDuration = 0;
    this.endPts = -Infinity;
    this.bytes = 0;
    this.anyCtts = false;
    this.anyNegativeCtts = false;
  }
  get count() { return this.sizes.length; }

  closeChunk() {
    if (!this.chunkSamples) return;
    const prev = this.stsc[this.stsc.length - 1];
    if (!prev || prev[1] !== this.chunkSamples || prev[2] !== this.chunkDesc) {
      this.stsc.push([this.chunkOffsets.length, this.chunkSamples, this.chunkDesc]);
    }
    this.chunkSamples = 0;
  }
}

/** How much is collected before a write to the target (each write to disk is a round trip). */
const WRITE_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

export class StreamMp4Writer {
  /**
   * @param {StreamTarget} target
   * @param {{movieTimescale?: number, writeBytes?: number}} [options]
   */
  constructor(target, options = {}) {
    this.target = target;
    this.movieTimescale = options.movieTimescale || 90000;
    this.tracks = [];
    this._buf = new Uint8Array(options.writeBytes || WRITE_BYTES);
    this._fill = 0;
    this._pos = target.position;
    this._open = null; // the track whose chunk is open
    this._started = false;
  }

  /** File offset of the next byte. */
  get position() { return this._pos; }

  addTrack(opts) {
    const t = new Track(this.tracks.length + 1, opts);
    this.tracks.push(t);
    return t;
  }

  /** Register another sample entry (a resolution or audio configuration change); returns its 1-based index. */
  addSampleEntry(track, entry) {
    track.entries.push(entry);
    return track.entries.length;
  }

  async _write(bytes) {
    this._pos += bytes.length;
    let o = 0;
    while (o < bytes.length) {
      const n = Math.min(bytes.length - o, this._buf.length - this._fill);
      this._buf.set(bytes.subarray(o, o + n), this._fill);
      this._fill += n;
      o += n;
      if (this._fill === this._buf.length) await this._flush();
    }
  }
  async _flush() {
    if (!this._fill) return;
    const n = this._fill;
    this._fill = 0;
    await this.target.write(this._buf.subarray(0, n));
  }

  async start() {
    if (this._started) return;
    this._started = true;
    this._mdatStart = this._pos + 32;
    await this._write(createBox('ftyp', ascii('isom'), new Bytes(4).u32(0x200).u8, ascii('isomiso2avc1mp41')));
    this._mdatStart = this._pos;
    await this._write(new Bytes(16).u32(1).u32(0x6D646174).u64(0).u8);
  }

  /**
   * Append one sample.
   * @param {Track} t
   * @param {Uint8Array} data
   * @param {{dts: number, pts?: number, duration: number, key?: boolean, desc?: number}} s in track
   *   timescale units. Decode times must not go backwards; one that does is moved to one tick
   *   after the previous sample (its presentation time is kept).
   */
  async writeSample(t, data, s) {
    if (!this._started) await this.start();
    const desc = s.desc || 1;
    if (this._open !== t || t.chunkDesc !== desc || t.chunkBytes >= CHUNK_BYTES) {
      if (this._open) this._open.closeChunk();
      t.chunkDesc = desc;
      t.chunkBytes = 0;
      t.chunkOffsets.push(this._pos);
      this._open = t;
    }
    const pts = s.pts ?? s.dts;
    let dts = s.dts;
    if (t.firstDts === null) t.firstDts = dts;
    else {
      if (dts <= t.lastDts) dts = t.lastDts + 1;
      t.stts.push(dts - t.lastDts);
    }
    t.lastDts = dts;
    t.lastDuration = s.duration;
    const c = pts - dts;
    if (c !== 0) t.anyCtts = true;
    if (c < 0) t.anyNegativeCtts = true;
    if (t.type === 'video') t.ctts.push(c);
    t.sizes.push(data.length);
    if (t.sync && s.key) t.sync.push(t.count);
    t.chunkSamples++;
    t.chunkBytes += data.length;
    t.bytes += data.length;
    if (pts < t.firstPts) t.firstPts = pts;
    if (pts + s.duration > t.endPts) t.endPts = pts + s.duration;
    await this._write(data);
  }

  /** Hold the last sample until `endPts` (track units). */
  extendTo(t, endPts) {
    if (endPts > t.endPts) {
      t.lastDuration += endPts - t.endPts;
      t.endPts = endPts;
    }
  }

  /** Media and edit timing of a track, in track units / seconds. */
  _timing(t) {
    const mediaDuration = t.lastDts - t.firstDts + t.lastDuration;
    const origin = t.origin ?? t.firstPts;
    const start = Math.max(origin, t.firstPts);
    const delay = Math.max(0, (t.firstPts - origin) / t.timescale);
    const mediaTime = start - t.firstDts;
    let presented = (t.endPts - start) / t.timescale;
    if (t.presentedSeconds !== null) presented = Math.min(presented, Math.max(0, t.presentedSeconds - delay));
    return { mediaDuration, delay, mediaTime, presented };
  }

  _stbl(t) {
    const parts = [];
    parts.push(t.stsd || createFullBox('stsd', 0, 0, new Bytes(4).u32(t.entries.length).u8, ...t.entries));
    t.stts.push(t.lastDuration);
    const runs = (type, r, version, signed) => {
      const b = new Bytes(4 + r.length * 8).u32(r.length);
      for (let i = 0; i < r.length; i++) { b.u32(r.counts.get(i)); signed ? b.i32(r.values.get(i)) : b.u32(r.values.get(i)); }
      return createFullBox(type, version, 0, b.u8);
    };
    parts.push(runs('stts', t.stts, 0, false));
    if (t.anyCtts) parts.push(runs('ctts', t.ctts, t.anyNegativeCtts ? 1 : 0, true));
    if (t.sync && t.sync.length && t.sync.length < t.count) {
      const b = new Bytes(4 + t.sync.length * 4).u32(t.sync.length);
      for (let i = 0; i < t.sync.length; i++) b.u32(t.sync.get(i));
      parts.push(createFullBox('stss', 0, 0, b.u8));
    }
    const sc = new Bytes(4 + t.stsc.length * 12).u32(t.stsc.length);
    for (const [first, n, d] of t.stsc) sc.u32(first).u32(n).u32(d);
    parts.push(createFullBox('stsc', 0, 0, sc.u8));
    const sz = new Bytes(8 + t.count * 4).u32(0).u32(t.count);
    for (let i = 0; i < t.count; i++) sz.u32(t.sizes.get(i));
    parts.push(createFullBox('stsz', 0, 0, sz.u8));
    const n = t.chunkOffsets.length;
    if (n && t.chunkOffsets.last > MAX32) {
      const b = new Bytes(4 + n * 8).u32(n);
      for (let i = 0; i < n; i++) b.u64(t.chunkOffsets.get(i));
      parts.push(createFullBox('co64', 0, 0, b.u8));
    } else {
      const b = new Bytes(4 + n * 4).u32(n);
      for (let i = 0; i < n; i++) b.u32(t.chunkOffsets.get(i));
      parts.push(createFullBox('stco', 0, 0, b.u8));
    }
    return createBox('stbl', ...parts);
  }

  _trak(t) {
    const M = this.movieTimescale;
    const tm = this._timing(t);
    const presented = Math.round(tm.presented * M);
    const delay = Math.round(tm.delay * M);
    const total = presented + delay;

    const wide = total > MAX32;
    const tk = new Bytes(wide ? 92 : 80);
    if (wide) tk.u64(0).u64(0).u32(t.id).u32(0).u64(total); else tk.u32(0).u32(0).u32(t.id).u32(0).u32(total);
    tk.u64(0).u16(0).u16(t.alternateGroup).u16(t.type === 'audio' ? 0x0100 : 0).u16(0);
    for (const m of MATRIX) tk.u32(m);
    tk.u32(t.width * 65536).u32(t.height * 65536);
    const tkhd = createFullBox('tkhd', wide ? 1 : 0, (t.enabled ? 1 : 0) | 2, tk.u8);

    const edits = [];
    if (delay > 0) edits.push([delay, -1]);
    edits.push([presented, tm.mediaTime]);
    const wideEdit = edits.some(([d, m]) => d > MAX32 || m > 0x7FFFFFFF);
    const el = new Bytes(4 + edits.length * (wideEdit ? 20 : 12)).u32(edits.length);
    for (const [d, m] of edits) { if (wideEdit) el.u64(d).i64(m); else el.u32(d).i32(m); el.u16(1).u16(0); }
    const edts = createBox('edts', createFullBox('elst', wideEdit ? 1 : 0, 0, el.u8));

    const wideMedia = tm.mediaDuration > MAX32;
    const md = new Bytes(wideMedia ? 32 : 20);
    if (wideMedia) md.u64(0).u64(0).u32(t.timescale).u64(tm.mediaDuration); else md.u32(0).u32(0).u32(t.timescale).u32(tm.mediaDuration);
    md.u16(packLanguage(t.language)).u16(0);
    const mdhd = createFullBox('mdhd', wideMedia ? 1 : 0, 0, md.u8);
    const hdlr = createFullBox('hdlr', 0, 0, new Uint8Array(4), ascii(t.type === 'video' ? 'vide' : 'soun'), new Uint8Array(12), cstr(t.name));
    const dinf = createBox('dinf', createFullBox('dref', 0, 0, new Bytes(4).u32(1).u8, createFullBox('url ', 0, 1)));
    const head = t.type === 'video' ? createFullBox('vmhd', 0, 1, new Uint8Array(8)) : createFullBox('smhd', 0, 0, new Uint8Array(4));
    const mdia = createBox('mdia', mdhd, hdlr, createBox('minf', head, dinf, this._stbl(t)));

    const parts = [tkhd, edts, mdia];
    if (t.describesVideo) {
      // DASH role "description" (ISO/IEC 23009-1) and Apple's media characteristic for described audio
      parts.push(createBox('udta',
        createFullBox('kind', 0, 0, cstr('urn:mpeg:dash:role:2011'), cstr('description')),
        createBox('tagc', ascii('public.accessibility.describes-video'))));
    }
    return { box: createBox('trak', ...parts), total };
  }

  /** Write the moov and patch the mdat size. Does not close the target. */
  async finish() {
    if (!this._started) throw new Error('StreamMp4Writer: no samples were written');
    if (this._open) this._open.closeChunk();
    const mdatSize = this._pos - this._mdatStart;
    const traks = this.tracks.filter((t) => t.count > 0).map((t) => this._trak(t));
    if (!traks.length) throw new Error('StreamMp4Writer: no samples were written');
    const total = Math.max(...traks.map((x) => x.total));
    const wide = total > MAX32;
    const mv = new Bytes(wide ? 108 : 96);
    if (wide) mv.u64(0).u64(0).u32(this.movieTimescale).u64(total); else mv.u32(0).u32(0).u32(this.movieTimescale).u32(total);
    mv.u32(0x00010000).u16(0x0100).u16(0).u64(0);
    for (const m of MATRIX) mv.u32(m);
    mv.o += 24;
    mv.u32(this.tracks.length + 1);
    await this._write(createBox('moov', createFullBox('mvhd', wide ? 1 : 0, 0, mv.u8), ...traks.map((x) => x.box)));
    await this._flush();
    await this.target.writeAt(this._mdatStart + 8, new Bytes(8).u64(mdatSize).u8);
    return { bytes: this._pos, seconds: total / this.movieTimescale };
  }
}

// ---------------------------------------------------------------- sample entries

/** Bit reader over an RBSP (emulation prevention bytes removed). */
class Bits {
  constructor(nal) {
    const out = new Uint8Array(nal.length);
    let n = 0;
    for (let i = 0, z = 0; i < nal.length; i++) {
      if (z >= 2 && nal[i] === 3) { z = 0; continue; }
      z = nal[i] === 0 ? z + 1 : 0;
      out[n++] = nal[i];
    }
    this.d = out.subarray(0, n);
    this.p = 0;
  }
  bit() { const b = (this.d[this.p >> 3] >> (7 - (this.p & 7))) & 1; this.p++; return b; }
  bits(n) { let v = 0; while (n--) v = v * 2 + this.bit(); return v; }
  ue() { let z = 0; while (z < 32 && this.p < this.d.length * 8 && !this.bit()) z++; return 2 ** z - 1 + this.bits(z); }
  se() { const v = this.ue(); return v & 1 ? (v + 1) / 2 : -v / 2; }
}

/** Width, height and chroma/bit depth of an H.264 SPS (interlaced cropping included). */
export function parseAvcSps(sps) {
  const b = new Bits(sps);
  b.bits(8);
  const profile = b.bits(8);
  b.bits(16);
  b.ue();
  let chroma = 1, depthLuma = 0, depthChroma = 0, separate = 0;
  const high = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile);
  if (high) {
    chroma = b.ue();
    if (chroma === 3) separate = b.bit();
    depthLuma = b.ue();
    depthChroma = b.ue();
    b.bit();
    if (b.bit()) {
      for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) {
        if (!b.bit()) continue;
        let last = 8, next = 8;
        for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
          if (next !== 0) next = (last + b.se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  b.ue();
  const poc = b.ue();
  if (poc === 0) b.ue();
  else if (poc === 1) {
    b.bit(); b.se(); b.se();
    for (let n = Math.min(255, b.ue()); n > 0; n--) b.se(); // (255 is the most there can be)
  }
  b.ue(); b.bit();
  const w = b.ue() + 1, h = b.ue() + 1, frameOnly = b.bit();
  if (!frameOnly) b.bit();
  b.bit();
  let l = 0, r = 0, t = 0, bt = 0;
  if (b.bit()) { l = b.ue(); r = b.ue(); t = b.ue(); bt = b.ue(); }
  const ct = separate ? 0 : chroma;
  const ux = ct === 1 || ct === 2 ? 2 : 1;
  const uy = (ct === 1 ? 2 : 1) * (2 - frameOnly);
  return { profile, high, chroma, depthLuma, depthChroma, width: w * 16 - ux * (l + r), height: h * 16 * (2 - frameOnly) - uy * (t + bt) };
}

/** An `avc1` sample entry for one SPS/PPS set (4-byte NAL lengths). */
export function avcSampleEntry(sps, ppsList) {
  const info = parseAvcSps(sps);
  const pps = Array.isArray(ppsList) ? ppsList : [ppsList];
  const ext = [100, 110, 122, 144].includes(info.profile);
  const c = new Bytes(6 + 2 + sps.length + 1 + pps.reduce((n, p) => n + 2 + p.length, 0) + (ext ? 4 : 0));
  c.u8.set([1, sps[1], sps[2], sps[3], 0xFF, 0xE1]);
  c.o = 6;
  c.u16(sps.length);
  c.u8.set(sps, c.o); c.o += sps.length;
  c.u8[c.o++] = pps.length;
  for (const p of pps) { c.u16(p.length); c.u8.set(p, c.o); c.o += p.length; }
  if (ext) c.u8.set([0xFC | info.chroma, 0xF8 | info.depthLuma, 0xF8 | info.depthChroma, 0], c.o);
  const v = new Bytes(78);
  v.v.setUint16(6, 1);
  v.v.setUint16(24, info.width);
  v.v.setUint16(26, info.height);
  v.v.setUint32(28, 0x00480000);
  v.v.setUint32(32, 0x00480000);
  v.v.setUint16(40, 1);
  v.v.setUint16(74, 0x0018);
  v.v.setInt16(76, -1);
  return { entry: createBox('avc1', v.u8, createBox('avcC', c.u8)), width: info.width, height: info.height };
}

/**
 * An `mp4a` sample entry.
 * @param {{codec: 'aac'|'mp3', sampleRate: number, channels: number, config?: Uint8Array, bitrate?: number}} a
 *   config: the AudioSpecificConfig (AAC)
 */
export function audioSampleEntry(a) {
  const cfg = a.config || new Uint8Array(0);
  const rate = a.bitrate || 128000;
  const dsi = cfg.length ? [0x05, cfg.length, ...cfg] : [];
  const oti = a.codec === 'aac' ? 0x40 : a.sampleRate >= 32000 ? 0x6B : 0x69;
  const be = (x) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255];
  const dec = [0x04, 13 + dsi.length, oti, 0x15, 0, 0, 0, ...be(rate), ...be(rate), ...dsi];
  const es = [0x03, 3 + dec.length + 3, 0, 0, 0, ...dec, 0x06, 1, 2];
  const b = new Bytes(28);
  b.v.setUint16(6, 1);
  b.v.setUint16(16, a.channels);
  b.v.setUint16(18, 16);
  b.v.setUint32(24, a.sampleRate <= 65535 ? a.sampleRate * 65536 : 0);
  return createBox('mp4a', b.u8, createFullBox('esds', 0, 0, Uint8Array.from(es)));
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
/** AudioSpecificConfig bytes for an ADTS stream (or a plain AAC-LC configuration). */
export function aacConfig({ objectType = 2, sampleRate, channels }) {
  const idx = AAC_RATES.indexOf(sampleRate);
  if (idx < 0) throw new Error(`AAC: unsupported sample rate ${sampleRate}`);
  const v = (objectType << 11) | (idx << 7) | ((channels === 8 ? 7 : channels) << 3);
  return Uint8Array.of(v >> 8, v & 255);
}
