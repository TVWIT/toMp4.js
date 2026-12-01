/**
 * Audio codecs for described downloads: WebCodecs decode and AAC encode, with the
 * library's own MP3 encoder where a browser has no AAC encoder (Firefox, Chrome on
 * Linux). Nothing here assumes a codec's delay: the decoder is measured with a known
 * AAC stream and the encoder by encoding and decoding a pulse, so what each browser
 * does with priming samples cannot shift the sound.
 *
 * @module described/codecs
 */
import { Mp3Encoder } from '../mp3/encoder.js';
import { mp3FrameHeader, UnsupportedMediaError } from '../stream/ts-demux.js';
import { aacConfig } from '../stream/mp4-writer.js';
import { toChannels } from './mix.js';

/** Encoder + decoder delay of the MP3 encoder, in samples (measured with ffmpeg's decoder). */
export const MP3_DELAY = 1057;

/** Give the page a turn (a macrotask that background tabs do not throttle). */
export function yieldToPage() {
  if (typeof MessageChannel === 'undefined') return new Promise((r) => setTimeout(r, 0));
  return new Promise((resolve) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => { c.port1.close(); resolve(); };
    c.port2.postMessage(0);
  });
}

/** Planar float32 channels of an AudioData, whatever its format. */
function planes(data) {
  const n = data.numberOfFrames, ch = data.numberOfChannels;
  const out = Array.from({ length: ch }, () => new Float32Array(n));
  try {
    for (let c = 0; c < ch; c++) data.copyTo(out[c], { planeIndex: c, format: 'f32-planar' });
    return out;
  } catch { /* no conversion in this browser */ }
  const fmt = data.format || 'f32', planar = fmt.endsWith('-planar'), base = fmt.replace('-planar', '');
  const [Type, scale, zero] = { u8: [Uint8Array, 1 / 128, 128], s16: [Int16Array, 1 / 32768, 0], s32: [Int32Array, 1 / 2147483648, 0], f32: [Float32Array, 1, 0] }[base];
  const raw = Array.from({ length: planar ? ch : 1 }, (_, p) => {
    const a = new Type(planar ? n : n * ch);
    data.copyTo(a, { planeIndex: p });
    return a;
  });
  for (let c = 0; c < ch; c++) for (let i = 0; i < n; i++) out[c][i] = ((planar ? raw[c][i] : raw[0][i * ch + c]) - zero) * scale;
  return out;
}

function waitDequeue(codec, sizeOf, limit, failed) {
  return new Promise((resolve) => {
    let t;
    const check = () => {
      if (!failed() && codec.state === 'configured' && sizeOf() > limit) return;
      codec.removeEventListener?.('dequeue', check);
      clearInterval(t);
      resolve();
    };
    codec.addEventListener?.('dequeue', check);
    t = setInterval(check, 'ondequeue' in codec ? 1000 : 10);
    check();
  });
}

const QUEUE = 64;        // frames in flight
const MAX_BAD_FRAMES = 50; // in a row

/**
 * Decodes one programme track to one continuous run of planar PCM: each frame in gives exactly
 * one frame of PCM out, at its place. A frame the decoder rejects becomes silence.
 */
export class WebDecoder {
  /** @param {{codec: 'aac'|'mp3', config?: Uint8Array, sampleRate: number, channels: number, samplesPerFrame: number, offset?: number}} o */
  constructor(o) {
    this.o = o;
    this.offset = o.offset || 0; // samples the decoder adds (+) or drops (-) at its start
    this.blocks = [];
    this.pending = []; // frames given and not yet produced
    this.bad = 0;
    this.badInRow = 0;
    this.outRate = null;
    this.outChannels = null;
    this._frames = 0;   // frames accounted for before this session
    this._got = 0;      // samples this session
    this._perFrame = null;
    this._error = null;
    this._open();
  }

  _open() {
    const { codec, config, sampleRate, channels } = this.o;
    this._got = 0;
    this._fresh = true;
    this._error = null;
    this._ts = 0;
    const dec = new AudioDecoder({
      output: (d) => { if (dec === this.dec) this._output(d); else d.close(); },
      error: (e) => { if (dec === this.dec) this._error = e; },
    });
    this.dec = dec;
    const cfg = { codec: codec === 'mp3' ? 'mp3' : `mp4a.40.${config[0] >> 3}`, sampleRate, numberOfChannels: channels };
    if (config) cfg.description = config;
    dec.configure(cfg);
  }

