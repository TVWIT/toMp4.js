/**
 * An HLS VOD stream (H.264 + AAC/MP3 MPEG-TS segments, the audio in them or in a
 * rendition of its own) as a timed sample source for long downloads: segments are
 * fetched in parallel and demuxed in order, one at a time, on one timeline.
 *
 * Times are media timestamps, not summed #EXTINF. Zero is the earliest first
 * timestamp in the first segment (what hls.js shows as 0:00), or
 * `options.origin` (seconds on the stream's own clock). A discontinuity starts
 * where the video before it ended.
 *
 * @module stream/hls-source
 */
import { HlsStream, parsePlaylistText, resolveAudioRendition } from '../hls.js';
import { fetchBytes, prefetchOrdered, cleanUrl, free, DownloadError } from './fetch.js';
import { TsDemuxer, UnsupportedMediaError } from './ts-demux.js';
import { avcSampleEntry, aacConfig } from './mp4-writer.js';

const CLOCK = 90000;
/** A step in decode times larger than this, with no #EXT-X-DISCONTINUITY, is treated as one. */
const JUMP_BACK = 0.5 * CLOCK, JUMP_AHEAD = 10 * CLOCK;

function isTs(b) {
  for (let i = 0; i < 188 && i < b.length; i++) if (b[i] === 0x47 && (i + 188 >= b.length || b[i + 188] === 0x47)) return true;
  return false;
}

/** The frame duration of a constant-rate run of decode times, or null. */
export function frameSeconds(dts) {
  if (dts.length < 10) return null;
  const mean = (dts[dts.length - 1] - dts[0]) / (dts.length - 1);
  return mean > 1 / 130 && mean < 1 / 4 && dts.every((t, i) => i === 0 || Math.abs(t - dts[i - 1] - mean) < 0.0011) ? mean : null;
}

/** A frame of the most common format: one damaged header must not decide the track's. */
function typical(audio) {
  const n = new Map();
  let best = null;
  for (const f of audio) {
    const k = `${f.sampleRate} ${f.channels} ${f.objectType}`;
    const e = n.get(k) || { f, n: 0 };
    n.set(k, e);
    if (++e.n > (best?.n || 0)) best = e;
  }
  return best?.f || null;
}

/** What kind of audio these frames are, or null without any. */
export function audioFormat(frames) {
  const a = typical(frames);
  if (a?.codec === 'aac' && a.channels === 0) throw new UnsupportedMediaError('The AAC channel layout is not supported.');
  return a && {
    codec: a.codec, sampleRate: a.sampleRate, channels: a.channels, samplesPerFrame: a.samples,
    config: a.codec === 'aac' ? aacConfig(a) : null,
  };
}

/** The frames whose timestamps fit the run they are in: a damaged one must not decide where zero is. */
function inPlace(audio) {
  const at = audio.map((f, i) => f.pts - i * f.samples * CLOCK / f.sampleRate);
  const middle = [...at].sort((x, y) => x - y)[at.length >> 1];
  return audio.filter((_, i) => Math.abs(at[i] - middle) < CLOCK);
}

/** Followers looked at before a video timestamp that does not follow the last one is believed. */
const CONFIRM = 3;

/**
 * Video timestamps that fit their neighbours. A frame whose decode time jumps from the frame before
 * it is damaged when the frames after it carry on from the frame before (not from it): then it takes
 * its place in the sequence. Otherwise the jump is real (a gap, a slide held for seconds, a
 * discontinuity). A presentation time far from its decode time is damaged too. `push` holds frames
 * back while their followers are still to come.
 */
