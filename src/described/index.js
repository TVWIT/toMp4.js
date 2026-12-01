/**
 * Described downloads: an event's own media with its audio description, made in the
 * browser and streamed to disk. The video is copied, never re-encoded.
 *
 *   described   programme ducked under the descriptions that play over it
 *   dual        the original audio untouched, plus the described mix as a second track
 *   extended    each pausing description holds the picture while it plays
 *   audio / extended-audio   the described / extended soundtrack alone
 *
 * @module described
 */
import { HlsTsSource } from '../stream/hls-source.js';
import { Mp4RangeSource } from '../stream/mp4-source.js';
import { StreamMp4Writer, audioSampleEntry, aacConfig } from '../stream/mp4-writer.js';
import { fetchBytes, prefetchOrdered, throwIfAborted, DownloadError } from '../stream/fetch.js';
import { mp3FrameHeader, UnsupportedMediaError } from '../stream/ts-demux.js';
import { saveKind } from '../stream/save.js';
import { planCues, PLAN_DEFAULTS } from './plan.js';
import { Mixer, MIX_DEFAULTS, loudness, toChannels } from './mix.js';
import { webCodecs, yieldToPage, HostAacEncoder } from './codecs.js';

export { planCues, PLAN_DEFAULTS, MIX_DEFAULTS, webCodecs };

const MODES = {
  described: { video: true, original: false, holds: false },
  dual: { video: true, original: true, holds: false },
  extended: { video: true, original: false, holds: true },
  audio: { video: false, original: false, holds: false },
  'extended-audio': { video: false, original: false, holds: true },
};

