/**
 * Described downloads, end to end on synthetic media: every output is checked with
 * ffprobe / a full ffmpeg decode and by content (flash/beep sync, voice tones, frame
 * hashes), not with this library's own parsers. ffmpeg is also the audio codec here;
 * tests/described/browser.mjs runs the same pipeline with real browsers' WebCodecs.
 *
 * Run: node tests/described.test.js   (needs ffmpeg and ffprobe)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, openSync, writeSync, closeSync, ftruncateSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as M from './described/media.mjs';
import { createDescribedDownload, mp3Seconds, planCues } from '../src/described/index.js';
import { HlsTsSource } from '../src/stream/hls-source.js';
import { Mp4RangeSource } from '../src/stream/mp4-source.js';
import { StreamMp4Writer } from '../src/stream/mp4-writer.js';
import { Limiter, Mixer, loudness } from '../src/described/mix.js';
import { audioSpecificConfig } from '../src/described/codecs.js';
import { fetchBytes, prefetchOrdered } from '../src/stream/fetch.js';
import { TsDemuxer } from '../src/stream/ts-demux.js';

if (!M.hasFfmpeg()) { console.log('described: ffmpeg not found, skipped'); process.exit(0); }

const dir = mkdtempSync(join(tmpdir(), 'tomp4-described-'));
const p = (f) => join(dir, f);
let srv, cues;
before(async () => {
  M.makeHls(p('hls'), { seconds: 24 });
  M.makeMp4(p('a.mp4'), { seconds: 24 });
  M.makeClip(p('c2.mp3'), 2);
  M.makeClip(p('c1.mp3'), 1.2);
  srv = await M.serve(dir);
  cues = [
    { id: 'a', start: 2.3, pause: true, audioUrl: `${srv.url}/c2.mp3` },
    { id: 'b', start: 5.2, pause: false, audioUrl: `${srv.url}/c1.mp3` },
    { id: 'c', start: 11.5, pause: true, audioUrl: `${srv.url}/c1.mp3` },
    { id: 'd', start: 18.4, pause: true, audioUrl: `${srv.url}/c2.mp3` },
  ];
});
after(async () => { await srv.close(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
async function make(o) {
  const file = p(`out${n++}.mp4`);
  const target = new M.FileTarget(file);
  const r = await createDescribedDownload({ source: `${srv.url}/hls/master.m3u8`, cues, target, codecs: M.ffmpegCodecs, backoffMs: 10, ...o });
  return { file, r, target };
}

/** Beep minus flash, in ms, for every second of the file. */
function sync(file, stream = 0) {
  const beeps = M.toneStarts(M.pcm(file, stream), 1000, { threshold: 0.02 });
  const flashes = M.flashStarts(M.frames(file));
  assert.equal(beeps.length, flashes.length, `beeps ${beeps.length}, flashes ${flashes.length}`);
  return { beeps, flashes, ms: beeps.map((b, i) => (b - flashes[i]) * 1000) };
}
const within = (list, ms, what) => assert.ok(list.every((x) => Math.abs(x) <= ms), `${what}: ${list.map((x) => x.toFixed(1)).join(' ')}`);
const voices = (file, stream = 0) => M.toneStarts(M.pcm(file, stream), 3000);
const packets = (file, sel) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_packets', '-show_data_hash', 'MD5', '-show_entries', 'packet=data_hash,pts_time,dts_time,size,pos', '-of', 'json', file], { maxBuffer: 1 << 28 }).toString();
const hashes = (file, sel) => JSON.parse(packets(file, sel)).packets.map((x) => x.data_hash);