export function videoTimes() {
  let prev = null, delta = 3003, cto = 0, held = [];
  const tol = () => Math.max(CLOCK / 2, delta / 2);
  /** How many of `next` carry on from a frame at `from` (`skip` frames before the first of them). */
  const carry = (next, from, skip, step = delta) => next.filter((x, m) => Math.abs(x.dts - (from + (m + skip) * step)) < Math.max(CLOCK / 2, step / 2)).length;
  const self = {
    repaired: 0,
    reset() { prev = null; },
    /** @returns the frames that are settled; `final`: no more follow (the stream ends or a discontinuity follows). */
    push(frames, final) {
      const list = [...held, ...frames];
      held = [];
      const out = [];
      for (let j = 0; j < list.length; j++) {
        const v = list[j];
        const next = list.slice(j + 1, j + 1 + CONFIRM);
        const d = prev === null ? 0 : v.dts - prev;
        const jump = prev === null || d < -JUMP_BACK || d > Math.max(CLOCK, 2 * delta) + tol();
        if (jump && next.length < CONFIRM && !final) { held = list.slice(j); break; }
        let damaged = false, at = null;
        if (jump && prev === null) { // the first frame: against the steps of the ones after it
          const step = next.length >= 2 ? (next.at(-1).dts - next[0].dts) / (next.length - 1) : null;
          if (step > 0 && carry(next, next[0].dts, 0, step) === next.length && Math.abs(next[0].dts - v.dts - step) > Math.max(CLOCK / 2, step)) {
            damaged = true; at = next[0].dts - step;
          }
        } else if (jump) {
          const old = carry(next, prev, 2), own = carry(next, v.dts, 1);
          damaged = next.length ? old >= Math.min(2, next.length) && old > own : d < -JUMP_BACK || d > JUMP_AHEAD; // (the last frame: only a far one)
          at = prev + delta;
        }
        if (damaged) {
          const keep = Math.abs(v.pts - v.dts) < 2 * CLOCK + 3 * delta ? v.pts - v.dts : cto;
          v.dts = at;
          v.pts = v.dts + keep;
          self.repaired++;
        }
        if (Math.abs(v.pts - v.dts) >= 2 * CLOCK + 3 * delta) { v.pts = v.dts + cto; self.repaired++; } else cto = v.pts - v.dts;
        if (prev !== null && v.dts - prev > 0 && v.dts - prev <= JUMP_AHEAD) delta = v.dts - prev;
        prev = v.dts;
        out.push(v);
      }
      return out;
    },
  };
  return self;
}

/**
 * The demuxer of a stream that keeps its audio in a rendition of its own: two transport streams on
 * one clock. The clock wraps every 26.5 h, so each is unwrapped against the other.
 */
class PairDemuxer {
  constructor() { this.v = new TsDemuxer(); this.a = new TsDemuxer(); }
  push(bytes, sound) {
    const [to, other] = sound ? [this.a, this.v] : [this.v, this.a];
    to._ref ??= other._ref;
    to.push(bytes);
  }
  flush() { this.v.flush(); this.a.flush(); }
  reset() { this.v.reset(); this.a.reset(); }
  take() { return { video: this.v.take().video, audio: this.a.take().audio }; }
}

/**
 * The segments of both renditions in the order to read them. Timestamps start again at a
 * discontinuity, in both renditions at once, so what lies between two of them stays together.
 * Sound comes after the picture it belongs to (sorted by its middle): a jump of the clock shows in the
 * picture, and has to be known by then.
 */
function inOrder(video, audio) {
  const periods = (list) => {
    const out = [];
    for (const s of list) { if (!out.length || s.discontinuity) out.push([]); out.at(-1).push(s); }
    return out;
  };
  const v = periods(video), a = periods(audio);
  if (v.length !== a.length || v.some((list, k) => Math.abs(list[0].startTime - a[k][0].startTime) > 30)) {
    throw new UnsupportedMediaError('The picture and the sound of this stream are not cut in the same places.');
  }
  const at = (s, first) => s.startTime - first.startTime + (s.sound ? s.duration / 2 : 0);
  return v.flatMap((list, k) => [...list.map((s) => [at(s, list[0]), s]), ...a[k].map((s) => [at(s, a[k][0]), s])]
    .sort((x, y) => x[0] - y[0]).map((x) => x[1])
    .map((s, i) => ({ ...s, discontinuity: k > 0 && i === 0 })));
}

export class HlsTsSource {
  /**
   * @param {string} url master or media playlist
   * @param {object} [o] - { quality: 'highest'|'lowest'|bandwidth|'WxH', origin, fetch, concurrency, retries, stallMs, backoffMs }
   */
  constructor(url, o = {}) {
    this.url = url;
    this.o = o;
    this.warnings = [];
    this._pulse = {};
  }

