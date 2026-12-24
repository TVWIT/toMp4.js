/**
 * Incremental MPEG-TS demuxer for long streams: H.264 video plus AAC (ADTS) or
 * MP3 audio. Push segments as they arrive and take the finished access units;
 * nothing else is kept. PES packets and ADTS frames that cross a segment
 * boundary are joined.
 *
 * Timestamps are 90 kHz ticks, unwrapped across the 33-bit rollover.
 *
 * @module stream/ts-demux
 */
const PACKET = 188;
const WRAP = 2 ** 33;
/** Far past any real access unit; a PES that never ends must not fill the memory. */
const MAX_PES = 64 * 1024 * 1024;

export class UnsupportedMediaError extends Error {
  constructor(message) { super(message); this.name = 'UnsupportedMediaError'; this.code = 'unsupported_media'; }
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const MP3_KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** Parse an MPEG audio Layer III frame header at `i`, or null. */
export function mp3FrameHeader(d, i) {
  if (i + 4 > d.length || d[i] !== 0xFF || (d[i + 1] & 0xE0) !== 0xE0) return null;
  const version = (d[i + 1] >> 3) & 3, layer = (d[i + 1] >> 1) & 3;
  const br = d[i + 2] >> 4, sr = (d[i + 2] >> 2) & 3;
  if (version === 1 || layer !== 1 || br === 0 || br === 15 || sr === 3) return null;
  const v1 = version === 3;
  const sampleRate = MP3_RATES[version][sr];
  const kbps = (v1 ? MP3_KBPS_V1 : MP3_KBPS_V2)[br];
  const size = Math.floor((v1 ? 144000 : 72000) * kbps / sampleRate) + ((d[i + 2] >> 1) & 1);
  const channels = d[i + 3] >> 6 === 3 ? 1 : 2;
  return { sampleRate, channels, size, samples: v1 ? 1152 : 576, kbps, sideInfo: v1 ? (channels === 1 ? 17 : 32) : (channels === 1 ? 9 : 17) };
}

/** Parse an ADTS header at `i`, or null. */
function adtsHeader(d, i) {
  if (i + 7 > d.length || d[i] !== 0xFF || (d[i + 1] & 0xF6) !== 0xF0) return null;
  const sr = (d[i + 2] >> 2) & 15;
  const size = ((d[i + 3] & 3) << 11) | (d[i + 4] << 3) | (d[i + 5] >> 5);
  const header = d[i + 1] & 1 ? 7 : 9;
  if (sr >= AAC_RATES.length || size <= header) return null;
  const ch = ((d[i + 2] & 1) << 2) | (d[i + 3] >> 6);
  return { objectType: (d[i + 2] >> 6) + 1, sampleRate: AAC_RATES[sr], channels: ch === 7 ? 8 : ch, size, header, samples: 1024 };
}

function concat(parts) {
  if (parts.length === 1) return parts[0];
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  n = 0;
  for (const p of parts) { out.set(p, n); n += p.length; }
  return out;
}

/** One PES packet as it comes in. The memory is used again for the next one. */
class Pes {
  constructor() { this.buf = new Uint8Array(65536); this.n = 0; this.need = 0; this.open = false; }
  start() { this.n = 0; this.need = 0; this.open = true; }
  add(d, from, to) {
    const n = this.n + to - from;
    if (n > this.buf.length) {
      const b = new Uint8Array(Math.max(n, this.buf.length * 2));
      b.set(this.buf.subarray(0, this.n));
      this.buf = b;
    }
    this.buf.set(d.subarray(from, to), this.n);
    this.n = n;
  }
}

const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);

export class TsDemuxer {
  constructor() { this.reset(); this.video = []; this.audio = []; }

  /** Forget stream state (at a discontinuity). Finished samples not yet taken are kept. */
  reset() {
    this.pmtPid = -1;
    this.videoPid = -1;
    this.audioPid = -1;
    this.audioCodec = null;
    this.hasPmt = false;
    this._pes = { video: new Pes(), audio: new Pes() };
    this._carry = null; // an incomplete audio frame {data, pts}
    this._nextAudioPts = null;
    this._ref = null;   // last timestamp, for unwrapping
    this._far = null;   // timestamps far from it, until enough of them agree
    this._lastVideo = null;
    this.sps = null;
    this.pps = [];
  }

  /** @param {Uint8Array} data whole TS packets */
  push(data) {
    let o = 0;
    // resync to the first position where two packets line up
    while (o < data.length && !(data[o] === 0x47 && (o + PACKET >= data.length || data[o + PACKET] === 0x47))) o++;
    while (o + PACKET <= data.length) {
      if (data[o] !== 0x47) {
        do o++; while (o < data.length && !(data[o] === 0x47 && (o + PACKET >= data.length || data[o + PACKET] === 0x47)));
        continue;
      }
      this._packet(data, o);
      o += PACKET;
    }
  }

