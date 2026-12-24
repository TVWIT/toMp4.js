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
import { prefetchOrdered } from '../src/stream/fetch.js';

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

test('the simple route fetches a long playlist a dozen at a time', ffmpeg, async () => {
  M.loopHls(p('muxed'), 20);
  srv.stats.maxOpen = 0;
  await toMp4.downloadHls(`${srv.url}/muxed/loop.m3u8`);
  assert.ok(srv.stats.maxOpen <= 12, `${srv.stats.maxOpen} at once`);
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