for (const [name, source] of [['HLS', () => `${srv.url}/hls/master.m3u8`], ['MP4', () => `${srv.url}/a.mp4`]]) {
  for (const audioCodec of ['aac', 'mp3']) {
    test(`${name} extended, ${audioCodec}: in sync before, between and after holds`, async () => {
      const { file, r } = await make({ source: source(), mode: 'extended', audioCodec });
      assert.equal(M.decodeErrors(file), '');
      assert.deepEqual(M.probe(file).streams.map((s) => s.codec_name), ['h264', audioCodec]);
      const s = sync(file);
      assert.equal(s.ms.length, 24);
      within(s.ms, 8, 'beep - flash');
      assert.equal(r.held, 3);
      const v = voices(file);
      const shift = (t) => r.holds.reduce((x, h) => (h.at <= t ? x + h.seconds : x), t);
      const want = [2.3 + 0.25, shift(5.2), 11.5 + 0.25 + r.holds[0].seconds, 18.4 + 0.25 + r.holds[0].seconds + r.holds[1].seconds];
      assert.equal(v.length, 4);
      within(v.map((t, i) => (t - want[i]) * 1000), 8, 'voice');
      // video: every frame once, the held ones held, all in order
      const fr = M.frames(file);
      const gaps = fr.slice(1).map((f, i) => f.t - fr[i].t);
      const long = gaps.map((g, i) => [g, fr[i].t]).filter(([g]) => g > 0.05);
      assert.equal(long.length, 3);
      within(long.map(([g], i) => (g - 1 / 30 - r.holds[i].seconds) * 1000), 1, 'hold length');
      const dur = Number(M.probe(file).format.duration);
      assert.ok(Math.abs(dur - 24 - r.heldSeconds) < 0.05, `duration ${dur}`);
    });
  }

  test(`${name} dual: original audio untouched, described track second`, async () => {
    const { file, r } = await make({ source: source(), mode: 'dual', language: 'eng' });
    assert.equal(M.decodeErrors(file), '');
    const [v, a0, a1] = M.probe(file).streams;
    assert.equal(v.codec_type, 'video');
    assert.equal(a0.disposition.default, 1);
    assert.equal(a1.disposition.default, 0);
    assert.equal(a1.disposition.visual_impaired, 1);
    assert.equal(a1.tags.language, 'eng');
    within(sync(file, 0).ms, 8, 'original');
    within(sync(file, 1).ms, 8, 'described');
    assert.equal(voices(file, 0).length, 0);
    within(voices(file, 1).map((t) => (t - 5.2) * 1000), 8, 'voice');
    assert.deepEqual(r.omitted.map((x) => [x.id, x.reason]), [['a', 'needs_pause'], ['c', 'needs_pause'], ['d', 'needs_pause']]);
    const src = name === 'MP4' ? p('a.mp4') : null;
    if (src) {
      assert.deepEqual(hashes(file, 'a:0'), hashes(src, 'a:0'));
      assert.deepEqual(hashes(file, 'v:0'), hashes(src, 'v:0'));
      assert.deepEqual(M.frames(file).map((f) => f.y), M.frames(src).map((f) => f.y));
    } else { // ADTS headers come off; compare the decoded sound
      const h = (...f) => createHash('md5').update(M.ff([...f, '-map', '0:a:0', '-f', 's16le', '-'])).digest('hex');
      // (without the service table, which crashes ffmpeg 7.0.2's static build)
      const all = Buffer.concat(Array.from({ length: 6 }, (_, i) => readFileSync(p(`hls/p0_000${i}.ts`))));
      writeFileSync(p('all.ts'), Buffer.concat(Array.from({ length: all.length / 188 }, (_, i) => all.subarray(i * 188, i * 188 + 188)).filter((k) => (((k[1] & 31) << 8) | k[2]) !== 17)));
      assert.equal(h('-i', file), h('-i', p('all.ts')));
    }
  });
}

test('the programme is ducked under a clip and untouched elsewhere', async () => {
  const { file } = await make({ mode: 'described', voiceLevel: -60, cues: [{ id: 'x', start: 6.5, audioUrl: `${srv.url}/c2.mp3` }] });
  const x = M.pcm(file);
  const level = (t) => { let m = 0; for (let i = Math.round((t + 0.01) * 48000); i < (t + 0.07) * 48000; i++) m = Math.max(m, Math.abs(x[i])); return m; };
  const [l5, l7, l8, l10] = [5, 7, 8, 10].map((t) => level(t + 0.021));
  assert.ok(Math.abs(l7 / l5 - 0.35) < 0.03, `ducked to ${l7 / l5}`);
  assert.ok(Math.abs(l8 / l5 - 0.35) < 0.03);
  assert.ok(Math.abs(l10 / l5 - 1) < 0.02);
});