  /** The stream ended (or a discontinuity follows): finish the open PES packets. */
  flush() {
    this._finishPes('video');
    this._finishPes('audio');
    this._carry = null;
  }

  /** Take the finished samples. */
  take() {
    const out = { video: this.video, audio: this.audio };
    this.video = [];
    this.audio = [];
    return out;
  }

  _packet(d, o) {
    if (d[o + 1] & 0x80) return; // transport error
    const pid = ((d[o + 1] & 0x1F) << 8) | d[o + 2];
    const start = (d[o + 1] & 0x40) !== 0;
    const afc = (d[o + 3] >> 4) & 3;
    let p = o + 4;
    const end = o + PACKET;
    if (afc & 2) p += 1 + d[p];
    if (!(afc & 1) || p >= end) return;
    if (pid === 0) { if (start) this._pat(d.subarray(p, end)); return; }
    if (pid === this.pmtPid) { if (start) this._pmt(d.subarray(p, end)); return; }
    const kind = pid === this.videoPid ? 'video' : pid === this.audioPid ? 'audio' : null;
    if (!kind) return;
    if (d[o + 3] & 0xC0) throw new UnsupportedMediaError('The stream is scrambled.');
    const pes = this._pes[kind];
    if (start) {
      this._finishPes(kind);
      pes.start();
      if (end - p >= 6) { const len = (d[p + 4] << 8) | d[p + 5]; if (len) pes.need = len + 6; }
    }
    if (!pes.open) return;
    pes.add(d, p, end);
    if (pes.n > MAX_PES) throw new UnsupportedMediaError('The stream is damaged (a frame that does not end).');
    if (pes.need && pes.n >= pes.need) this._finishPes(kind); // bounded PES: complete
  }

  _pat(s) {
    let o = s[0] + 1;
    if (s[o] !== 0) return;
    const len = ((s[o + 1] & 0x0F) << 8) | s[o + 2];
    const end = Math.min(s.length, o + 3 + len - 4);
    for (o += 8; o + 4 <= end; o += 4) {
      if ((s[o] << 8) | s[o + 1]) { this.pmtPid = ((s[o + 2] & 0x1F) << 8) | s[o + 3]; return; }
    }
  }

  _pmt(s) {
    let o = s[0] + 1;
    if (s[o] !== 2) return;
    const len = ((s[o + 1] & 0x0F) << 8) | s[o + 2];
    const end = Math.min(s.length, o + 3 + len - 4);
    let p = o + 12 + (((s[o + 10] & 0x0F) << 8) | s[o + 11]);
    let video = -1, audio = -1, codec = null;
    for (; p + 5 <= end; p += 5 + (((s[p + 3] & 0x0F) << 8) | s[p + 4])) {
      const type = s[p], pid = ((s[p + 1] & 0x1F) << 8) | s[p + 2];
      if (video < 0 && type === 0x1B) video = pid;
      else if (type === 0x24 || type === 0x01 || type === 0x02) throw new UnsupportedMediaError(type === 0x24 ? 'HEVC in MPEG-TS is not supported.' : 'MPEG-2 video is not supported.');
      else if (audio < 0 && type === 0x0F) { audio = pid; codec = 'aac'; }
      else if (audio < 0 && (type === 0x03 || type === 0x04)) { audio = pid; codec = 'mp3'; }
      else if (audio < 0 && (type === 0x11 || type === 0x81 || type === 0x87)) throw new UnsupportedMediaError('The audio codec (LATM or Dolby) is not supported.');
    }
    this.videoPid = video;
    this.audioPid = audio;
    this.audioCodec = codec;
    this.hasPmt = true;
  }

  _ts(h, o) {
    const raw = (h[o] >> 1 & 7) * 2 ** 30 + (((h[o + 1] << 7) | (h[o + 2] >> 1)) * 2 ** 15) + ((h[o + 3] << 7) | (h[o + 4] >> 1));
    let v = raw;
    if (this._ref !== null) v += Math.round((this._ref - raw) / WRAP) * WRAP;
    return v;
  }

  /** Unwrap against the last timestamp, but not against one damaged timestamp: a far one counts when three agree. */
  _reference(v) {
    const FAR = 60 * 90000;
    if (this._ref === null || Math.abs(v - this._ref) < FAR) { this._ref = v; this._far = null; return; }
    if (this._far && Math.abs(v - this._far.v) < FAR) {
      this._far.v = v;
      if (++this._far.n >= 3) { this._ref = v; this._far = null; }
    } else this._far = { v, n: 1 };
  }