  _output(d) {
    const p = planes(d);
    const rate = d.sampleRate;
    d.close();
    if (this.outRate === null) {
      this.outRate = rate;
      this.outChannels = p.length;
      this._perFrame = Math.round(this.o.samplesPerFrame * rate / this.o.sampleRate);
    }
    let block = p;
    if (this._fresh) { // line the session up with its first frame
      this._fresh = false;
      const off = Math.round(this.offset * rate / this.o.sampleRate);
      if (off < 0) this._append(this.outChannels, -off);
      else if (off > 0) this._skip = off;
    }
    if (this._skip) {
      const k = Math.min(this._skip, block[0].length);
      this._skip -= k;
      block = block.map((c) => c.subarray(k));
    }
    if (block[0].length) {
      this.blocks.push(toChannels(block, this.outChannels));
      this._got += block[0].length;
    }
    this._settle();
  }

  _append(channels, n) {
    this.blocks.push(Array.from({ length: channels }, () => new Float32Array(n)));
    this._got += n;
  }

  /** Forget the frames whose PCM has arrived. */
  _settle() {
    const done = Math.floor(this._got / this._perFrame);
    if (done > this._done) {
      this.pending.splice(0, Math.min(this.pending.length, done - this._done));
      this._done = done;
      this.badInRow = 0;
    }
  }
  _done = 0;
  _skip = 0;

  /** The decoder failed: replace its first unfinished frame by silence and go on with the rest. */
  _recover() {
    const err = this._error;
    this.bad++;
    if (++this.badInRow > MAX_BAD_FRAMES) throw new UnsupportedMediaError(`The browser cannot decode this audio (${err?.message || err}).`);
    if (this._perFrame === null) { // nothing decoded yet: assume the coded rate
      this.outRate = this.o.sampleRate;
      this.outChannels = this.o.channels;
      this._perFrame = this.o.samplesPerFrame;
    }
    const partial = this._got - this._done * this._perFrame;
    const rest = this.pending.slice(1);
    this._append(this.outChannels, this._perFrame - partial);
    this.pending = [];
    this._done = 0;
    this._skip = 0;
    this._open();
    for (const f of rest) this._feed(f);
  }

  _feed(f) {
    this.pending.push(f);
    try {
      this.dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(this._ts), data: f.data }));
    } catch (e) { this._error ||= e; }
    this._ts += this.o.samplesPerFrame / this.o.sampleRate * 1e6;
  }

  async push(frames) {
    for (const f of frames) {
      if (this._error) this._recover();
      this._feed(f);
      if (this.dec.decodeQueueSize > QUEUE) await waitDequeue(this.dec, () => this.dec.decodeQueueSize, QUEUE / 2, () => this._error);
    }
    if (this._error) this._recover();
  }

  take() { const b = this.blocks; this.blocks = []; return b; }

  async finish() {
    for (;;) {
      if (this._error) { this._recover(); continue; }
      try { await this.dec.flush(); } catch (e) { this._error ||= e; }
      if (!this._error) break;
    }
    if (this._perFrame && this.pending.length) { // frames the decoder kept (its own end trimming)
      const missing = this.pending.length * this._perFrame - (this._got - this._done * this._perFrame);
      if (missing > 0) this._append(this.outChannels, missing);
    }
    this.close();
  }

  close() { const d = this.dec; this.dec = null; if (d && d.state !== 'closed') d.close(); }
}

/** The AudioSpecificConfig in a decoder description: the bytes themselves, or inside an ES descriptor (Safari). */
export function audioSpecificConfig(d) {
  if (d[0] !== 0x03) return d;
  let i = 0;
  const tag = () => {
    const t = d[i++];
    let n = 0;
    for (let k = 0; k < 4; k++) { const b = d[i++]; n = (n << 7) | (b & 127); if (!(b & 128)) break; }
    return [t, n];
  };
  while (i < d.length) {
    const [t, n] = tag();
    if (t === 0x03) { const f = d[i + 2]; i += 3 + (f & 0x80 ? 2 : 0) + (f & 0x40 ? 1 + d[i + 3] : 0) + (f & 0x20 ? 2 : 0); }
    else if (t === 0x04) i += 13;
    else if (t === 0x05) return d.slice(i, i + n);
    else i += n;
  }
  return null;
}

