/**
 * Copying a source's samples into the tracks of a StreamMp4Writer, for the downloads that do.
 *
 * @module stream/tracks
 */
import { audioSampleEntry, aacConfig } from './mp4-writer.js';
import { mp3FrameHeader, UnsupportedMediaError } from './ts-demux.js';

const SILENT_AAC = { 1: Uint8Array.of(0x00, 0xC8, 0x00, 0x80, 0x23, 0x80), 2: Uint8Array.of(0x21, 0x00, 0x49, 0x90, 0x02, 0x19, 0x00, 0x23, 0x80) };

/**
 * A step in the audio clock is believed when this many independent timestamps in a row agree on
 * it, over at least CONFIRM seconds (a damaged stretch can be a few PES packets long).
 */
const AGREE = 3, CONFIRM = 2;
/** Frames of another format in a row that make a format change, not damaged headers. */
const FORMAT_RUN = 3;
/** Frames held back at most while timestamps contradict each other. */
const MAX_WAIT = 2048;

/**
 * Programme audio frames as one gapless run. A gap in the source becomes silent frames and an
 * overlap drops frames, so every frame stays within three quarters of a frame of its own
 * timestamp for the whole file and errors never add up.
 *
 * A step in the timestamps counts once the next ones agree with it. Until then frames wait: when
 * the clock goes back to where it was, the odd timestamps were damaged and their frames take
 * their places in the sequence. Silence is made as it is asked for, so a long gap costs no memory.
 */
export class FrameClock {
  constructor(audio) {
    this.audio = audio;
    this.channels = audio.channels;
    this.frameSeconds = audio.samplesPerFrame / audio.sampleRate;
    this.start = null;
    this.n = 0;
    this.inserted = 0;
    this.dropped = 0;
    this.badTimes = 0;
    this.damaged = 0;
    this._odd = [];   // frames of another format
    this._wait = [];  // frames whose time is not believed yet
    this._run = 0;    // where in _wait the latest frames that agree with each other begin
    this._stamps = 0; // and how many timestamps (not worked out from another) they have
  }

  silent(channels) {
    const a = this.audio;
    if (a.codec === 'mp3') {
      const h = this.header && mp3FrameHeader(this.header, 0);
      if (!h) return null;
      const f = new Uint8Array(h.size);
      f.set(this.header);
      f[1] |= 1; // no CRC
      return f;
    }
    return a.config[0] >> 3 === 2 ? SILENT_AAC[channels] || null : null;
  }

  /** The time of the frame just given. */
  get time() { return this.start + (this.n - 1) * this.frameSeconds; }

  *feed(frames) {
    for (const f of frames) for (const g of this._format(f)) yield* this._place(g);
  }

  /** The source ended: what is still held back. */
  *flush() {
    for (const f of this._odd.splice(0)) yield* this._place(this._silence(f));
    const w = this._wait.splice(0);
    if (!w.length) return;
    if (this.start === null) this.start = this._typicalStart(w);
    const step = w[this._run].time - (this.start + (this.n + this._run) * this.frameSeconds);
    yield* this._settle(w, Math.abs(step) < 1 ? this._run : w.length);
  }

  /** Where most of the waiting frames say the run begins (no run was long enough to agree on it). */
  _typicalStart(w) {
    const at = w.map((f, i) => f.time - i * this.frameSeconds).sort((x, y) => x - y);
    return at[at.length >> 1];
  }

  _silence(f) {
    this.damaged++;
    return { ...f, data: this.silent(this.channels) || f.data, channels: this.channels, sampleRate: this.audio.sampleRate, header: null };
  }

  /** Frames in the track's format; a stray header of another is damage, and its frame is silent. */
  *_format(f) {
    const rate = (x) => x.sampleRate || this.audio.sampleRate;
    const odd = this._odd;
    const fits = rate(f) === this.audio.sampleRate && f.channels === this.channels;
    if (odd.length && (fits || rate(odd[0]) !== rate(f) || odd[0].channels !== f.channels)) {
      for (const x of odd.splice(0)) yield this._silence(x);
    }
    if (fits) {
      if (f.header) this.header = f.header; else if (this.audio.codec === 'mp3') this.header ||= f.data.slice(0, 4);
      yield f;
      return;
    }
    odd.push(f);
    if (odd.length < FORMAT_RUN) return;
    if (rate(f) !== this.audio.sampleRate) throw new UnsupportedMediaError(`The audio sample rate changes at ${Math.round(odd[0].time)} s.`);
    this.channels = f.channels;
    if (f.header) this.header = f.header;
    yield* odd.splice(0);
  }

  *_place(f) {
    const w = this._wait, F = this.frameSeconds, prev = w[w.length - 1];
    if (!prev || Math.abs(f.time - prev.time - F) > 0.75 * F) { this._run = w.length; this._stamps = 0; }
    w.push(f);
    if (!f.derived) this._stamps++;
    const agreed = this._stamps >= AGREE && (w.length - this._run) * F >= CONFIRM;
    if (this.start === null) {
      if (agreed || w.length > MAX_WAIT) { this.start = agreed ? w[this._run].time - this._run * F : this._typicalStart(w); yield* this._settle(w.splice(0), Infinity); }
      return;
    }
    const late = f.time - (this.start + (this.n + w.length - 1) * F);
    if (Math.abs(late) <= 0.75 * F || w.length > MAX_WAIT) yield* this._settle(w.splice(0), Infinity);
    else if (agreed) yield* this._settle(w.splice(0), this._run);
  }

  /** Frames before `step` in sequence whatever their times say, the rest at their times. */
  *_settle(frames, step) {
    const F = this.frameSeconds;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const late = (f.time - (this.start + this.n * F)) / F;
      if (Math.abs(late) > 0.75) {
        if (i < step) this.badTimes++;
        else if (late < 0) { this.dropped++; continue; } else {
          const data = this.silent(f.channels) || f.data;
          for (let k = Math.round(late); k > 0; k--) { this.n++; this.inserted++; yield { data, channels: f.channels }; }
        }
      }
      this.n++;
      yield f;
    }
  }
}

/**
 * Which sample entry a TS picture needs in `track` (added when it is new), or 0 for a picture that
 * cannot be decoded: before the first parameter sets, or before the first key frame.
 */
export function videoEntries(writer, track, source) {
  const index = new Map();
  let params = null, desc = 0, started = false;
  return (s) => {
    if (s.params !== params) {
      if (!s.sps || !s.pps.length) return 0;
      const key = source.entryKey(s);
      if (!index.has(key)) {
        const e = source.entryFor(s);
        index.set(key, writer.addSampleEntry(track, e.entry));
        if (!track.width) { track.width = e.width; track.height = e.height; }
      }
      desc = index.get(key);
      params = s.params;
    }
    if (!started && !s.key) return 0;
    started = true;
    return desc;
  };
}

/** Writes the frames of `clock` to `track` as they are (a change of channel count gets its own entry). */
export function audioCopier(writer, track, clock) {
  const a = clock.audio, entries = new Map([[a.channels, 1]]);
  return async (f) => {
    if (!entries.has(f.channels)) {
      entries.set(f.channels, writer.addSampleEntry(track, audioSampleEntry({ ...a, channels: f.channels, config: a.codec === 'aac' ? aacConfig({ sampleRate: a.sampleRate, channels: f.channels }) : null })));
    }
    if (track.count === 0) track.origin = -Math.round(clock.start * a.sampleRate);
    await writer.writeSample(track, f.data, { dts: track.count * a.samplesPerFrame, duration: a.samplesPerFrame, desc: f.desc || entries.get(f.channels) });
  };
}