const isPlaylist = (u) => /\.m3u8($|[?#])|format=m3u8/i.test(u);

/**
 * Length in seconds of an MP3 (every frame header, ID3 and the info frame skipped), or null for
 * anything else: other formats hold bytes that look like an MP3 frame header here and there.
 */
export function mp3Seconds(d) {
  const tag4 = (o) => String.fromCharCode(...d.subarray(o, o + 4));
  if (['RIFF', 'OggS', 'fLaC'].includes(tag4(0)) || tag4(4) === 'ftyp') return null;
  let o = 0;
  if (d[0] === 0x49 && d[1] === 0x44 && d[2] === 0x33) o = 10 + ((d[6] & 127) << 21 | (d[7] & 127) << 14 | (d[8] & 127) << 7 | (d[9] & 127));
  /** A frame at `at` with another of the same kind right behind it (which random bytes do not have). */
  const pair = (at) => {
    const h = mp3FrameHeader(d, at), next = h && mp3FrameHeader(d, at + h.size);
    return next && next.sampleRate === h.sampleRate && next.samples === h.samples;
  };
  let samples = 0, rate = 0, n = 0, between = 0, inSync = false;
  while (o + 4 <= d.length) {
    const h = mp3FrameHeader(d, o);
    if (!h || (rate && h.sampleRate !== rate) || !(inSync || pair(o))) { inSync = false; between++; o++; continue; }
    inSync = true;
    const tag = o + 4 + h.sideInfo;
    const info = n === 0 && ['Xing', 'Info'].includes(tag4(tag));
    if (!info) samples += h.samples;
    rate ||= h.sampleRate;
    n++;
    o += h.size;
  }
  return n > 1 && between < d.length / 2 ? samples / rate : null;
}

/**
 * What this browser can do, in plain words.
 * @returns {Promise<{ok: boolean, audio: 'aac'|'mp3'|null, save: 'file'|'opfs'|'memory', problems: string[], notes: string[]}>}
 */
export async function describedDownloadSupport({ sampleRate = 48000, channels = 2, codecs = webCodecs, audioEncoder } = {}) {
  const problems = [], notes = [];
  if (!(await codecs.canDecode({ codec: 'aac', config: aacConfig({ sampleRate, channels }), sampleRate, channels }))) {
    problems.push('This browser cannot decode the event’s audio for mixing. Use a current Chrome, Edge, Safari or Firefox.');
  }
  let audio = null;
  if (!problems.length) {
    if (audioEncoder) audio = 'aac'; // the host's own
    else try {
      const enc = await codecs.encoder({ sampleRate, channels });
      audio = enc.kind;
      enc.close();
    } catch (e) { problems.push(e.message); }
    if (audio === 'mp3') notes.push('This browser cannot encode AAC, so the described audio is MP3. Some editors and TVs do not play MP3 in an MP4.');
  }
  const save = saveKind();
  if (save === 'opfs') notes.push('The file is built in the browser’s storage first, then saved, so it needs about twice its size free for a moment.');
  if (save === 'memory') notes.push('This browser cannot stream to disk: only files up to about 512 MB can be saved.');
  return { ok: problems.length === 0, audio, save, problems, notes };
}

/** A queue of planar PCM with a length and a start on the programme clock. */
class PcmAlign {
  constructor(sampleRate, channels) { this.rate = sampleRate; this.channels = channels; this.skip = 0; this.lead = 0; this.total = 0; }
  /** The track's first sample is at `seconds`. */
  startAt(seconds) {
    const n = Math.round(seconds * this.rate);
    if (n > 0) this.lead = n; else this.skip = -n;
  }
  /** Blocks ready to mix, one at a time (a late start can be hours of silence). */
  *map(blocks) {
    while (this.lead > 0) { const k = Math.min(this.lead, this.rate); this.lead -= k; this.total += k; yield this._zeros(k); }
    for (let b of blocks) {
      if (this.skip) {
        const k = Math.min(this.skip, b[0].length);
        this.skip -= k;
        b = b.map((c) => c.subarray(k));
      }
      this.total += b[0].length;
      if (b[0].length) yield toChannels(b, this.channels).map((c) => c.slice());
    }
  }
  _zeros(n) { return Array.from({ length: this.channels }, () => new Float32Array(n)); }
  /** Silence up to `samples` in all. */
  *padTo(samples) {
    while (this.total < samples) { const k = Math.min(samples - this.total, this.rate); this.total += k; yield this._zeros(k); }
  }
}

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
class FrameClock {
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

/** Fetch every clip and work out how long each is. All of them, before anything is written. */
async function loadClips(cues, { signal, fetch, retries, backoffMs, codecs, sampleRate }) {
  const out = [];
  for await (const c of prefetchOrdered(cues, async (cue, sig) => {
    const bytes = cue.audio ? (cue.audio instanceof Uint8Array ? cue.audio : new Uint8Array(cue.audio))
      : (await fetchBytes(cue.audioUrl, { signal: sig, fetch, retries, backoffMs })).bytes;
    let seconds = mp3Seconds(bytes);
    if (seconds === null) {
      try { seconds = (await codecs.decodeClip(bytes, sampleRate)).length / sampleRate; } catch (e) {
        throw new DownloadError(`The voice clip of description ${cue.id ?? `at ${cue.start} s`} could not be read.`, { code: 'bad_clip', url: cue.audioUrl, cause: e });
      }
    }
    return { ...cue, bytes, seconds };
  }, { concurrency: 6, signal, sizeOf: () => 0 })) out.push(c);
  return out;
}

/** Decode the sample runs: the decoder's real output rate and channels, and the programme's loudness. */
async function probeAudio(source, codecs, signal, runs) {
  let rate = 0, channels = 0;
  const parts = [];
  for (const frames of await source.sampleAudio(runs, signal)) {
    throwIfAborted(signal);
    const dec = await codecs.decoder(source.audio);
    let blocks;
    try { await dec.push(frames.filter((f) => f.channels === frames[0].channels)); await dec.finish(); blocks = dec.take(); } finally { dec.close(); }
    if (!dec.outRate) continue;
    rate = dec.outRate;
    channels = Math.max(channels, dec.outChannels);
    parts.push(...blocks.map((b) => toChannels(b, Math.min(2, b.length))));
  }
  if (!rate) throw new UnsupportedMediaError('The programme audio could not be decoded in this browser.');
  const ch = Math.min(2, channels);
  const n = parts.reduce((s, b) => s + b[0].length, 0);
  const all = Array.from({ length: ch }, () => new Float32Array(n));
  let o = 0;
  for (const p of parts) { toChannels(p, ch).forEach((c, i) => all[i].set(c, o)); o += p[0].length; }
  return { sampleRate: rate, channels: ch, lufs: loudness(all, rate) };
}

/**
 * Make a described file.
 *
 * @param {object} o
 * @param {string|object} o.source the event's HLS playlist or MP4 URL, or an opened-on-demand source object
 * @param {Array<{id?: string, start: number, pause?: boolean, audioUrl?: string, audio?: Uint8Array, gain?: number}>} o.cues
 *   seconds on the media timeline. pause: true holds the picture at `start` (extended modes).
 * @param {StreamTarget} o.target from openSaveTarget()
 * @param {'described'|'dual'|'extended'|'audio'|'extended-audio'} [o.mode='extended']
 * @param {AbortSignal} [o.signal]
 * @param {(p: {phase: 'prepare'|'media'|'finish', seconds: number, total: number, bytes: number}) => void} [o.onProgress]
 * @param {string} [o.quality] HLS variant ('highest' by default)
 * @param {number} [o.origin] HLS: the stream time that is 0:00
 * @param {number} [o.bitrate=160000]
 * @param {'match'|number} [o.voiceLevel='match'] 'match': descriptions 1 dB above the programme's loudness
 *   (-27 to -16 LUFS); a number: a fixed gain in dB
 * @param {object} [o.mix] overrides of MIX_DEFAULTS @param {object} [o.plan] overrides of PLAN_DEFAULTS
 * @param {string} [o.language] ISO 639-2 language of the audio
 * @param {'aac'|'mp3'} [o.audioCodec] insist on one
 * @param {{create: (o: {channels: number, sampleRate: number, bitrate: number}) => any}} [o.audioEncoder] the host's own
 *   AAC encoder, used before WebCodecs and MP3 (see HostAacEncoder)
 * @returns {Promise<{bytes: number, seconds: number, audioCodec: string, described: number, held: number, heldSeconds: number,
 *   omitted: Array<{cue, reason}>, moved: Array<{cue, by}>, warnings: string[]}>}
 *   On failure or cancel the target is aborted (nothing is left on disk) and the promise rejects.
 */
export async function createDescribedDownload(o) {
  const mode = Object.hasOwn(MODES, o.mode || 'extended') ? MODES[o.mode || 'extended'] : null;
  const { target, signal, codecs = webCodecs, onProgress = () => {} } = o;
  const live = []; // codecs to close, whatever happens
  try {
    const result = await build();
    throwIfAborted(signal);
    await target.close();
    return result;
  } catch (e) {
    try { await target.abort?.(); } catch { /* the failure below is the one to report */ }
    if (signal?.aborted) throwIfAborted(signal);
    throw e;
  } finally {
    for (const c of live) { try { c.close(); } catch { /* closed */ } }
  }

  async function build() {
    throwIfAborted(signal);
    if (!mode) throw new Error(`Unknown mode ${o.mode}`);
    const net = { fetch: o.fetch, retries: o.retries, backoffMs: o.backoffMs, stallMs: o.stallMs };
    let bytesIn = 0;
    onProgress({ phase: 'prepare', seconds: 0, total: 0, bytes: 0 });
    const source = typeof o.source === 'string'
      ? isPlaylist(o.source)
        ? new HlsTsSource(o.source, { ...net, quality: o.quality || (mode.video ? 'highest' : 'lowest'), origin: o.origin, concurrency: o.concurrency })
        : new Mp4RangeSource(o.source, { ...net, concurrency: o.concurrency, audioOnly: !mode.video })
      : o.source;
    await source.open(signal);
    if (mode.video && !source.video) throw new UnsupportedMediaError('The media has no video.');
    if (mode.original && !source.audio) throw new UnsupportedMediaError('The media has no audio to keep.');

    const match = (o.voiceLevel ?? 'match') === 'match';
    const probe = source.audio ? await probeAudio(source, codecs, signal, match ? 8 : 1) : { sampleRate: 48000, channels: 2, lufs: -70 };
    const rate = probe.sampleRate;
    const clips = await loadClips(o.cues, { signal, ...net, codecs, sampleRate: rate });
    const plan = planCues(clips.map((c) => ({ ...c, pause: c.pause === true })), { duration: source.duration, ...(source.frameSeconds ? { quantum: source.frameSeconds } : {}), ...o.plan, holds: mode.holds });
    const voiceLufs = match ? (probe.lufs <= -69 ? -20 : Math.min(-16, Math.max(-27, probe.lufs + 1))) : null;
    const loadVoice = async (cue) => {
      let pcm;
      try { pcm = await codecs.decodeClip(cue.bytes, rate); } catch (e) {
        throw new DownloadError(`The voice clip of description ${cue.id ?? `at ${cue.start} s`} could not be read.`, { code: 'bad_clip', url: cue.audioUrl, cause: e });
      }
      let peak = 0;
      for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > peak) peak = a; }
      const own = match ? loudness([pcm], rate) : 0;
      let g = 10 ** ((match ? (own <= -69 ? 0 : voiceLufs - own) : o.voiceLevel) / 20) * (cue.gain ?? 1);
      if (peak * g > 0.97) g = 0.97 / peak;
      const out = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] * g;
      return out;
    };

    // ---- output tracks
    const writer = new StreamMp4Writer(target, { writeBytes: o.writeBytes });
    let vTrack = null, oTrack = null;
    if (mode.video) vTrack = writer.addTrack({ type: 'video', timescale: source.video.timescale, stsd: source.video.stsd, width: source.video.width, height: source.video.height, language: 'und', origin: 0 });
    const a = source.audio;
    if (mode.original) {
      oTrack = writer.addTrack({
        type: 'audio', timescale: a.sampleRate, stsd: a.stsd, name: 'Original audio', language: o.language, alternateGroup: 1,
        sampleEntries: a.stsd ? [] : [audioSampleEntry(a)],
      });
    }
    const encoding = { sampleRate: rate, channels: probe.channels, bitrate: o.bitrate || 160000, want: o.audioCodec };
    const enc = o.audioEncoder && o.audioCodec !== 'mp3' ? await HostAacEncoder.open(o.audioEncoder, encoding) : await codecs.encoder(encoding);
    live.push(enc);
    const mTrack = writer.addTrack({
      type: 'audio', timescale: rate, name: mode.original ? 'Audio description' : 'Described audio', language: o.language,
      alternateGroup: mode.original ? 1 : 0, enabled: !mode.original, describesVideo: true, origin: enc.delay,
    });

    // ---- audio path
    const mixer = new Mixer({
      ...o.mix, sampleRate: rate, channels: probe.channels, holds: plan.holds,
      voices: plan.voices.map((v) => ({ at: v.at, seconds: v.cue.seconds, load: () => loadVoice(v.cue) })),
    });
    const align = new PcmAlign(rate, probe.channels);
    const clock = a ? new FrameClock(a) : null;
    const origEntries = new Map(a ? [[a.channels, 1]] : []);
    let dec = null, decChannels = null, encoded = 0;
    const oSilence = [];

    const writeEncoded = async (frames) => {
      for (const f of frames) {
        if (!mTrack.entries.length) mTrack.entries.push(audioSampleEntry({ codec: enc.kind, sampleRate: rate, channels: probe.channels, config: enc.config || (enc.kind === 'aac' ? aacConfig({ sampleRate: rate, channels: probe.channels }) : null), bitrate: enc.bitrate }));
        await writer.writeSample(mTrack, f, { dts: encoded * enc.samplesPerFrame, duration: enc.samplesPerFrame });
        encoded++;
      }
    };
    let lastTurn = performance.now();
    const breathe = async (ms = 30) => { if (performance.now() - lastTurn > ms) { await yieldToPage(); lastTurn = performance.now(); } };
    const mixIn = async (blocks) => {
      for (const b of blocks) {
        for (const out of await mixer.push(b)) if (out[0].length) await enc.push(out);
        await writeEncoded(enc.take());
        throwIfAborted(signal);
        await breathe(250); // (a long gap; a turn costs too much for every block)
      }
    };
    const feed = async (frames) => {
      for (const f of frames) {
        if (!dec || f.channels !== decChannels) { // first frame, or the channel count changed
          if (dec) { await dec.finish(); await mixIn(align.map(dec.take())); }
          dec = await codecs.decoder({ ...a, channels: f.channels, config: a.codec === 'aac' && f.channels !== a.channels ? aacConfig({ sampleRate: a.sampleRate, channels: f.channels }) : a.config });
          live.push(dec);
          decChannels = f.channels;
        }
        await dec.push([f]);
      }
    };
    const writeOriginal = async (f) => {
      if (!origEntries.has(f.channels)) {
        origEntries.set(f.channels, writer.addSampleEntry(oTrack, audioSampleEntry({ ...a, channels: f.channels, config: a.codec === 'aac' ? aacConfig({ sampleRate: a.sampleRate, channels: f.channels }) : null })));
      }
      if (oTrack.count === 0) oTrack.origin = -Math.round(clock.start * a.sampleRate);
      await writer.writeSample(oTrack, f.data, { dts: oTrack.count * a.samplesPerFrame, duration: a.samplesPerFrame, desc: f.desc || origEntries.get(f.channels) });
    };

    // ---- video path: samples after a hold move by it, the frame before it stays up meanwhile
    const T = source.video?.timescale || 90000;
    let held = 0;
    const holdTicks = plan.holds.map((h) => {
      const before = Math.round(held * T);
      held += h.seconds;
      return { at: Math.round(h.at * T + T * 0.0005), n: Math.round(held * T) - before };
    });
    let ph = 0, phShift = 0, dh = 0, dhShift = 0;
    const ptsShift = (t) => { // presentation order is not decode order: look back over the last holds too
      while (ph < holdTicks.length && t > holdTicks[ph].at) phShift += holdTicks[ph++].n;
      let s = phShift;
      for (let k = ph - 1; k >= 0 && t <= holdTicks[k].at; k--) s -= holdTicks[k].n;
      return s;
    };
    const dtsShift = (t) => { while (dh < holdTicks.length && t > holdTicks[dh].at) dhShift += holdTicks[dh++].n; return dhShift; };
    const entryIndex = new Map();
    let lastParams = null, lastDesc = 1, videoEnd = 0, audioEnd = 0, frames = 0;
    const firstPicture = (pts) => { // a hold before the first picture has none to hold: it holds the first
      const first = pts + T * 0.0005;
      for (const h of holdTicks) if (h.at < first) h.at = first;
    };
    const writeVideo = async (s) => {
      let desc = s.desc || 1;
      if (!source.video.stsd) {
        if (s.params !== lastParams) {
          if (!s.sps || !s.pps.length) return; // before the first parameter sets: not decodable
          const key = source.entryKey(s);
          if (!entryIndex.has(key)) {
            const e = source.entryFor(s);
            entryIndex.set(key, writer.addSampleEntry(vTrack, e.entry));
            if (!vTrack.width) { vTrack.width = e.width; vTrack.height = e.height; }
          }
          lastDesc = entryIndex.get(key);
          lastParams = s.params;
        }
        desc = lastDesc;
        if (frames === 0 && !s.key) return; // a stream that starts mid-GOP
      }
      if (frames++ === 0) firstPicture(s.pts);
      videoEnd = Math.max(videoEnd, s.pts + s.duration);
      await writer.writeSample(vTrack, s.data, { pts: s.pts + ptsShift(s.pts), dts: s.dts + dtsShift(s.dts), duration: s.duration, key: s.key, desc });
    };

    // ---- run
    /** Write a batch, interleaved in half-second chunks. `audio` is taken as it is written, so the silence for a gap is never all in memory. */
    const write = async (video, audio) => {
      const pull = () => { const r = audio.next(); return r.done ? null : { f: r.value, t: clock.time }; };
      let vi = 0, a1 = clock ? pull() : null;
      if (a1 && align.total === 0 && clock.n === 1) align.startAt(clock.start);
      while (vi < video.length || a1) {
        const t = Math.min(vi < video.length ? video[vi].dts / T : Infinity, a1 ? a1.t : Infinity) + 0.5;
        for (; vi < video.length && video[vi].dts / T < t; vi++) await writeVideo(video[vi]);
        const run = [];
        for (; a1 && a1.t < t; a1 = pull()) run.push(a1.f);
        await feed(run);
        if (oTrack) for (const f of run) await writeOriginal(f);
        if (dec) await mixIn(align.map(dec.take()));
        if (run.length) audioEnd = a1 ? a1.t : clock.time + clock.frameSeconds;
        throwIfAborted(signal);
        await breathe(250);
      }
    };
    for await (const batch of source.batches(signal)) {
      throwIfAborted(signal);
      bytesIn += batch.bytes;
      await write(mode.video ? batch.video : [], clock ? clock.feed(batch.audio) : null);
      if (!a) { // no programme audio: silence as long as the video
        await mixIn(align.padTo(Math.max(0, Math.round((videoEnd / T - 1) * rate))));
      }
      const end = Math.max(videoEnd / T, audioEnd);
      onProgress({ phase: 'media', seconds: Math.min(end, source.duration), total: source.duration, bytes: bytesIn });
      await breathe();
    }
    throwIfAborted(signal);
    if (clock) await write([], clock.flush());
    onProgress({ phase: 'finish', seconds: source.duration, total: source.duration, bytes: bytesIn });
    if (dec) { await dec.finish(); await mixIn(align.map(dec.take())); }
    // to the end of the picture or of the programme's sound, whichever is later (the last picture stays up)
    const programme = Math.max(mode.video ? videoEnd / T : 0, audioEnd);
    if (mode.video && frames === 0) throw new UnsupportedMediaError('No video frames were found.');
    // a description still speaking at the end also keeps the last picture up until it has finished
    const tail = Math.max(0, plan.speechEnd - (programme + plan.added));
    const total = programme + plan.added + tail;
    await mixIn(align.padTo(Math.round((programme + tail) * rate)));
    for (const out of await mixer.finish()) if (out[0].length) await enc.push(out);
    await enc.finish();
    const want = Math.ceil((enc.delay + total * rate) / enc.samplesPerFrame) + 1;
    const rest = enc.take();
    if (encoded + rest.length < want - 1) throw new Error(`The audio encoder stopped early (${encoded + rest.length} of ${want} frames).`);
    await writeEncoded(rest.slice(0, Math.max(0, want - encoded)));
    if (enc.kind === 'aac' && enc.config) mTrack.entries[0] = audioSampleEntry({ codec: 'aac', sampleRate: rate, channels: probe.channels, config: enc.config, bitrate: enc.bitrate });
    mTrack.presentedSeconds = total;
    if (vTrack) {
      // a hold at the very end: keep the last picture up
      writer.extendTo(vTrack, Math.round(total * T));
    }
    const file = await writer.finish();

    const warnings = [...source.warnings];
    if (clock?.inserted) warnings.push(`${(clock.inserted * clock.frameSeconds).toFixed(2)} s of missing programme audio is silent.`);
    if (clock?.dropped) warnings.push(`${(clock.dropped * clock.frameSeconds).toFixed(2)} s of overlapping programme audio was dropped.`);
    if (clock?.badTimes) warnings.push(`${clock.badTimes} audio frames had a damaged timestamp and were kept in sequence.`);
    const bad = live.reduce((n, c) => n + (c.bad || 0), 0) + (clock?.damaged || 0);
    if (bad) warnings.push(`${bad} damaged audio frames are silent.`);
    return {
      bytes: file.bytes, seconds: file.seconds, bytesIn, audioCodec: enc.kind, described: plan.voices.length, held: plan.holds.length, heldSeconds: plan.added,
      omitted: plan.omitted.map(({ cue, reason }) => ({ id: cue.id, start: cue.start, reason })),
      moved: plan.moved.map(({ cue, by }) => ({ id: cue.id, start: cue.start, by })), warnings,
      programmeLufs: probe.lufs, voiceLufs, holds: plan.holds.map((h) => ({ at: h.at, seconds: h.seconds })),
    };
  }
}