test('discontinuities: tagged, untagged, and a timestamp rollover stay in sync', async () => {
  // x264 parts with different origins; part 2 starts 30 s before the 33-bit rollover
  for (const [label, o] of [['tagged', {}], ['untagged', { untagged: true }], ['rollover', { tsOffset: [5, 95443.717 - 12 - 10, 3] }]]) {
    M.makeHls(p(`d-${label}`), { seconds: 10, parts: 3, ...o });
    const { file, r } = await make({ source: `${srv.url}/d-${label}/media.m3u8`, mode: 'extended', cues: [12.5, 22.5].map((t, i) => ({ id: `${i}`, start: t, pause: true, audioUrl: `${srv.url}/c1.mp3` })) });
    assert.equal(M.decodeErrors(file), '', label);
    const s = sync(file);
    assert.equal(s.ms.length, 30, label);
    within(s.ms, 25, `${label} beep - flash`); // up to 3/4 of an AAC frame at a join
    assert.equal(r.held, 2);
    if (label === 'untagged') assert.ok(r.warnings.some((w) => /without a discontinuity/.test(w)));
  }
});

test('29.97 fps, 44.1 kHz mono, and MP3 audio in TS', async () => {
  for (const [label, o, tol] of [['ntsc', { fps: '30000/1001' }, 25], ['mono44', { rate: 44100, mono: true }, 8], ['mp3', { audio: 'libmp3lame' }, 8]]) {
    M.makeHls(p(`f-${label}`), { seconds: 20, ...o });
    for (const mode of ['extended', 'dual']) {
      const { file, r } = await make({ source: `${srv.url}/f-${label}/media.m3u8`, mode, cues: [{ start: 3.3, pause: mode === 'extended', audioUrl: `${srv.url}/c1.mp3` }, { start: 15.3, pause: mode === 'extended', audioUrl: `${srv.url}/c1.mp3` }] });
      assert.equal(M.decodeErrors(file), '', label);
      const s = sync(file, mode === 'dual' ? 1 : 0);
      // a flash lands on the first frame at or after the second: up to one frame, never growing
      within(s.ms.map((x) => x - s.ms[0]), tol + 9, `${label} ${mode}`);
      assert.equal(voices(file, mode === 'dual' ? 1 : 0).length, 2);
      if (label === 'ntsc' && mode === 'extended') {
        const f = r.holds[0].seconds * 30000 / 1001;
        assert.ok(Math.abs(f - Math.round(f)) < 1e-3, `whole frames: ${f}`);
      }
    }
  }
});

test('a description still speaking at the end is finished; overlaps and bad cues', async () => {
  const { file, r } = await make({ mode: 'extended', cues: [
    { id: 'late', start: 23.5, pause: false, audioUrl: `${srv.url}/c2.mp3` },
    { id: 'over1', start: 4, pause: false, audioUrl: `${srv.url}/c2.mp3` },
    { id: 'over2', start: 5, pause: false, audioUrl: `${srv.url}/c1.mp3` },
    { id: 'hold', start: 6.9, pause: true, audioUrl: `${srv.url}/c1.mp3` },
    { id: 'gone', start: 99, pause: false, audioUrl: `${srv.url}/c1.mp3` },
    { id: 'nan', start: NaN, pause: true, audioUrl: `${srv.url}/c1.mp3` },
  ] });
  assert.equal(M.decodeErrors(file), '');
  assert.deepEqual(r.omitted.map((x) => x.reason).sort(), ['after_end', 'invalid']);
  assert.equal(r.moved[0].id, 'over2');
  const v = M.toneStarts(M.pcm(file), 3000, { gap: 0.1 });
  assert.equal(v.length, 4);
  assert.ok(v[3] + 2 < r.seconds + 0.01, 'the last clip fits');
  within(sync(file).ms, 8, 'sync');
});

test('audio only: described and extended m4a', async () => {
  for (const mode of ['audio', 'extended-audio']) {
    const { file } = await make({ mode });
    assert.equal(M.decodeErrors(file), '');
    assert.deepEqual(M.probe(file).streams.map((s) => s.codec_type), ['audio']);
    assert.equal(voices(file).length, mode === 'audio' ? 1 : 4);
  }
});