/** AAC frames through WebCodecs. `delay` is the measured priming, in samples. */
export class WebAacEncoder {
  constructor({ sampleRate, channels, bitrate, delay = 0 }) {
    Object.assign(this, { kind: 'aac', sampleRate, channels, bitrate, delay, samplesPerFrame: 1024, config: null });
    this.frames = [];
    this._n = 0;
    this._error = null;
    this.enc = new AudioEncoder({
      output: (chunk, meta) => {
        const d = meta?.decoderConfig?.description;
        if (d && !this.config) this.config = audioSpecificConfig(new Uint8Array(d instanceof ArrayBuffer ? d : d.buffer, d.byteOffset || 0, d.byteLength).slice());
        const b = new Uint8Array(chunk.byteLength);
        chunk.copyTo(b);
        this.frames.push(this._raw(b));
      },
      error: (e) => { this._error = e; },
    });
    this.enc.configure(aacEncoderConfig(sampleRate, channels, bitrate));
  }

  /** The raw AAC frame (an encoder may send ADTS whatever it was asked for). */
  _raw(b) {
    const len = b.length > 7 ? ((b[3] & 3) << 11) | (b[4] << 3) | (b[5] >> 5) : 0;
    if (b[0] !== 0xFF || (b[1] & 0xF6) !== 0xF0 || len !== b.length) return b;
    this.config ||= aacConfig({ objectType: (b[2] >> 6) + 1, sampleRate: this.sampleRate, channels: this.channels });
    return b.subarray(b[1] & 1 ? 7 : 9);
  }

  async push(block) {
    if (this._error) throw this._error;
    const n = block[0].length;
    if (!n) return;
    const data = new Float32Array(n * this.channels);
    block.forEach((c, i) => data.set(c, i * n));
    const ad = new AudioData({ format: 'f32-planar', sampleRate: this.sampleRate, numberOfFrames: n, numberOfChannels: this.channels, timestamp: Math.round(this._n / this.sampleRate * 1e6), data });
    this._n += n;
    this.enc.encode(ad);
    ad.close();
    if (this.enc.encodeQueueSize > 16) await waitDequeue(this.enc, () => this.enc.encodeQueueSize, 8, () => this._error);
    if (this._error) throw this._error;
  }

  take() { const f = this.frames; this.frames = []; return f; }

  async finish() {
    // enough silence to push out the last real sample, whatever the encoder's delay
    await this.push(Array.from({ length: this.channels }, () => new Float32Array(Math.ceil((this.delay + 4096) / 1024) * 1024)));
    await this.enc.flush();
    if (this._error) throw this._error;
    this.config ||= aacConfig({ sampleRate: this.sampleRate, channels: this.channels });
    this.close();
  }

  close() { if (this.enc.state !== 'closed') this.enc.close(); }
}

/**
 * An AAC encoder the host supplies (`audioEncoder` option): `create({channels, sampleRate, bitrate})`
 * gives `{asc, push(interleaved Float32Array) -> raw AAC frames, flush() -> the rest, close?()}`.
 * Its priming is FFmpeg's unless it says otherwise (`delay`): the first frame is priming, and N samples
 * in give ceil((N + 1024) / 1024) frames. That delay goes into the track's edit list, as a measured
 * WebCodecs delay does.
 */
export class HostAacEncoder {
  static async open(factory, { sampleRate, channels, bitrate }) {
    if (!AAC_RATES.includes(sampleRate)) throw new UnsupportedMediaError(`Audio at ${sampleRate} Hz cannot be encoded as AAC.`);
    const e = await factory.create({ channels, sampleRate, bitrate });
    if (!e || typeof e.push !== 'function' || typeof e.flush !== 'function') throw new TypeError('audioEncoder.create() must give an object with push() and flush().');
    try { return new HostAacEncoder(e, { sampleRate, channels, bitrate }); } catch (x) { try { e.close?.(); } catch { /* closed */ } throw x; }
  }

  constructor(e, { sampleRate, channels, bitrate }) {
    const delay = e.delay ?? 1024;
    if (!Number.isInteger(delay) || delay < 0) throw new TypeError('audioEncoder: delay must be a whole number of samples.');
    Object.assign(this, { kind: 'aac', sampleRate, channels, bitrate, delay, samplesPerFrame: 1024, config: null });
    this.e = e;
    this.frames = [];
    this._asc();
  }

  /** The AudioSpecificConfig, once the encoder has one (bare, or inside an ES descriptor). */
  _asc() {
    if (this.config || !this.e?.asc) return;
    const asc = audioSpecificConfig(new Uint8Array(this.e.asc));
    if (!asc || asc.length < 2 || asc[0] >> 3 === 0) throw new UnsupportedMediaError('audioEncoder: asc is not an AAC AudioSpecificConfig.');
    this.config = asc.slice();
  }

  _take(frames) {
    for (const f of frames || []) this.frames.push(this._raw(new Uint8Array(f)));
    this._asc();
  }

  /** Raw frames are asked for; ADTS ones lose their header. */
  _raw(b) { return WebAacEncoder.prototype._raw.call(this, b); }

