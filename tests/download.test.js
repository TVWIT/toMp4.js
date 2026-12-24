/**
 * Plain downloads: an HLS recording copied into one MP4 as it arrives, its audio in the video's
 * segments or in a rendition of its own. Synthetic media: a white flash and a beep every second.
 *
 * Run: node tests/download.test.js   (the end-to-end tests need ffmpeg and ffprobe)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as M from './described/media.mjs';
import { createDownload, createDescribedDownload, toMp4 } from '../src/index.js';
import { fetchBytes, prefetchOrdered } from '../src/stream/fetch.js';

const ffmpeg = M.hasFfmpeg() ? {} : { skip: 'ffmpeg not found' };
const dir = mkdtempSync(join(tmpdir(), 'tomp4-download-'));
const p = (f) => join(dir, f);
const WRAP = 2 ** 33 / 90000; // where the 33-bit clock starts again
let srv, fault = () => null;
before(async () => {
  if (ffmpeg.skip) return;
  M.makeHls(p('muxed'), { seconds: 12, parts: 2 });
  M.makeSplitHls(p('split'), { seconds: 12, parts: 3, tsOffset: [WRAP - 5, 10, 5000] });
  M.makeSplitHls(p('untagged'), { seconds: 12, parts: 3, untagged: true, tsOffset: [5000, 10, 900] });
  srv = await M.serve(dir, (...a) => fault(...a));
});
after(async () => { await srv?.close(); rmSync(dir, { recursive: true, force: true }); });

let outs = 0;
async function make(path, o = {}) {
  const file = p(`out${outs++}.mp4`);
  const r = await createDownload({ source: `${srv.url}/${path}`, target: new M.FileTarget(file), backoffMs: 5, ...o });
  return { file, r };
}
/** Every second has its flash and its beep, together. (Parts are 12 s: the first beep of one can lose the frame that overlapped the join, and in ffmpeg 9 the very first has the encoder's run-in before it.) */
function inSync(file, seconds, stream = 0) {
  assert.equal(M.decodeErrors(file), '');
  const flashes = M.flashStarts(M.frames(file)), beeps = M.toneStarts(M.pcm(file, stream), 1000);
  assert.equal(flashes.length, seconds);
  assert.equal(beeps.length, seconds);
  flashes.forEach((t, i) => { assert.ok(Math.abs(beeps[i] - t) < (i % 12 ? 0.012 : 0.035), `second ${i}: flash at ${t}, beep at ${beeps[i]}`); });
  assert.ok(Math.abs(flashes.at(-1) - (seconds - 1)) < 0.15, `last flash at ${flashes.at(-1)}`);
}

for (const [path, seconds] of [['muxed/media.m3u8', 24], ['split/master.m3u8', 36], ['untagged/master.m3u8', 36]]) {
  test(`${path}: every frame, in sync across the joins`, ffmpeg, async () => {
    const seen = [];
    const { file, r } = await make(path, { onProgress: (x) => seen.push(x) });
    assert.deepEqual(M.probe(file).streams.map((s) => s.codec_name), ['h264', 'aac']);
    assert.equal(M.frames(file).length, seconds * 30);
    assert.ok(Math.abs(r.seconds - seconds) < 0.2, `${r.seconds} s`);
    inSync(file, seconds);
    assert.deepEqual([seen[0].phase, seen.at(-1).phase, Math.round(seen.at(-1).total)], ['prepare', 'finish', seconds]);
    assert.ok(seen.every((x, i) => !i || x.seconds >= seen[i - 1].seconds - 0.5));
  });
}

test('described downloads read a separate audio rendition too', ffmpeg, async () => {
  const file = p('described.mp4');
  await createDescribedDownload({ source: `${srv.url}/split/master.m3u8`, cues: [], mode: 'dual', target: new M.FileTarget(file), codecs: M.ffmpegCodecs });
  inSync(file, 36, 0);
  inSync(file, 36, 1);
});

test('a hiccup is retried; sound that cannot be had is a failure, not a silent file', ffmpeg, async () => {
  fault = (path, n) => (n === 1 && /_0002\.ts$/.test(path) ? 503 : null);
  srv.counts.clear();
  inSync((await make('split/master.m3u8')).file, 36);
  fault = (path) => (/p1_1_0001\.ts$/.test(path) ? 403 : null);
  const target = new M.FileTarget(p('silent.mp4'));
  let aborted = false;
  target.abort = async () => { aborted = true; };
  await assert.rejects(createDownload({ source: `${srv.url}/split/master.m3u8`, target }), { name: 'DownloadError', status: 403 });
  assert.ok(aborted);
  await assert.rejects(toMp4(`${srv.url}/split/master.m3u8`), { name: 'DownloadError', status: 403 });
  fault = () => null;
});