test('failures: retried, or a clean failure with no file', async () => {
  // transient: each fault hits the first two requests of a segment
  for (const kind of [503, 429, 'reset', 'short', 'stall']) {
    const s = await M.serve(dir, (path, k) => (/p0_000[13]\.ts/.test(path) && k <= 2 ? kind : null));
    const { file } = await make({ source: `${s.url}/hls/media.m3u8`, mode: 'extended', stallMs: 300 });
    assert.equal(M.decodeErrors(file), '', String(kind));
    await s.close();
  }
  // permanent
  for (const [path, code] of [[/p0_0004\.ts/, 'http'], [/c1\.mp3/, 'http'], [/p0_0000\.ts/, 'http']]) {
    const s = await M.serve(dir, (x) => (path.test(x) ? 404 : null));
    const target = new M.FileTarget(p('fail.mp4'));
    await assert.rejects(createDescribedDownload({ source: `${s.url}/hls/media.m3u8`, cues: cues.map((c) => ({ ...c, audioUrl: c.audioUrl.replace(srv.url, s.url) })), target, codecs: M.ffmpegCodecs, retries: 2, backoffMs: 5 }), (e) => e.code === code && e.status === 404);
    assert.equal(target.state, 'aborted');
    assert.ok(!existsSync(p('fail.mp4')));
    await s.close();
    for (let i = 0; i < 100 && s.stats.open; i++) await new Promise((r) => setTimeout(r, 20)); // the server hears of a cut connection a moment later
    assert.equal(s.stats.open, 0);
  }
  // the disk fills up
  const target = new M.FileTarget(p('full.mp4'));
  target.write = async () => { throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); };
  await assert.rejects(createDescribedDownload({ source: `${srv.url}/hls/media.m3u8`, cues, target, codecs: M.ffmpegCodecs, writeBytes: 65536 }), /full/);
  assert.ok(!existsSync(p('full.mp4')));
  // an HTML page where a segment should be, a live playlist, an encrypted one
  writeFileSync(p('live.m3u8'), readFileSync(p('hls/media.m3u8'), 'utf8').replace('#EXT-X-ENDLIST', '').replace('#EXT-X-PLAYLIST-TYPE:VOD\n', ''));
  writeFileSync(p('enc.m3u8'), readFileSync(p('hls/media.m3u8'), 'utf8').replace('#EXTINF', '#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF'));
  for (const [f, re] of [['live.m3u8', /still live/], ['enc.m3u8', /encrypted/]]) {
    const t = new M.FileTarget(p('x.mp4'));
    await assert.rejects(createDescribedDownload({ source: `${srv.url}/${f}`, cues, target: t, codecs: M.ffmpegCodecs }), re);
    assert.ok(!existsSync(p('x.mp4')));
  }
});

test('cancel at any point: rejects promptly, no file, no open requests', async () => {
  for (const phase of ['prepare', 'media', 'finish']) {
    const s = await M.serve(dir);
    const ctl = new AbortController();
    const target = new M.FileTarget(p('cancel.mp4'));
    const run = createDescribedDownload({ source: `${s.url}/hls/media.m3u8`, cues, target, codecs: M.ffmpegCodecs, signal: ctl.signal, onProgress: (x) => { if (x.phase === phase) ctl.abort(); } });
    await assert.rejects(run, { name: 'AbortError' });
    assert.equal(target.state, 'aborted');
    assert.ok(!existsSync(p('cancel.mp4')));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(s.stats.open, 0, phase);
    await s.close();
  }
});

test('past 4 GiB: co64, 64-bit mdat, decodes and stays in sync (sparse file)', async () => {
  // real frames, those of the first 17 s padded with a 9 MB filler NAL: 4.5 GiB, a few hundred KB on disk
  const file = p('big.mp4');
  const fd = openSync(file, 'w');
  const target = {
    position: 0, async abort() {}, async close() { closeSync(fd); },
    async write(b) {
      for (let o = 0; o < b.length; o += 65536) {
        const part = b.subarray(o, o + 65536);
        if (zeros.compare(part, 0, part.length, 0, part.length) !== 0) writeSync(fd, part, 0, part.length, this.position + o);
      }
      this.position += b.length;
      ftruncateSync(fd, this.position);
    },
    async writeAt(at, b) { writeSync(fd, b, 0, b.length, at); },
  };
  const PAD = 9 * 1024 * 1024, zeros = Buffer.alloc(65536);
  const source = new HlsTsSource(`${srv.url}/hls/media.m3u8`);
  const batches = source.batches.bind(source);
  source.batches = async function* (sig) {
    for await (const b of batches(sig)) {
      for (const s of b.video) {
        if (s.pts > 17 * 90000) continue;
        const d = s.data;
        Object.defineProperty(s, 'data', { get() { const o = new Uint8Array(d.length + 5 + PAD); o.set(d); new DataView(o.buffer).setUint32(d.length, PAD + 1); o[d.length + 4] = 12; return o; } });
      }
      yield b;
    }
  };
  const r = await createDescribedDownload({ source, cues, target, codecs: M.ffmpegCodecs, mode: 'extended' });
  assert.ok(r.bytes > 2 ** 32 + 2 ** 26, `${r.bytes}`);
  assert.equal(statSync(file).size, r.bytes);
  assert.ok(statSync(file).blocks * 512 < 60 * 2 ** 20, 'sparse');
  const pk = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_packets', '-show_entries', 'packet=pos', '-of', 'json', file], { maxBuffer: 1 << 28 })).packets;
  assert.equal(pk.length, 720);
  assert.ok(Number(pk.at(-1).pos) > 2 ** 32);
  // the picture and sound past 4 GiB (decoding the padded part too would only read zeros for minutes)
  const from = Math.ceil(17.5 + r.holds[0].seconds + r.holds[1].seconds);
  assert.equal(M.decodeErrors(file, from), '');
  const flashes = M.flashStarts(M.frames(file, from)).slice(1);
  const beeps = M.toneStarts(M.pcm(file), 1000, { threshold: 0.02 });
  assert.equal(beeps.length, 24);
  assert.ok(flashes.length >= 4);
  within(flashes.map((t, i) => (beeps[24 - flashes.length + i] - t) * 1000), 8, 'sync past 4 GiB');
});