  async push(block) {
    const n = block[0].length;
    if (!n) return;
    const data = new Float32Array(n * this.channels);
    for (let c = 0; c < this.channels; c++) { const x = block[c]; for (let i = 0; i < n; i++) data[i * this.channels + c] = x[i]; }
    this._take(await this.e.push(data));
  }

  take() { const f = this.frames; this.frames = []; return f; }

  async finish() {
    this._take(await this.e.flush());
    this.config ||= aacConfig({ sampleRate: this.sampleRate, channels: this.channels });
    this.close();
  }

  close() { if (this.e) { const e = this.e; this.e = null; try { e.close?.(); } catch { /* closed */ } } }
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

const aacEncoderConfig = (sampleRate, channels, bitrate) => ({ codec: 'mp4a.40.2', sampleRate, numberOfChannels: channels, bitrate, aac: { format: 'aac' } });

/** MP3 frames from the library's encoder (any browser). */
export class JsMp3Encoder {
  constructor({ sampleRate, channels, bitrate }) {
    const kbps = [64, 80, 96, 112, 128, 160, 192].reduce((a, b) => (Math.abs(b * 1000 - bitrate) < Math.abs(a * 1000 - bitrate) ? b : a));
    Object.assign(this, { kind: 'mp3', sampleRate, channels, bitrate: kbps * 1000, delay: MP3_DELAY, samplesPerFrame: sampleRate >= 32000 ? 1152 : 576, config: null });
    this.enc = new Mp3Encoder(channels, sampleRate, kbps);
    this.frames = [];
    this._tail = new Uint8Array(0);
    this._since = 0;
  }

  _split(bytes) {
    let d = bytes;
    if (this._tail.length) {
      d = new Uint8Array(this._tail.length + bytes.length);
      d.set(this._tail);
      d.set(bytes, this._tail.length);
    }
    let o = 0;
    for (;;) {
      const h = mp3FrameHeader(d, o);
      if (!h || o + h.size > d.length) break;
      this.frames.push(d.slice(o, o + h.size));
      o += h.size;
    }
    this._tail = d.slice(o);
  }

  async push(block) {
    const n = block[0].length, step = this.samplesPerFrame * 8;
    for (let i = 0; i < n; i += step) {
      const pcm = block.map((c) => {
        const s = c.subarray(i, i + step), o = new Int16Array(s.length);
        for (let k = 0; k < s.length; k++) { const v = Math.round(s[k] * 32767); o[k] = v > 32767 ? 32767 : v < -32768 ? -32768 : v; }
        return o;
      });
      this._split(this.enc.encodeBuffer(...pcm).slice());
      if (++this._since >= 4) { this._since = 0; await yieldToPage(); }
    }
  }

  take() { const f = this.frames; this.frames = []; return f; }

  async finish() {
    await this.push(Array.from({ length: this.channels }, () => new Float32Array(this.samplesPerFrame * 4)));
    this._split(this.enc.flush().slice());
  }