  _finishPes(kind) {
    const pes = this._pes[kind];
    if (!pes.open) return;
    pes.open = false;
    const b = pes.buf.subarray(0, pes.n); // (what is kept of it is copied)
    if (b.length < 9 || b[0] !== 0 || b[1] !== 0 || b[2] !== 1) return;
    let pts = null, dts = null;
    if (b[7] & 0x80) pts = this._ts(b, 9);
    if ((b[7] & 0xC0) === 0xC0) dts = this._ts(b, 14);
    if (pts !== null) this._reference(dts ?? pts);
    const payload = b.subarray(9 + b[8], pes.need ? Math.min(b.length, pes.need) : b.length);
    if (kind === 'video') this._videoPes(payload, pts, dts ?? pts);
    else this._audioPes(payload, pts);
  }

  _videoPes(d, pts, dts) {
    // NAL ranges
    const nals = [];
    let key = false, recovery = false, hasSps = false, i = 0, begin = -1, total = 0;
    const n = d.length;
    const add = (from, to) => {
      while (to > from && d[to - 1] === 0) to--; // trailing zero bytes
      if (to <= from) return;
      const type = d[from] & 0x1F;
      if (type === 9 || type === 12) return; // delimiter, filler
      if (type === 5) key = true;
      else if (type === 6 && d[from + 1] === 6) recovery = true;
      else if (type === 7) {
        hasSps = true;
        const sps = d.slice(from, to);
        if (!same(this.sps, sps)) { this.sps = sps; this.pps = []; this.paramsVersion = (this.paramsVersion || 0) + 1; }
      } else if (type === 8) {
        const pps = d.slice(from, to);
        if (!this.pps.some((x) => same(x, pps))) { this.pps = this.pps.length >= 31 ? [pps] : [...this.pps, pps]; this.paramsVersion = (this.paramsVersion || 0) + 1; }
      }
      nals.push(from, to);
      total += 4 + to - from;
    };
    while (i + 2 < n) {
      if (d[i + 2] > 1) i += 3;
      else if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) {
        if (begin >= 0) add(begin, i);
        begin = i + 3;
        i += 3;
      } else i++;
    }
    if (begin >= 0) add(begin, n);
    if (!nals.length) return;
    const data = new Uint8Array(total);
    let o = 0;
    for (let k = 0; k < nals.length; k += 2) {
      const len = nals[k + 1] - nals[k];
      data[o] = len >>> 24; data[o + 1] = len >>> 16; data[o + 2] = len >>> 8; data[o + 3] = len;
      data.set(d.subarray(nals[k], nals[k + 1]), o + 4);
      o += 4 + len;
    }
    if (pts === null) { // the rest of the previous picture (e.g. a second field)
      const last = this.video[this.video.length - 1];
      if (last && last.data.length + data.length > MAX_PES) throw new UnsupportedMediaError('The stream is damaged (a frame that does not end).');
      if (last) last.data = concat([last.data, data]);
      return;
    }
    this.video.push({ data, pts, dts, key: key || (recovery && hasSps), sps: this.sps, pps: this.pps, params: this.paramsVersion || 0 });
  }

  _audioPes(d, pts) {
    if (this._carry) {
      const c = this._carry;
      this._carry = null;
      const joined = concat([c.data, d]);
      const h = this._header(joined, 0);
      if (h && h.size <= joined.length) {
        this._audioFrame(joined, 0, h, c.pts, c.derived);
        d = joined.subarray(h.size);
      } else if (h && pts === null) { this._carry = { ...c, data: joined }; return; }
    }
    let t = pts ?? this._nextAudioPts;
    if (t === null) return;
    let i = 0, derived = pts === null; // the PES's timestamp is its first frame's; the others' are worked out from it
    while (i < d.length) {
      const h = this._header(d, i);
      if (!h) {
        if (d.length - i < 7) { // maybe a header cut short
          if (d[i] === 0xFF) { this._carry = { data: d.slice(i), pts: t, derived }; return; }
        }
        i++;
        continue;
      }
      if (i + h.size > d.length) { this._carry = { data: d.slice(i), pts: t, derived }; break; }
      this._audioFrame(d, i, h, t, derived);
      derived = true;
      t += h.samples * 90000 / h.sampleRate;
      i += h.size;
    }
    this._nextAudioPts = t;
  }

  _header(d, i) { return this.audioCodec === 'mp3' ? mp3FrameHeader(d, i) : adtsHeader(d, i); }

  _audioFrame(d, i, h, pts, derived) {
    this._nextAudioPts = pts + h.samples * 90000 / h.sampleRate;
    this.audio.push({
      data: d.slice(i + (h.header || 0), i + h.size), pts, derived, codec: this.audioCodec, sampleRate: h.sampleRate,
      channels: h.channels, objectType: h.objectType || 0, samples: h.samples, header: this.audioCodec === 'mp3' ? d.slice(i, i + 4) : null,
    });
  }
}