test('writer: 64-bit times, co64 only when needed', async () => {
  const sink = { position: 0, tail: [], async write(b) { this.tail.push(b.slice()); this.position += b.length; }, async writeAt() {} };
  const w = new StreamMp4Writer(sink);
  const t = w.addTrack({ type: 'audio', timescale: 90000, sampleEntries: [new Uint8Array(0)] });
  await w.writeSample(t, new Uint8Array(1), { dts: 0, duration: 1 });
  w.extendTo(t, 2 ** 33);
  await w.finish();
  const all = Buffer.concat(sink.tail);
  assert.ok(all.includes('stco') && !all.includes('co64'));
  const at = all.indexOf('mdhd');
  assert.equal(all[at + 4], 1);
  assert.equal(Number(all.readBigUInt64BE(at + 28)), 2 ** 33);
});

test('MP4: moov at the end, not interleaved, 128 KB ranges only', async () => {
  M.ff(['-i', p('a.mp4'), '-c', 'copy', '-movflags', '0', p('tail.mp4')]);
  const { file } = await make({ source: `${srv.url}/tail.mp4`, mode: 'dual' });
  assert.deepEqual(hashes(file, 'a:0'), hashes(p('a.mp4'), 'a:0'));
  // all video, then all audio
  M.ff(['-i', p('a.mp4'), '-c', 'copy', '-max_interleave_delta', '0', '-f', 'mp4', '-movflags', '0', '-chunk_duration', '100000000', p('ni.mp4')]);
  const b = await make({ source: `${srv.url}/ni.mp4`, mode: 'dual' });
  assert.deepEqual(hashes(b.file, 'v:0'), hashes(p('a.mp4'), 'v:0'));
  const s = await M.serve(dir, (x, k, req) => { if (x === '/a.mp4') delete req.headers.range; return null; });
  await assert.rejects(new Mp4RangeSource(`${s.url}/a.mp4`).open(), /byte-range/);
  await s.close();
});

test('TS demux: the same access units whatever the push size', () => {
  const data = Buffer.concat(['p0_0000.ts', 'p0_0001.ts', 'p0_0002.ts'].map((f) => readFileSync(p(`hls/${f}`))));
  const run = (packetsPerPush) => {
    const d = new TsDemuxer();
    for (let o = 0; o < data.length; o += 188 * packetsPerPush) d.push(data.subarray(o, o + 188 * packetsPerPush));
    d.flush();
    const { video, audio } = d.take();
    return createHash('md5').update(JSON.stringify([video.map((v) => [v.pts, v.dts, v.key, v.data.length]), audio.map((a) => [Math.round(a.pts), a.data.length])])).digest('hex');
  };
  assert.equal(run(1), run(100000));
  assert.equal(run(7), run(1));
});

