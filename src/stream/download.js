/**
 * An HLS recording as one MP4, made while it downloads: the media is copied, never re-encoded, and
 * goes to disk as it arrives. Memory stays the same whatever the length: a few segments, one write
 * buffer, and the MP4's index (about 1.5 MB an hour).
 *
 * @module stream/download
 */
import { HlsTsSource, audioFormat } from './hls-source.js';
import { StreamMp4Writer, audioSampleEntry } from './mp4-writer.js';
import { FrameClock, videoEntries, audioCopier } from './tracks.js';
import { throwIfAborted, yieldToPage, free } from './fetch.js';
import { UnsupportedMediaError } from './ts-demux.js';

/**
 * @param {object} o
 * @param {string} o.source HLS playlist URL, master or media (H.264 + AAC/MP3 in MPEG-TS, VOD)
 * @param {StreamTarget} o.target from openSaveTarget()
 * @param {string|number} [o.quality='highest'] HLS variant
 * @param {AbortSignal} [o.signal]
 * @param {(p: {phase: 'prepare'|'media'|'finish', seconds: number, total: number, bytes: number}) => void} [o.onProgress]
 * @param {string} [o.language] ISO 639-2 language of the audio
 * @param {number} [o.maxBytes=16777216] media held in memory, downloaded and not yet written
 * @returns {Promise<{bytes: number, bytesIn: number, seconds: number, warnings: string[]}>}
 *   On failure or cancel the target is aborted (nothing is left on disk) and the promise rejects.
 */
export async function createDownload(o) {
  const { target, signal } = o;
  try {
    const result = await build(o);
    throwIfAborted(signal);
    await target.close();
    return result;
  } catch (e) {
    try { await target.abort?.(); } catch { /* the failure below is the one to report */ }
    throwIfAborted(signal);
    throw e;
  }
}

async function build({ source: url, target, quality, signal, onProgress = () => {}, language, maxBytes = 16 * 1024 * 1024, retries = 10, ...net }) {
  throwIfAborted(signal);
  onProgress({ phase: 'prepare', seconds: 0, total: 0, bytes: 0 });
  const source = await new HlsTsSource(url, { ...net, quality, maxBytes, retries }).open(signal);
  const total = source.duration;
  const writer = new StreamMp4Writer(target);
  let video = null, entry, clock = null, writeAudio, videoEnd = 0, audioEnd = 0, bytesIn = 0;
  const see = () => {
    video = writer.addTrack({ type: 'video', timescale: source.video.timescale, origin: 0 });
    entry = videoEntries(writer, video, source);
  };
  const hear = (a) => {
    clock = new FrameClock(a);
    writeAudio = audioCopier(writer, writer.addTrack({ type: 'audio', timescale: a.sampleRate, language, sampleEntries: [audioSampleEntry(a)] }), clock);
  };
  if (source.video) see();
  if (source.audio) hear(source.audio);

  let turn = performance.now();
  const breathe = async () => {
    if (performance.now() - turn < 30) return;
    throwIfAborted(signal);
    await yieldToPage();
    turn = performance.now();
  };
  const copyAudio = async (frames) => { for (const f of frames) { await writeAudio(f); audioEnd = clock.time + clock.frameSeconds; await breathe(); } };

  for await (const batch of source.batches(signal)) {
    bytesIn += batch.bytes;
    if (!video && source.video) see(); // a picture or sound that nothing announced at the start
    for (const s of batch.video) {
      const desc = entry(s);
      if (!desc) continue;
      videoEnd = Math.max(videoEnd, s.pts + s.duration);
      await writer.writeSample(video, s.data, { pts: s.pts, dts: s.dts, duration: s.duration, key: s.key, desc });
      free(s.data);
      await breathe();
    }
    if (!clock && batch.audio.length) hear(audioFormat(batch.audio));
    if (clock) await copyAudio(clock.feed(batch.audio));
    onProgress({ phase: 'media', seconds: Math.min(total, Math.max(videoEnd / 90000, audioEnd)), total, bytes: bytesIn });
    await breathe();
  }
  if (clock) await copyAudio(clock.flush());
  if (video && !video.count) throw new UnsupportedMediaError('No video frames were found.');
  onProgress({ phase: 'finish', seconds: total, total, bytes: bytesIn });
  const { bytes, seconds } = await writer.finish();

  const warnings = [...source.warnings];
  if (video) {
    const end = videoEnd / 90000, s = (t) => `${t.toFixed(1)} s`;
    if (!audioEnd) warnings.push('The recording has no sound.');
    else if (clock.start > 1) warnings.push(`The sound starts at ${s(clock.start)}.`);
    if (audioEnd && end - audioEnd > 1) warnings.push(`The sound ends at ${s(audioEnd)}, the picture at ${s(end)}.`);
  }
  if (clock?.inserted) warnings.push(`${(clock.inserted * clock.frameSeconds).toFixed(2)} s of missing audio is silent.`);
  if (clock?.dropped) warnings.push(`${(clock.dropped * clock.frameSeconds).toFixed(2)} s of overlapping audio was dropped.`);
  if (clock?.badTimes) warnings.push(`${clock.badTimes} audio frames had a damaged timestamp and were kept in sequence.`);
  if (clock?.damaged) warnings.push(`${clock.damaged} damaged audio frames are silent.`);
  return { bytes, bytesIn, seconds, warnings };
}