  _get(url, signal) {
    const { fetch, retries, stallMs, backoffMs } = this.o;
    return fetchBytes(url, { fetch, retries, stallMs, backoffMs, signal, pulse: this._pulse });
  }

  async open(signal) {
    const text = async (u) => new TextDecoder().decode((await this._get(u, signal)).bytes);
    let mediaUrl = this.url, audioUrl = null;
    let pl = parsePlaylistText(await text(mediaUrl), mediaUrl);
    if (pl.variants.length) {
      // TS here is H.264: pick among the variants that are not declared as something else
      const h264 = pl.variants.filter((v) => !/(^|,)\s*(hvc1|hev1|dvh1|dvhe|av01|vp09|mp4v)/i.test(v.codecs || ''));
      const stream = new HlsStream(this.url, h264.length ? h264 : pl.variants);
      stream.audioRenditions = pl.audioRenditions;
      stream.select(this.o.quality || 'highest');
      const v = stream.selected;
      const audio = resolveAudioRendition(stream, v);
      if (audio && v.audioGroup && audio.url !== v.url) audioUrl = audio.url;
      this.bandwidth = v.bandwidth;
      mediaUrl = v.url;
      pl = parsePlaylistText(await text(mediaUrl), mediaUrl);
    }
    this.segments = this._segments(pl);
    this.duration = this.segments.reduce((n, s) => n + s.duration, 0);
    /** The segments that hold the sound: a rendition of its own, or the same ones. */
    this._sound = this.segments;
    if (audioUrl) {
      this._sound = this._segments(parsePlaylistText(await text(audioUrl), audioUrl)).map((s) => ({ ...s, sound: true }));
      this.segments = inOrder(this.segments, this._sound);
      this._sound = this.segments.filter((s) => s.sound);
    }

    // the first segment (of each rendition) says what the stream holds; it is kept for batches()
    const first = [this.segments.find((s) => !s.sound), ...(audioUrl ? [this._sound[0]] : [])];
    await Promise.all(first.map(async (s) => { s.bytes = await this._segment(s, signal); }));
    const demux = this._demuxer();
    for (const s of first) demux.push(s.bytes, s.sound);
    demux.flush();
    const { video, audio } = demux.take();
    if (!(demux.v || demux).hasPmt) throw new UnsupportedMediaError('The segments are not MPEG-TS.');
    video.splice(0, video.length, ...videoTimes().push(video, true));
    if (!video.length && !audio.length) throw new UnsupportedMediaError('The first segment has no H.264 video and no AAC or MP3 audio.');
    const { videoPid } = demux.v || demux, { audioPid } = demux.a || demux;
    this.video = video.length || videoPid >= 0 ? { timescale: CLOCK } : null;
    this.frameSeconds = frameSeconds(video.map((s) => s.dts / CLOCK));
    // a stream can announce audio that starts in a later segment
    this.audio = audioFormat(audio) || (audioPid >= 0 ? await this._findAudio(signal) : null);
    const min = (list) => list.reduce((m, s) => Math.min(m, s.pts), Infinity);
    this._base = this.o.origin !== undefined ? this.o.origin * CLOCK : Math.min(min(video), min(inPlace(audio)));
    this.origin = this._base / CLOCK;
    return this;
  }

  /** The segments of a media playlist, if they can be read. */
  _segments(pl) {
    if (!pl.segments.length) throw new UnsupportedMediaError('The playlist has no segments.');
    if (pl.initSegmentUrl) throw new UnsupportedMediaError('This stream uses fMP4 segments, which streamed downloads do not support yet.');
    if (!pl.ended) throw new UnsupportedMediaError('The event is still live. Download it when it has ended.');
    if (pl.segments.some((s) => s.encryption)) throw new UnsupportedMediaError('The stream is encrypted.');
    if (pl.segments.some((s) => s.gap)) throw new UnsupportedMediaError('The stream has missing segments (#EXT-X-GAP).');
    let nextByte = 0;
    return pl.segments.map((s) => {
      if (!s.byteRange) { nextByte = 0; return { ...s, range: null }; }
      const [len, at] = s.byteRange.split('@').map(Number);
      const from = Number.isFinite(at) ? at : nextByte;
      nextByte = from + len;
      return { ...s, range: [from, from + len - 1] };
    });
  }