test('cancel: stops, and discards what was written', ffmpeg, async () => {
  const ctl = new AbortController();
  const target = new M.FileTarget(p('cancelled.mp4'));
  let aborted = false;
  target.abort = async () => { aborted = true; };
  const onProgress = ({ seconds }) => { if (seconds > 8) ctl.abort(); };
  await assert.rejects(createDownload({ source: `${srv.url}/split/master.m3u8`, target, signal: ctl.signal, onProgress }), { name: 'AbortError' });
  assert.ok(aborted);
});

test('renditions cut in different places are refused, not put out of sync', ffmpeg, async () => {
  writeFileSync(p('split/audio2.m3u8'), readFileSync(p('split/audio.m3u8'), 'utf8').replace('#EXT-X-DISCONTINUITY\n', ''));
  writeFileSync(p('split/bad.m3u8'), readFileSync(p('split/master.m3u8'), 'utf8').replace('audio.m3u8', 'audio2.m3u8'));
  await assert.rejects(make('split/bad.m3u8'), { name: 'UnsupportedMediaError' });
});

// ---- recordings with something wrong with them

/** A copy of split/'s playlists as `name`, each changed by its function of [duration, file, starts a period] lists. */
function variant(name, from, change) {
  const read = (f) => readFileSync(p(`${from}/${f}.m3u8`), 'utf8').split('#EXT-X-DISCONTINUITY\n').map((part) => [...part.matchAll(/#EXTINF:([\d.]+),\n(.+)/g)].map((m) => ({ d: Number(m[1]), f: m[2] })));
  const lists = change(read('video'), read('audio'));
  lists.forEach((parts, k) => writeFileSync(p(`${from}/${name}-${k}.m3u8`), `#EXTM3U\n#EXT-X-TARGETDURATION:4\n${parts.map((l) => l.map((x) => `#EXTINF:${x.d.toFixed(6)},\n${x.f}\n`).join('')).join('#EXT-X-DISCONTINUITY\n')}#EXT-X-ENDLIST\n`));
  writeFileSync(p(`${from}/${name}.m3u8`), readFileSync(p(`${from}/master.m3u8`), 'utf8').replace('video.m3u8', `${name}-0.m3u8`).replace('audio.m3u8', `${name}-1.m3u8`));
  return `${from}/${name}.m3u8`;
}

test('an untagged jump is found before the sound after it, though the audio is listed a little short', ffmpeg, async () => {
  inSync((await make(variant('short', 'untagged', (v, a) => [v, a.map((l) => l.map((x) => ({ ...x, d: x.d - 0.02 })))]))).file, 36);
});

test('no picture for 16 s while the sound goes on: the last picture stays up, nothing is cut', ffmpeg, async () => {
  M.makeSplitHls(p('long'), { seconds: 48 });
  const { file, r } = await make(variant('dropout', 'long', ([v], a) => [[[...v.slice(0, 3), { ...v[3], d: v[3].d + 16 }, ...v.slice(8)]], a]));
  assert.ok(Math.abs(r.seconds - 48) < 0.2, `${r.seconds} s`);
  assert.deepEqual(r.warnings, []);
  assert.equal(M.toneStarts(M.pcm(file), 1000).length, 48);
  const flashes = M.flashStarts(M.frames(file));
  assert.equal(flashes.length, 32);
  assert.ok(Math.abs(flashes[16] - 32) < 0.05, `the picture returns at ${flashes[16]}`);
});

test('a part with sound and no picture keeps its place', ffmpeg, async () => {
  const { file, r } = await make(variant('blind', 'split', (v, a) => [[v[0], a[1], v[2]], a])); // (an audio segment has no picture in it)
  assert.ok(Math.abs(r.seconds - 36) < 0.2, `${r.seconds} s`);
  assert.equal(M.toneStarts(M.pcm(file), 1000).length, 36);
  const flashes = M.flashStarts(M.frames(file));
  assert.equal(flashes.length, 24);
  assert.ok(Math.abs(flashes[12] - 24) < 0.08, `the picture returns at ${flashes[12]}`);
});

test('an hour of sound that waits for a picture', ffmpeg, async () => {
  const hour = (l) => Array(900).fill({ ...l[0], d: 4 });
  await make(variant('hour', 'split', (v, a) => [[v[0], [{ ...a[1][0], d: 3600 }], v[2]], [a[0], hour(a[1]), a[2]]]));
});

test('a picture that starts after the first segment', ffmpeg, async () => {
  M.ff(['-copyts', '-i', p('muxed/p0_0000.ts'), '-map', '0:a', '-c', 'copy', '-muxdelay', '0', '-f', 'mpegts', p('muxed/sound.ts')]);
  writeFileSync(p('muxed/late.m3u8'), readFileSync(p('muxed/media.m3u8'), 'utf8').replace('p0_0000.ts', 'sound.ts'));
  const { file } = await make('muxed/late.m3u8');
  assert.equal(M.toneStarts(M.pcm(file), 1000).length, 24);
  assert.equal(M.flashStarts(M.frames(file)).length, 20);
});

test('sound that is missing from the recording itself is reported', ffmpeg, async () => {
  const warnings = async (name, change) => (await make(variant(name, 'long', change))).r.warnings.join();
  assert.match(await warnings('ends', (v, [a]) => [v, [a.slice(0, 3)]]), /sound ends at 1[12]\.\d s, the picture at 48\.\d s/);
  assert.match(await warnings('starts', (v, [a]) => [v, [[{ ...a[1], d: 8 }, ...a.slice(2)]]]), /sound starts at 4\.\d s/);
  assert.match(await warnings('none', ([v]) => [[v], [v]]), /no sound/); // (a video segment has no sound in it)
});

test('the simple route: an alternate audio playlist that is gone does not matter to a stream with its own sound', ffmpeg, async () => {
  writeFileSync(p('muxed/alt.m3u8'), '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="alt",NAME="Alt",URI="gone.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nmedia.m3u8\n');
  writeFileSync(p('alt.mp4'), (await toMp4(`${srv.url}/muxed/alt.m3u8`)).data);
  assert.deepEqual(M.probe(p('alt.mp4')).streams.map((x) => x.codec_name), ['h264', 'aac']);
});

test('a slow line: a request waiting for its turn has not stalled while others get data; one that is dead has', async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let turn = Promise.resolve(), tries = 0;
  const oneByOne = (url, { signal }) => { // answers one request at a time, as an HTTP/1.1 or a busy HTTP/2 connection does
    tries++;
    const mine = turn;
    let over;
    turn = new Promise((r) => { over = r; });
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { over(); reject(signal.reason); });
      mine.then(() => resolve(new Response(new ReadableStream({ async pull(c) { for (let i = 0; i < 5; i++) { await wait(20); c.enqueue(new Uint8Array(10)); } c.close(); over(); } }))));
    });
  };
  const pulse = {};
  const all = await Promise.all([1, 2, 3, 4, 5].map((n) => fetchBytes(`https://x/${n}`, { fetch: oneByOne, stallMs: 80, retries: 0, pulse })));
  assert.deepEqual([all.map((r) => r.bytes.length), tries], [[50, 50, 50, 50, 50], 5]);
  await assert.rejects(fetchBytes('https://x/dead', { fetch: (u, { signal }) => new Promise((_, no) => { signal.addEventListener('abort', () => no(signal.reason)); }), stallMs: 40, retries: 0, pulse }), /stalled/);
});

test('the simple route fetches a long playlist a few at a time', ffmpeg, async () => {
  M.loopHls(p('muxed'), 20);
  srv.stats.maxOpen = 0;
  await toMp4.downloadHls(`${srv.url}/muxed/loop.m3u8`);
  assert.ok(srv.stats.maxOpen <= 6, `${srv.stats.maxOpen} at once`);
});

test('memory: what is fetched ahead stays within its budget, however big the segments', async () => {
  const MB = 2 ** 20;
  for (const size of [0.2, 2, 15]) {
    let held = 0, most = 0, n = 0;
    const load = async () => { held += size; most = Math.max(most, held); await new Promise((r) => setTimeout(r, 1)); return { bytes: { length: size * MB } }; };
    for await (const _ of prefetchOrdered(Array(200).keys(), load, { concurrency: 12, maxBytes: 16 * MB })) { held -= size; n++; }
    assert.equal(n, 200);
    assert.ok(most <= Math.max(16 + size, 4 * size), `${size} MB segments: ${most} MB held`);
  }
});