test('mixer: limiter is transparent below the ceiling, holds it above, keeps its place', async () => {
  const R = 48000;
  const quiet = new Float32Array(R).map((_, i) => 0.5 * Math.sin(i / 20));
  const go = (x) => { const l = new Limiter(1, R, -2); const out = []; for (let i = 0; i < x.length; i += 4097) out.push(...l.push([x.slice(i, i + 4097)])[0]); out.push(...l.flush()[0]); return out; };
  assert.deepEqual(go(quiet), [...quiet]);
  const loud = new Float32Array(R).map((_, i) => (i > 20000 && i < 30000 ? 1.4 : 0.5) * Math.sin(i / 20));
  const out = go(loud);
  assert.equal(out.length, R);
  assert.ok(Math.max(...out.map(Math.abs)) <= 10 ** (-2 / 20) + 1e-3);
  assert.deepEqual(out.slice(0, 15000), [...loud.slice(0, 15000)]);
  assert.ok(Math.abs(out.at(-1) / loud.at(-1) - 1) < 0.01);
  // holds and many roundings: the output is exactly as long as it should be
  const holds = Array.from({ length: 300 }, (_, i) => ({ at: i * 0.1, seconds: 1001 / 30000 * 7 }));
  const m = new Mixer({ sampleRate: 44100, channels: 1, holds, voices: [] });
  let len = 0;
  for (let i = 0; i < 31; i++) for (const b of await m.push([new Float32Array(44100)])) len += b[0].length;
  for (const b of await m.finish()) len += b[0].length;
  assert.ok(Math.abs(len - (31 + 300 * 1001 / 30000 * 7) * 44100) <= 1, `${len}`);
});

test('loudness matches ffmpeg ebur128; MP3 length is right', () => {
  M.ff(['-f', 'lavfi', '-i', 'anoisesrc=r=48000:a=0.1:d=8:c=pink:seed=1', '-ac', '1', p('n.wav')]);
  const x = M.pcm(p('n.wav'));
  const log = /I:\s+(-?[\d.]+) LUFS(?![\s\S]*I:\s)/.exec(spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', p('n.wav'), '-af', 'ebur128', '-f', 'null', '-']).stderr.toString())[1];
  assert.ok(Math.abs(loudness([x], 48000) - parseFloat(log)) < 0.2, `${loudness([x], 48000)} vs ${log}`);
  for (const [f, s] of [['c2.mp3', 2], ['c1.mp3', 1.2]]) {
    const got = mp3Seconds(new Uint8Array(readFileSync(p(f))));
    assert.ok(got >= s && got < s + 0.08, `${f}: ${got}`);
  }
});

test('plan: merged holds, voices never overlap, output clock', () => {
  const plan = planCues([{ start: 10, pause: true, seconds: 3 }, { start: 10, pause: true, seconds: 2 }, { start: 20, pause: false, seconds: 1 }], { duration: 60 });
  assert.equal(plan.holds.length, 1);
  assert.ok(Math.abs(plan.holds[0].seconds - (0.25 + 3 + 0.4 + 2 + 0.35)) < 0.011);
  assert.ok(Math.abs(plan.toOutput(20) - 20 - plan.holds[0].seconds) < 1e-9);
});

test('prefetch: ordered, bounded, and quiet when left early', async () => {
  let running = 0, max = 0, started = 0;
  const load = async (x, sig) => { started++; running++; max = Math.max(max, running); await new Promise((r) => setTimeout(r, 5 + (x % 3) * 5)); running--; if (sig.aborted) throw sig.reason; return { x, length: 10 }; };
  const got = [];
  for await (const r of prefetchOrdered(Array.from({ length: 40 }, (_, i) => i), load, { concurrency: 4 })) got.push(r.x);
  assert.deepEqual(got, Array.from({ length: 40 }, (_, i) => i));
  assert.equal(max, 4);
  started = 0;
  for await (const r of prefetchOrdered(Array.from({ length: 40 }, (_, i) => i), load, { concurrency: 4 })) { if (r.x === 2) break; }
  assert.ok(started < 14);
  await assert.rejects(fetchBytes('http://127.0.0.1:1/x', { retries: 1, backoffMs: 1 }), { name: 'DownloadError' });
});

test('AudioSpecificConfig: bare, or inside an ES descriptor', () => {
  assert.deepEqual([...audioSpecificConfig(Uint8Array.of(0x11, 0x90))], [0x11, 0x90]);
  const es = Uint8Array.of(0x03, 0x80, 0x80, 0x80, 0x22, 0, 0, 0, 0x04, 0x80, 0x80, 0x80, 0x14, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x05, 0x80, 0x80, 0x80, 0x02, 0x11, 0x90, 0x06, 1, 2);
  assert.deepEqual([...audioSpecificConfig(es)], [0x11, 0x90]);
});