  _demuxer() { return this._sound === this.segments ? new TsDemuxer() : new PairDemuxer(); }

  /** The audio frames of one segment. */
  _audioOf(bytes) {
    const demux = new TsDemuxer();
    demux.push(bytes);
    demux.flush();
    return demux.take().audio;
  }

  async _findAudio(signal) {
    for (const s of this._sound.slice(1, 20)) {
      const audio = this._audioOf(await this._segment(s, signal));
      if (audio.length) return audioFormat(audio);
    }
    return null;
  }

  async _segment(s, signal) {
    const { fetch, retries, stallMs, backoffMs } = this.o;
    const { bytes } = await fetchBytes(s.url, { fetch, retries, stallMs, backoffMs, signal, range: s.range || undefined, exact: true, pulse: this._pulse });
    if (!isTs(bytes)) throw new DownloadError(`Not an MPEG-TS segment: ${cleanUrl(s.url)}`, { code: 'bad_segment', url: s.url });
    return bytes;
  }

  /** Audio frames from `n` segments spread over the stream: an array of runs of consecutive frames. */
  async sampleAudio(n, signal) {
    if (!this.audio) return [];
    const total = this._sound.length;
    const picks = [...new Set(Array.from({ length: Math.min(n, total) }, (_, i) => Math.floor((i + 0.5) * total / Math.min(n, total))))];
    const out = [];
    for await (const bytes of prefetchOrdered(picks, (i, sig) => this._segment(this._sound[i], sig), { concurrency: this.o.concurrency || 6, signal })) {
      out.push(this._audioOf(bytes));
    }
    return out.filter((r) => r.length);
  }