  close() {}
}

// -------------------------------------------------------------- calibration

// A pulse centred on decoder sample 4024 (AAC-LC, 48 kHz mono, 8 frames, ffmpeg's encoder).
const PULSE_AT = 4024;
const PULSE = ['3ABMYXZjNjEuMy4xMDAAAjBADg==', 'ARggBw==', 'ARhABw==', 'ARiZmv2+At+h6fFz8fq++Sv/6w+/6/+3/wLr8PvkoAABYxaAQAABMgMgCAACuZRI6wAAx7CltgAAVgbwcAAAAAIOPZ4uzPIwAAAACsa9nUrtnYFKAAAAAMBjYFCu2BdzQAAAAAAACOinEs3MI5WUSx8kjiY5LCxQAAAAAAACNJZKeojMSSkoIxzkopgAAAAAAACMhBKMYjEKShEIwBknCAAAAAAAAAADHqcfIwE93Gs0tjEsUdTCJajgJG3wPBNgTp5AhenE64Zlk2cojRiEiHInuZAZ83VFZ46gX7CWSLIJIsQAAMgxOOQgAAwd5ACgAAJjMQKEAACawWYkAAKDLLg7XD7iAAAAAVNZs2nd07AZQAAAABgUbAYV3QLtaAAAAAEtFOI5uYSysojj5JLExyOFigAAAAAAAEqSyM9RKYkjJQSjnIxTAAAAAAAAEpCCMYxKIUjCISgDIuEAAAAAAABj5OPUYEe7TWcWxSWMOpRAAAAAAAAAABw=', 'ARjgBw==', 'ARggBw==', 'ARggBw==', 'ARggBw=='];
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function peakAt(blocks) {
  let best = 0, at = -1, n = 0;
  for (const b of blocks) {
    for (let i = 0; i < b[0].length; i++) { const a = Math.abs(b[0][i]); if (a > best) { best = a; at = n + i; } }
    n += b[0].length;
  }
  return best > 0.2 ? at : -1;
}

async function decodeAll(o, frames) {
  const dec = new WebDecoder(o);
  try { await dec.push(frames.map((data) => ({ data }))); await dec.finish(); } finally { dec.close(); }
  return dec.take();
}

let aacOffset; // measured once per page
/** Samples this browser's AAC decoder adds (+) or drops (-) at its start. */
async function aacDecoderOffset() {
  aacOffset ??= (async () => {
    const blocks = await decodeAll({ codec: 'aac', config: aacConfig({ sampleRate: 48000, channels: 1 }), sampleRate: 48000, channels: 1, samplesPerFrame: 1024 }, PULSE.map(b64));
    const at = peakAt(blocks);
    if (at < 0) throw new UnsupportedMediaError('The browser’s AAC decoder gave no sound.');
    return at - PULSE_AT;
  })();
  aacOffset.catch(() => { aacOffset = undefined; });
  return aacOffset;
}

/** The encoder's priming, measured by encoding and decoding a pulse. */
async function aacEncoderDelay(sampleRate, channels, bitrate, decoderOffset) {
  const enc = new WebAacEncoder({ sampleRate, channels, bitrate });
  const n = 1024 * 12, at = 5000;
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = (i - at) / 6; pcm[i] = 0.8 * Math.exp(-t * t / 2); }
  let frames;
  try {
    await enc.push(Array.from({ length: channels }, () => pcm.slice()));
    await enc.finish();
    frames = enc.take();
  } finally { enc.close(); }
  const blocks = await decodeAll({ codec: 'aac', config: enc.config, sampleRate, channels, samplesPerFrame: 1024, offset: decoderOffset }, frames);
  const peak = peakAt(blocks);
  if (peak < 0) throw new Error('no pulse');
  return peak - at;
}

const AAC_BITRATES = [160000, 128000, 192000, 96000];

async function supports(Codec, cfg) {
  try { return (await Codec.isConfigSupported(cfg)).supported === true; } catch { return false; }
}

/** The WebCodecs implementation of the codec interface createDescribedDownload uses. */
export const webCodecs = {
  async canDecode({ codec, config, sampleRate, channels }) {
    if (typeof AudioDecoder === 'undefined') return false;
    return supports(AudioDecoder, { codec: codec === 'mp3' ? 'mp3' : `mp4a.40.${config[0] >> 3}`, sampleRate, numberOfChannels: channels, ...(config ? { description: config } : {}) });
  },

  async decoder(o) {
    return new WebDecoder({ ...o, offset: o.codec === 'aac' ? await aacDecoderOffset() : 0 });
  },

  /** An AAC encoder when the browser has one that works, else MP3. `want`: 'aac' | 'mp3' to insist. */
  async encoder({ sampleRate, channels, bitrate = 160000, want }) {
    let failed;
    if (want !== 'mp3' && typeof AudioEncoder !== 'undefined') {
      for (const b of [...new Set([bitrate, ...AAC_BITRATES])]) {
        if (!(await supports(AudioEncoder, aacEncoderConfig(sampleRate, channels, b)))) continue;
        try {
          const delay = await aacEncoderDelay(sampleRate, channels, b, await aacDecoderOffset());
          return new WebAacEncoder({ sampleRate, channels, bitrate: b, delay });
        } catch (e) { failed = e; /* says it can and cannot: try the next */ }
      }
    }
    if (want === 'aac') throw Object.assign(new UnsupportedMediaError('This browser has no AAC encoder.'), { cause: failed });
    if (![48000, 44100, 32000, 24000, 22050, 16000].includes(sampleRate)) throw new UnsupportedMediaError(`Audio at ${sampleRate} Hz cannot be encoded in this browser.`);
    return new JsMp3Encoder({ sampleRate, channels, bitrate });
  },

  /** A voice clip (MP3 or anything the browser plays) as mono PCM at `sampleRate`. */
  async decodeClip(bytes, sampleRate) {
    const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!Ctx) throw new UnsupportedMediaError('This browser cannot decode the voice clips here.');
    const ctx = new Ctx(1, 1, sampleRate);
    const buf = await ctx.decodeAudioData(bytes.slice().buffer);
    return toChannels(Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c)), 1)[0];
  },
};