  /**
   * @returns {AsyncGenerator<{video: object[], audio: object[], bytes: number}>} one batch per segment (video or
   *   audio alone where the audio is a rendition of its own), in decode order. video: {data, pts, dts,
   *   duration, key, params, sps, pps} in 90 kHz ticks from zero; audio: {data, time, ...} in seconds from zero.
   */
  async *batches(signal) {
    const demux = this._demuxer();
    let base = this._base, rebase = false;
    let old = null; // the clock before an untagged jump: sound from before it can still come, in segments of its own
    let lastDts = null, delta = 3003, videoEnd = 0, audioEnd = 0, lastAudio = null;
    let pendingVideo = [], pendingAudio = []; // after a discontinuity, until its first picture is known
    const times = videoTimes();
    const emit = (video, audio) => {
      const outV = [], outA = [];
      if (video.length) this.video ||= { timescale: CLOCK }; // a picture nothing announced
      for (const s of video) {
        const step = lastDts === null ? 0 : s.dts - base - lastDts;
        if (step > 0 && step <= JUMP_AHEAD) delta = step; // (below 1 fps a frame lasts seconds)
        lastDts = s.dts - base;
        const { sps, pps, params } = s;
        videoEnd = Math.max(videoEnd, s.pts - base + delta);
        outV.push({ data: s.data, pts: s.pts - base, dts: s.dts - base, duration: delta, key: s.key, params, sps, pps });
      }
      for (const f of audio) {
        if (old && Math.abs(f.pts - old.next) <= Math.abs(f.pts - old.end)) old = null; // the sound has jumped too
        const t = f.pts - (old || { base }).base;
        if (lastAudio === null || Math.abs(t - lastAudio) < CLOCK) audioEnd = t + f.samples * CLOCK / f.sampleRate; // (not a stray timestamp)
        lastAudio = t;
        outA.push({ ...f, time: t / CLOCK });
      }
      return { video: outV, audio: outA };
    };
    /** Split a list at an untagged timestamp jump. */
    const settle = (final) => {
      if (!rebase) return;
      if (this.video && !pendingVideo.length && !final) return;
      const first = pendingVideo.length ? pendingVideo.reduce((m, s) => Math.min(m, s.pts), Infinity)
        : pendingAudio.length ? pendingAudio[0].pts : null;
      if (first === null) return;
      base = first - Math.max(0, this.video && audioEnd - videoEnd < CLOCK ? videoEnd : audioEnd); // (sound that goes on well after the picture is not cut off)
      rebase = false;
      lastDts = null;
    };
    const { maxAhead, maxBytes } = this.o;
    const concurrency = (this.o.concurrency || 6) * (this._sound === this.segments ? 1 : 2); // (audio segments are small)
    const load = async (s, sig) => {
      const kept = s.bytes;
      s.bytes = null;
      return { s, bytes: kept || await this._segment(s, sig) };
    };
    for await (const { s, bytes } of prefetchOrdered(this.segments, load, { concurrency, maxAhead, maxBytes, sizeOf: (r) => r.bytes.length, signal })) {
      const ready = { video: [], audio: [] };
      const move = (batch) => {
        for (const v of batch.video) pendingVideo.push(v); // (spread, an hour of sound is too many arguments)
        for (const a of batch.audio) pendingAudio.push(a);
        if (rebase) settle(false);
        if (rebase) return;
        const r = emit(pendingVideo, pendingAudio);
        pendingVideo = []; pendingAudio = [];
        for (const v of r.video) ready.video.push(v);
        for (const a of r.audio) ready.audio.push(a);
      };
      if (s.discontinuity && s !== this.segments[0]) { // (there is nothing before the first one to join)
        demux.flush();
        const last = demux.take();
        move({ video: times.push(last.video, true), audio: last.audio });
        times.reset();
        if (rebase) { settle(true); move({ video: [], audio: [] }); }
        demux.reset();
        old = null;
        rebase = true;
      }
      const size = bytes.length;
      demux.push(bytes, s.sound);
      if (!this.o.fetch) free(bytes); // (a host's own fetch may keep them)
      const batch = demux.take();
      batch.video = times.push(batch.video, false);
      if (!rebase && lastDts !== null && batch.video.length) {
        // an untagged jump at the start of a segment
        const k = batch.video.findIndex((v, j) => {
          const prev = j ? batch.video[j - 1].dts - base : lastDts;
          const d = v.dts - base - prev;
          return d < -JUMP_BACK || d > JUMP_AHEAD;
        });
        const at = batch.video[k]?.dts;
        const prevDts = k ? batch.video[k - 1]?.dts : lastDts + base;
        // no picture for a while, if that is where the playlist has this segment; else the clock jumped
        const off = (batch.video.at(-1).dts - base) / CLOCK - s.endTime;
        if (k >= 0 && Math.abs(off) >= Math.abs(off - (at - prevDts) / CLOCK)) {
          const near = (p) => Math.abs(p - at) < Math.abs(p - prevDts);
          this.warnings.push(`The timestamps jump near ${Math.round(Math.max(0, videoEnd) / CLOCK)} s without a discontinuity tag.`);
          move({ video: batch.video.slice(0, k), audio: batch.audio.filter((a) => !near(a.pts)) });
          old = { base, end: prevDts, next: at };
          rebase = true;
          move({ video: batch.video.slice(k), audio: batch.audio.filter((a) => near(a.pts)) });
          yield { ...ready, bytes: size };
          continue;
        }
      }
      move(batch);
      yield { ...ready, bytes: size };
    }
    demux.flush();
    const tail = demux.take();
    for (const v of times.push(tail.video, true)) pendingVideo.push(v);
    for (const a of tail.audio) pendingAudio.push(a);
    if (rebase) settle(true);
    const r = emit(pendingVideo, pendingAudio);
    if (r.video.length || r.audio.length) yield { ...r, bytes: 0 };
    if (times.repaired) this.warnings.push(`${times.repaired} video frames had a damaged timestamp and were kept in sequence.`);
    const end = Math.max(videoEnd, 0) / CLOCK;
    if (this.video && Math.abs(end - this.duration) > Math.max(2, this.duration * 0.002)) {
      this.warnings.push(`The video is ${end.toFixed(1)} s but the playlist lists ${this.duration.toFixed(1)} s.`);
    }
  }

  /** Sample entry for a video sample (cached by the caller under its `key`). */
  entryFor(s) { return avcSampleEntry(s.sps, s.pps); }
  entryKey(s) { return [s.sps, ...s.pps].map((x) => x.join(',')).join('|'); }
}
