/**
 * Described downloads on damaged or unusual input: stray timestamps, damaged headers and sizes,
 * compressed and short responses, frames without a save dialog. Synthetic media only.
 *
 * Run: node tests/described-robust.test.js   (the end-to-end tests need ffmpeg and ffprobe)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, readdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as M from './described/media.mjs';
import { createDescribedDownload, mp3Seconds } from '../src/described/index.js';
import { Limiter } from '../src/described/mix.js';
import { fetchBytes } from '../src/stream/fetch.js';
import { HlsTsSource, videoTimes } from '../src/stream/hls-source.js';
import { Mp4RangeSource } from '../src/stream/mp4-source.js';
import { openSaveTarget, saveKind } from '../src/stream/save.js';
import { TsDemuxer } from '../src/stream/ts-demux.js';
import * as api from '../src/index.js';

const ffmpeg = M.hasFfmpeg() ? {} : { skip: 'ffmpeg not found' };
const dir = mkdtempSync(join(tmpdir(), 'tomp4-robust-'));
const p = (f) => join(dir, f);
let srv;
before(async () => {
  if (ffmpeg.skip) return;
  M.makeHls(p('hls'), { seconds: 24 });
  M.makeMp4(p('a.mp4'), { seconds: 24 });
  M.makeClip(p('c1.mp3'), 1.2);
  M.makeClip(p('c2.mp3'), 2);
  srv = await M.serve(dir);
});
after(async () => { await srv?.close(); rmSync(dir, { recursive: true, force: true }); });

let outs = 0;
/**
 * ffmpeg as the codec, refusing more than `MAX_SECONDS` of sound: the test encoder keeps all of it in
 * memory, so a file made hours too long by a damaged timestamp must fail here, not fill the machine.
 */
const MAX_SECONDS = 300;
const capped = {
  ...M.ffmpegCodecs,
  async encoder(o) {
    const enc = await M.ffmpegCodecs.encoder(o);
    let n = 0;
    const push = enc.push.bind(enc);
    enc.push = async (b) => {
      n += b[0].length;
      if (n > MAX_SECONDS * o.sampleRate) throw new Error(`over ${MAX_SECONDS} s of sound`);
      return push(b);
    };
    return enc;
  },
};
async function make(o) {
  const file = p(`out${outs++}.mp4`);
  const target = new M.FileTarget(file);
  const r = await createDescribedDownload({ cues: [], target, codecs: capped, backoffMs: 5, ...o });
  return { file, r, target };
}
const beeps = (file, stream = 0) => M.toneStarts(M.pcm(file, stream), 1000, { threshold: 0.02 });
const packets = (file, sel) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_packets', '-show_data_hash', 'MD5', '-show_entries', 'packet=data_hash,pts_time', '-of', 'json', file], { maxBuffer: 1 << 28 })).packets;
class Sink {
  position = 0; state = 'open';
  async write(b) { this.position += b.length; }
  async writeAt() {}
  async close() { this.state = 'closed'; }
  async abort() { this.state = 'aborted'; }
}

// ------------------------------------------------------------------ fetch

/** A response as a page sees it. `sent` bytes arrive; the headers are the ones given. */
const reply = (sent, headers, type = 'cors', status = 200) => async () => ({
  ok: true, status, type, headers: new Headers(headers),
  body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(sent)); c.close(); } }),
});
const get = (fetch, o = {}) => fetchBytes('https://example.com/a', { fetch, retries: 0, backoffMs: 1, ...o });

test('a compressed response from another origin (Content-Length is the compressed size, the encoding is hidden)', async () => {
  assert.equal((await get(reply(5000, { 'content-length': '700' }))).bytes.length, 5000);
  assert.equal((await get(reply(40, { 'content-length': '61' }))).bytes.length, 40); // gzip made it longer
  assert.equal((await get(reply(5000, { 'content-length': '700', 'content-encoding': 'gzip' }))).bytes.length, 5000);
  // uncompressed and cut short
  await assert.rejects(get(reply(50000, { 'content-length': '100000' })), { code: 'truncated' });
  await assert.rejects(get(reply(99999, { 'content-length': '100000' }, 'basic')), { code: 'truncated' }); // all headers visible
  await assert.rejects(get(reply(99999, { 'content-length': '100000', 'content-encoding': 'identity' })), { code: 'truncated' });
});

test('a range that ends early', async () => {
  const short = reply(100, { 'content-length': '100' }, 'cors', 206); // Content-Range hidden
  assert.equal((await get(short, { range: [0, 999] })).bytes.length, 100); // may be the end of the file
  await assert.rejects(get(short, { range: [0, 999], exact: true }), { code: 'truncated' });
  const end = reply(100, { 'content-range': 'bytes 0-99/100' }, 'cors', 206);
  assert.equal((await get(end, { range: [0, 999] })).bytes.length, 100);
  await assert.rejects(get(end, { range: [0, 999], exact: true }), { code: 'truncated' });
});

test('MP4: a server that cuts ranges short is a failure, not a damaged file', ffmpeg, async () => {
  const file = readFileSync(p('a.mp4'));
  const fetch = async (u, o) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(o.headers.Range).map(Number);
    const to = Math.min(b, file.length - 1, a + (a > 30000 ? 9000 : 100000) - 1);
    return a >= file.length ? new Response('', { status: 416 }) : new Response(file.subarray(a, to + 1), { status: 206 });
  };
  const target = new Sink();
  await assert.rejects(createDescribedDownload({ source: 'http://x/a.mp4', cues: [], fetch, target, codecs: M.ffmpegCodecs, mode: 'dual', retries: 1, backoffMs: 1 }), { code: 'truncated' });
  assert.equal(target.state, 'aborted');
});

test('error messages leave the query string out', async () => {
  const url = 'https://user:pw@example.com/v/a.ts?token=SECRET#frag';
  for (const f of [async () => new Response('', { status: 403 }), async () => { throw new TypeError(`cannot load ${url}`); }, reply(10, { 'content-length': '9999' }, 'basic'), reply(10, {}, 'cors', 200)]) {
    const e = await fetchBytes(url, { fetch: f, retries: 0, backoffMs: 1, range: f.name === '' ? [0, 99] : undefined }).then(() => assert.fail(), (x) => x);
    assert.match(e.message, /https:\/\/example\.com\/v\/a\.ts/);
    assert.doesNotMatch(e.message, /SECRET|pw@|frag/);
    assert.equal(e.url, url);
  }
  const playlist = '#EXTM3U\n#EXTINF:4,\nhttps://example.com/s.ts?token=SECRET\n#EXT-X-ENDLIST\n';
  const src = new HlsTsSource('https://example.com/m.m3u8?token=SECRET', { fetch: async (u) => new Response(/m3u8/.test(u) ? playlist : '<html>'), retries: 0 });
  await assert.rejects(src.open(), (e) => e.code === 'bad_segment' && !/SECRET/.test(e.message));
});

// ------------------------------------------------------------------ the audio clock

const RATE = 48000, F = 1024 / RATE;
/** A source of AAC-like frames; `time(i)` and `also(i)` say what frame i claims. */
function frames({ seconds = 60, time = (i) => i * F, also = () => ({}), first = 0 }) {
  return {
    video: null, duration: seconds, warnings: [],
    audio: { codec: 'aac', sampleRate: RATE, channels: 2, samplesPerFrame: 1024, config: Uint8Array.of(0x11, 0x90) },
    async open() {},
    async sampleAudio() { return [[{ data: new Uint8Array(6).fill(2), channels: 2 }]]; },
    async* batches() {
      let i = first;
      for (let b = 0; b < seconds / 6; b++) {
        const audio = [];
        for (; i * F < (b + 1) * 6; i++) audio.push({ data: new Uint8Array(6).fill(1), time: time(i), channels: 2, sampleRate: RATE, ...also(i) });
        yield { video: [], audio, bytes: 1 };
      }
    },
  };
}
/** Run it: what was decoded, in order (1 a real frame, 0 silence), and the most memory asked for between two writes. */
async function clock(o) {
  const seen = [];
  let allocated = 0, most = 0;
  const codecs = {
    async decoder() {
      let out = [];
      return { outRate: RATE, outChannels: 2, async push(f) { for (const x of f) { if (x.data[0] !== 2) seen.push(x.data[0] === 1 ? 1 : 0); out.push([new Float32Array(1024), new Float32Array(1024)]); } }, take() { const r = out; out = []; return r; }, async finish() {}, close() {} };
    },
    async encoder() {
      let n = 0, out = [];
      return { kind: 'aac', delay: 0, samplesPerFrame: 1024, config: null, async push(b) { most = Math.max(most, allocated); allocated = 0; n += b[0].length; for (; n >= 1024; n -= 1024) out.push(new Uint8Array(3)); }, take() { const r = out; out = []; return r; }, async finish() { for (let i = 0; i < 4; i++) out.push(new Uint8Array(3)); }, close() {} };
    },
    async decodeClip() { return new Float32Array(48000); },
  };
  const Real = globalThis.Float32Array;
  globalThis.Float32Array = class Float32Array extends Real { constructor(...a) { super(...a); if (typeof a[0] === 'number') allocated += this.byteLength; } };
  try {
    const r = await createDescribedDownload({ source: frames(o), cues: [], target: new Sink(), codecs, mode: 'audio', voiceLevel: 0 });
    return { r, seen, real: seen.filter((x) => x).length, silent: seen.filter((x) => !x).length, MB: most / 1e6 };
  } finally { globalThis.Float32Array = Real; }
}
const ALL = Math.ceil(60 / F);

test('a stray audio timestamp keeps its place: nothing is silenced or lost', async () => {
  for (const [label, at, by] of [['+120 s', 470, 120], ['+1 h', 470, 3600], ['-1 h', 470, -3600], ['+3 frames', 470, 3 * F], ['-3 frames', 470, -3 * F], ['the first', 0, 120], ['the first, early', 0, -120], ['the last', ALL - 1, 3600]]) {
    const { r, real, silent } = await clock({ time: (i) => i * F + (i === at ? by : 0) });
    assert.deepEqual([real, silent], [ALL, 0], label);
    assert.ok(Math.abs(r.seconds - 60) < 0.05, `${label}: ${r.seconds}`);
  }
  // a damaged PES: one timestamp, and eight frames worked out from it
  for (const pes of [0, 60, 150]) {
    const { r, real, silent } = await clock({ time: (i) => i * F + (i >> 3 === pes ? 120 : 0), also: (i) => ({ derived: (i & 7) !== 0 }) });
    assert.deepEqual([real, silent], [ALL, 0], `PES ${pes}`);
    assert.ok(Math.abs(r.seconds - 60) < 0.05);
    assert.match(r.warnings.join(), /8 audio frames had a damaged timestamp/);
  }
  // three damaged PES in a row agree with each other, for about a second
  const three = await clock({ time: (i) => i * F + (i >= 800 && i < 848 ? 120 : 0), also: (i) => ({ derived: i % 16 !== 0 }) });
  assert.deepEqual([three.real, three.silent], [ALL, 0]);
  assert.ok(Math.abs(three.r.seconds - 60) < 0.05, `${three.r.seconds}`);
});

test('real gaps and overlaps are still silence and drops', async () => {
  const gap = await clock({ time: (i) => i * F + (i >= 470 ? 100 * F : 0) });
  assert.deepEqual([gap.real, gap.silent], [ALL, 100]);
  assert.equal(gap.seen.indexOf(0), 470);
  const over = await clock({ time: (i) => i * F - (i >= 470 ? 5 * F : 0) });
  assert.deepEqual([over.real, over.silent], [ALL - 5, 0]);
  // and one in the middle of the last few frames
  const last = await clock({ time: (i) => i * F + (i >= ALL - 1 ? 4 * F : 0) });
  assert.deepEqual([last.real, last.silent], [ALL, 4]);
});

test('an hour of missing audio takes no memory', async () => {
  for (const [label, o, silent] of [['gap', { time: (i) => i * F + (i >= 470 ? 1800 : 0) }, true], ['late start', { time: (i) => 1800 + i * F }, false]]) {
    const { r, real, seen, MB } = await clock(o);
    assert.equal(real, ALL, label);
    if (silent) assert.ok(Math.abs(seen.length * F - 1860) < 0.1);
    assert.ok(Math.abs(r.seconds - 1860) < 0.1, `${label}: ${r.seconds}`);
    assert.ok(MB < 8, `${label}: ${MB.toFixed(0)} MB`);
  }
});

test('a damaged header is one silent frame; a real change of format still counts', async () => {
  for (const bad of [{ sampleRate: 44100 }, { channels: 6 }]) {
    const { real, silent, seen } = await clock({ also: (i) => (i === 470 || i === 600 ? bad : {}) });
    assert.deepEqual([real, silent, seen[470], seen[600]], [ALL - 2, 2, 0, 0]);
  }
  await assert.rejects(clock({ also: (i) => (i >= 470 ? { sampleRate: 44100 } : {}) }), /sample rate changes at 10 s/);
});

test('TS: one damaged timestamp or header in the stream, every beep is still there', ffmpeg, async () => {
  const copy = (d) => { mkdirSync(p(d)); for (const f of readdirSync(p('hls'))) copyFileSync(p(`hls/${f}`), p(`${d}/${f}`)); };
  for (const [d, seg, skip] of [['spike', 'p0_0002.ts', 60], ['spike0', 'p0_0000.ts', 0]]) {
    copy(d);
    const b = readFileSync(p(`hls/${seg}`));
    let o = 188 * skip;
    for (; ; o += 188) if ((((b[o + 1] & 31) << 8) | b[o + 2]) === 0x101 && b[o + 1] & 0x40) break;
    let h = o + 4;
    if (b[o + 3] & 0x20) h += 1 + b[h];
    h += 9;
    let pts = (b[h] >> 1 & 7) * 2 ** 30 + ((b[h + 1] << 7) | (b[h + 2] >> 1)) * 32768 + ((b[h + 3] << 7) | (b[h + 4] >> 1));
    pts += d === 'spike' ? 120 * 90000 : -9.5 * 90000 + (pts < 12 * 90000 ? 0 : -110 * 90000);
    pts = Math.max(0, pts);
    const mid = Math.floor(pts / 32768) & 0x7FFF, low = pts & 0x7FFF;
    b[h] = (b[h] & 0xF0) | (Math.floor(pts / 2 ** 30) & 7) << 1 | 1;
    b[h + 1] = mid >> 7; b[h + 2] = ((mid & 127) << 1) | 1; b[h + 3] = low >> 7; b[h + 4] = ((low & 127) << 1) | 1;
    writeFileSync(p(`${d}/${seg}`), b);
  }
  copy('rate');
  const c = readFileSync(p('hls/p0_0002.ts'));
  let done = 0;
  for (let o = 188 * 60; o < c.length && !done; o += 188) {
    if ((((c[o + 1] & 31) << 8) | c[o + 2]) !== 0x101) continue;
    for (let i = o + 4; i < o + 180; i++) if (c[i] === 0xFF && c[i + 1] === 0xF1 && (c[i + 2] >> 2 & 15) === 3) { c[i + 2] = (c[i + 2] & ~0x3C) | (5 << 2); done = 1; break; }
  }
  assert.ok(done);
  writeFileSync(p('rate/p0_0002.ts'), c);
  const want = beeps((await make({ source: `${srv.url}/hls/media.m3u8`, mode: 'dual' })).file, 1);
  assert.equal(want.length, 24);
  for (const d of ['spike', 'spike0', 'rate']) {
    const { file } = await make({ source: `${srv.url}/${d}/media.m3u8`, mode: 'dual' });
    assert.equal(M.decodeErrors(file), '', d);
    for (const s of [0, 1]) {
      const got = beeps(file, s);
      assert.equal(got.length, 24, `${d}, track ${s}: ${got.map((x) => x.toFixed(1))}`);
      got.forEach((t, i) => assert.ok(Math.abs(t - want[i]) < 0.03, `${d}: beep ${i} ${t} not ${want[i]}`));
    }
    const fl = M.flashStarts(M.frames(file));
    assert.ok(Math.abs(fl[5] - want[5]) < 0.03, `${d}: picture at ${fl[5]}`);
  }
});

/** A copy of the test HLS whose `nth` video PES in segment `seg` (counting from packet `skip`) has `fix(pts, dts)` as its times. */
function patchVideo(name, seg, nth, fix, skip = 0) {
  mkdirSync(p(name));
  for (const f of readdirSync(p('hls'))) copyFileSync(p(`hls/${f}`), p(`${name}/${f}`));
  const b = readFileSync(p(`hls/${seg}`));
  const rd = (h) => (b[h] >> 1 & 7) * 2 ** 30 + ((b[h + 1] << 7) | (b[h + 2] >> 1)) * 32768 + ((b[h + 3] << 7) | (b[h + 4] >> 1));
  const wr = (h, x) => {
    x = ((x % 2 ** 33) + 2 ** 33) % 2 ** 33;
    const mid = Math.floor(x / 32768) & 0x7FFF, low = x % 32768;
    b[h] = (b[h] & 0xF0) | (Math.floor(x / 2 ** 30) & 7) << 1 | 1;
    b[h + 1] = mid >> 7; b[h + 2] = ((mid & 127) << 1) | 1; b[h + 3] = low >> 7; b[h + 4] = ((low & 127) << 1) | 1;
  };
  const starts = [];
  for (let o = 188 * skip; o < b.length; o += 188) if ((((b[o + 1] & 31) << 8) | b[o + 2]) === 0x100 && b[o + 1] & 0x40) starts.push(o);
  const o = starts.at(nth);
  let h = o + 4;
  if (b[o + 3] & 0x20) h += 1 + b[h];
  const both = (b[h + 7] & 0xC0) === 0xC0;
  const [pts, dts] = fix(rd(h + 9), both ? rd(h + 14) : rd(h + 9));
  wr(h + 9, pts);
  if (both) wr(h + 14, dts);
  writeFileSync(p(`${name}/${seg}`), b);
}

test('one damaged video timestamp does not set the length of the file', ffmpeg, async () => {
  const S = 90000;
  patchVideo('v120', 'p0_0002.ts', 10, (pts, dts) => [pts + 120 * S, dts + 120 * S]);
  patchVideo('vbit', 'p0_0002.ts', 10, (pts, dts) => [pts + 2 ** 32, dts + 2 ** 32]); // one bit
  patchVideo('vpts', 'p0_0002.ts', 10, (pts, dts) => [pts + 600 * S, dts]);
  patchVideo('vlast', 'p0_0005.ts', -1, (pts, dts) => [pts + 3600 * S, dts + 3600 * S]); // the very last picture
  patchVideo('vfirst', 'p0_0000.ts', 0, (pts, dts) => [pts - 5 * S, dts - 5 * S]); // and the first
  for (const d of ['v120', 'vbit', 'vpts', 'vlast', 'vfirst']) {
    const { file, r } = await make({ source: `${srv.url}/${d}/media.m3u8`, mode: 'dual' });
    assert.ok(Math.abs(r.seconds - 24) < 0.1, `${d}: ${r.seconds} s`);
    assert.match(r.warnings.join(), /1 video frames had a damaged timestamp/, d);
    assert.equal(M.decodeErrors(file), '', d);
    const fr = M.frames(file);
    assert.equal(fr.length, 720, d);
    assert.ok(fr[0].t < 0.05, `${d}: first picture at ${fr[0].t}`);
    const b = beeps(file, 1), fl = M.flashStarts(fr);
    assert.equal(b.length, 24, d);
    assert.equal(fl.length, 24, d);
    fl.forEach((t, i) => assert.ok(Math.abs(b[i] - t) < 0.01, `${d}: flash ${i} at ${t}, beep at ${b[i]}`));
  }
});

test('video times: a jump counts when the next frames follow it', () => {
  const D = 3000;
  const run = (dts, cut = dts.length) => {
    const t = videoTimes();
    const list = dts.map((d) => ({ dts: d, pts: d + D }));
    return [...t.push(list.slice(0, cut), false), ...t.push(list.slice(cut), true)].map((x) => [x.dts, x.pts - x.dts]);
  };
  const seq = (n, from = 0) => Array.from({ length: n }, (_, i) => from + i * D);
  const odd = [...seq(5), 9e6, ...seq(5, 6 * D)];
  assert.deepEqual(run(odd).map((x) => x[0]), seq(11));
  assert.deepEqual(run(odd, 6).map((x) => x[0]), seq(11)); // the odd one last in its batch: decided with the next
  const jump = [...seq(5), ...seq(6, 9e6)];
  assert.deepEqual(run(jump, 6).map((x) => x[0]), jump); // a real jump stays (and is rebased later)
  assert.deepEqual(run([...seq(5), 9e6]).map((x) => x[0]), seq(6)); // nothing after it to agree
  assert.ok(run([...seq(3), ...seq(3, 3 * D)]).every((x) => x[1] === D));
});

test('slides: below 1 fps and a real gap in the picture keep their times', ffmpeg, async () => {
  const BEEP = "aevalsrc='0.4*sin(2*PI*1000*t)*lt(mod(t,1),0.08)':s=48000:d=24";
  const x264 = (bf) => ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', ...(bf ? ['-bf', '2', '-g', '12'] : ['-g', '1'])];
  const pictures = (args) => ['-f', 'lavfi', '-i', `color=c=0x202020:s=160x90:${args}:d=24`, '-f', 'lavfi', '-i', BEEP];
  const cases = [['0.2', 'r=0.2', []], ['0.5', 'r=0.5', []], ['1', 'r=1', []], ['2', 'r=2', []], ['3', 'r=3', []], ['4', 'r=4', []],
    ['gap', 'r=30', ['-vf', "select='not(between(t,10,11.5))'", '-fps_mode', 'vfr']]];
  const times = (file) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file]).toString().trim().split('\n').map((l) => parseFloat(l)).filter(Number.isFinite).sort((x, y) => x - y);
  const near = (got, want, label) => {
    assert.equal(got.length, want.length, label);
    got.forEach((t, i) => assert.ok(Math.abs(t - got[0] - (want[i] - want[0])) < 0.01, `${label}: frame ${i} ${t - got[0]} s after the first, not ${want[i] - want[0]}`));
  };
  for (const [label, rate, extra] of cases) {
    const d = p(`slides-${label}`);
    mkdirSync(d);
    M.ff([...pictures(rate), ...extra, ...x264(false), '-c:a', 'aac', '-shortest', '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0', '-hls_playlist_type', 'vod', '-hls_segment_filename', join(d, 's%03d.ts'), join(d, 'media.m3u8')]);
    const segs = readdirSync(d).filter((f) => f.endsWith('.ts')).sort();
    // (without the service table, which crashes some static ffprobe builds)
    const all = Buffer.concat(segs.map((f) => readFileSync(join(d, f))));
    writeFileSync(join(d, 'all.ts'), Buffer.concat(Array.from({ length: all.length / 188 }, (_, i) => all.subarray(i * 188, i * 188 + 188)).filter((k) => (((k[1] & 31) << 8) | k[2]) !== 17)));
    const want = times(join(d, 'all.ts'));
    const src = await new HlsTsSource(`${srv.url}/slides-${label}/media.m3u8`).open();
    const got = [];
    for await (const b of src.batches()) got.push(...b.video.map((v) => v.pts / 90000));
    near(got.sort((x, y) => x - y), want, `HLS ${label}`);
    assert.deepEqual(src.warnings, [], label);
    const { file, r } = await make({ source: `${srv.url}/slides-${label}/media.m3u8`, mode: 'described' });
    assert.ok(Math.abs(r.seconds - 24) < 0.1, `HLS ${label}: ${r.seconds} s`);
    near(M.frames(file).map((x) => x.t), want, `HLS ${label} file`);
  }
  // an MP4 at 0.5 fps with B-frames: composition offsets of seconds are real
  M.ff([...pictures('r=0.5'), ...x264(true), '-c:a', 'aac', '-shortest', p('slides.mp4')]);
  const { file, r } = await make({ source: `${srv.url}/slides.mp4`, mode: 'described' });
  assert.ok(Math.abs(r.seconds - 24) < 0.1, `MP4: ${r.seconds} s`);
  assert.deepEqual(r.warnings, []);
  assert.equal(M.decodeErrors(file), '');
  near(M.frames(file).map((x) => x.t), times(p('slides.mp4')), 'MP4');
});

test('MP4: one damaged composition offset does not set the length of the file', ffmpeg, async () => {
  const bad = Buffer.from(readFileSync(p('a.mp4')));
  const at = bad.indexOf('ctts', 0, 'latin1');
  assert.ok(bad.readUInt32BE(at + 8) > 100);
  bad.writeInt32BE(0x30000000, at + 12 + 100 * 8 + 4);
  writeFileSync(p('cto.mp4'), bad);
  const { file, r } = await make({ source: `${srv.url}/cto.mp4`, mode: 'dual' });
  assert.ok(Math.abs(r.seconds - 24) < 0.1, `${r.seconds} s`);
  assert.match(r.warnings.join(), /1 damaged video composition offsets/);
  // (the frame's real offset is lost: ffmpeg may say its decode order is off, and decodes it)
  assert.doesNotMatch(M.decodeErrors(file), /^exit|rror while decoding|corrupt/i);
  assert.equal(M.frames(file).length, 720);
});

// ------------------------------------------------------------------ pictures and mixing

test('a pause at 0:00 holds the first picture', ffmpeg, async () => {
  M.ff(['-itsoffset', '1.5', '-i', p('a.mp4'), '-i', p('a.mp4'), '-map', '0:v', '-map', '1:a', '-c', 'copy', p('late.mp4')]);
  for (const [source, start] of [['hls/media.m3u8', 0], ['a.mp4', 0], ['late.mp4', 0.5]]) {
    const { file, r } = await make({ source: `${srv.url}/${source}`, cues: [{ start, pause: true, audioUrl: `${srv.url}/c2.mp3` }], mode: 'extended' });
    assert.equal(M.decodeErrors(file), '');
    const fr = M.frames(file);
    assert.ok(fr[0].t < (source === 'late.mp4' ? 1.6 : 0.1), `${source}: first picture at ${fr[0].t}`);
    assert.ok(Math.abs(fr[1].t - fr[0].t - 1 / 30 - r.heldSeconds) < 0.002, `${source}: held ${fr[1].t - fr[0].t} s`);
    const b = beeps(file), fl = M.flashStarts(fr);
    // (the late file's picture is 1.5 s behind its sound to begin with)
    const off = source === 'late.mp4' ? 0.5 : 0;
    for (const t of fl.slice(2).filter((y) => y < b.at(-1) + 0.6)) assert.ok(b.some((x) => Math.abs(x + off - t) < 0.01 || Math.abs(x - off - t) < 0.01), `${source}: flash at ${t}`);
  }
});

test('limiter: the ceiling holds whatever the block size', () => {
  const x = Float32Array.from({ length: RATE * 3 }, (_, i) => 0.97 * Math.sin(i / 20));
  for (const size of [128, 1024, 4097, 48000]) {
    const l = new Limiter(1, RATE, -2), out = [];
    for (let i = 0; i < x.length; i += size) out.push(...l.push([x.slice(i, i + size)])[0]);
    out.push(...l.flush()[0]);
    const top = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    assert.ok(top <= 10 ** (-2 / 20) + 1e-3, `${size}: ${top}`);
    assert.equal(out.length, x.length);
  }
});

test('origin counts when the playlist begins with a discontinuity', ffmpeg, async () => {
  writeFileSync(p('hls/disc0.m3u8'), readFileSync(p('hls/media.m3u8'), 'utf8').replace('#EXTINF', '#EXT-X-DISCONTINUITY\n#EXTINF'));
  const at = async (list) => {
    const src = await new HlsTsSource(`${srv.url}/hls/${list}`, { origin: 5 }).open();
    for await (const b of src.batches()) return b.video[0].pts;
  };
  assert.equal(await at('disc0.m3u8'), await at('media.m3u8'));
});

test('length of a clip: MP3 from its frames, anything else decoded', ffmpeg, async () => {
  const mk = (f, ...a) => { M.ff(['-f', 'lavfi', '-i', 'anoisesrc=r=24000:a=0.02:d=6:c=pink:seed=2', '-ac', '1', ...a, p(f)]); return new Uint8Array(readFileSync(p(f))); };
  for (const [f, ...a] of [['v.wav', '-c:a', 'pcm_s16le'], ['v.m4a', '-c:a', 'aac'], ['v.aac', '-c:a', 'aac'], ['v.ogg', '-c:a', 'libopus'], ['v.flac', '-c:a', 'flac'], ['v.webm', '-c:a', 'libopus'], ['v.mp3.wav', '-c:a', 'libmp3lame', '-f', 'wav']]) {
    assert.equal(mp3Seconds(mk(f, ...a)), null, f);
  }
  const mp3 = mk('v.mp3', '-c:a', 'libmp3lame', '-write_id3v1', '1', '-metadata', 'title=x');
  assert.ok(Math.abs(mp3Seconds(mp3) - 6) < 0.1);
  // junk before and inside it
  const junk = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7919 + (i >> 3)) & 255);
  const joined = new Uint8Array([...junk, ...mp3.subarray(0, 12000), ...junk, ...mp3.subarray(12000)]);
  assert.ok(Math.abs(mp3Seconds(joined) - 6) < 0.3, `${mp3Seconds(joined)}`);
  const { r } = await make({ source: `${srv.url}/hls/media.m3u8`, mode: 'extended', cues: [{ start: 3, pause: true, audioUrl: `${srv.url}/v.wav` }] });
  assert.ok(Math.abs(r.heldSeconds - 6.6) < 0.1, `${r.heldSeconds}`);
});

test('sound after the picture ends is kept whole, in every track', ffmpeg, async () => {
  M.ff(['-i', p('a.mp4'), '-i', p('a.mp4'), '-filter_complex', '[0:v]trim=0:18,setpts=PTS-STARTPTS[v]', '-map', '[v]', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-c:a', 'copy', p('tail.mp4')]);
  mkdirSync(p('tail'));
  M.ff(['-i', p('tail.mp4'), '-c', 'copy', '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0', '-hls_playlist_type', 'vod', '-hls_segment_filename', p('tail/%d.ts'), p('tail/media.m3u8')]);
  for (const source of ['tail.mp4', 'tail/media.m3u8']) {
    for (const mode of ['dual', 'described', 'extended']) {
      const { file, r } = await make({ source: `${srv.url}/${source}`, mode, cues: [{ start: 5.2, pause: mode === 'extended', audioUrl: `${srv.url}/c1.mp3` }] });
      assert.equal(M.decodeErrors(file), '', `${source} ${mode}`);
      const s = M.probe(file).streams.map((x) => Number(x.duration));
      const want = 24 + r.heldSeconds;
      assert.ok(s.every((d) => Math.abs(d - want) < 0.1), `${source} ${mode}: ${s} not ${want}`);
      for (let k = 0; k < (mode === 'dual' ? 2 : 1); k++) assert.equal(beeps(file, k).length, 24, `${source} ${mode} track ${k}`);
      if (mode === 'dual' && source === 'tail.mp4') assert.deepEqual(packets(file, 'a:0').map((x) => x.data_hash), packets(p('tail.mp4'), 'a:0').map((x) => x.data_hash));
    }
  }
});

test('an unknown mode discards the target', async () => {
  for (const mode of ['nope', 'toString']) {
    const target = new Sink();
    await assert.rejects(createDescribedDownload({ source: 'http://x/a.mp4', cues: [], target, mode }), /Unknown mode/);
    assert.equal(target.state, 'aborted');
  }
});

test('H.264 is picked over HEVC; HEVC only when there is nothing else', ffmpeg, async () => {
  const V = (bw, codecs, url) => `#EXT-X-STREAM-INF:BANDWIDTH=${bw},CODECS="${codecs}"\n${url}\n`;
  const avc = V(3000000, 'avc1.64001f,mp4a.40.2', 'hls/media.m3u8'), hevc = V(9000000, 'mp4a.40.2, hvc1.1.6.L120', 'none.m3u8');
  writeFileSync(p('two.m3u8'), `#EXTM3U\n${hevc}${avc}`);
  writeFileSync(p('one.m3u8'), `#EXTM3U\n${hevc}`);
  assert.equal((await new HlsTsSource(`${srv.url}/two.m3u8`, { retries: 3, backoffMs: 5 }).open()).bandwidth, 3000000);
  await assert.rejects(new HlsTsSource(`${srv.url}/one.m3u8`, { retries: 3, backoffMs: 5 }).open(), /HTTP 404 .*none\.m3u8/);
});

// ------------------------------------------------------------------ damaged structure

/** In its own process, so a hang is a failure rather than a stuck test run. */
function alone(code) {
  const r = spawnSync(process.execPath, ['--max-old-space-size=256', '--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url), timeout: 10000, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.signal || ''} ${r.stderr.slice(-300)}`);
  return r.stdout.trim();
}

test('damaged sizes and counts do not hang or fill memory', () => {
  const box = `
    const b = new Uint8Array(64), v = new DataView(b.buffer), a = (o, s) => [...s].forEach((c, i) => b[o + i] = c.charCodeAt(0));
    v.setUint32(0, 64); a(4, 'moov'); v.setUint32(8, 1); a(12, 'free'); // a 64-bit size of 0
    `;
  assert.equal(alone(`${box} import { findBox, findAllBoxes } from './src/parsers/mp4.js'; console.log(findBox(b, 'trak', 8), findAllBoxes(b, 'trak', 8).length);`), 'null 0');
  assert.match(alone(`${box} import { Mp4RangeSource } from './src/stream/mp4-source.js';
    const fetch = async () => new Response(b, { status: 206, headers: { 'content-range': 'bytes 0-63/64' } });
    await new Mp4RangeSource('http://x/a.mp4', { fetch }).open().catch((e) => console.log(e.message));`), /MP4/);
  assert.equal(alone(`import { parseElst } from './src/parsers/mp4.js';
    const b = new Uint8Array(40); new DataView(b.buffer).setUint32(12, 0xFFFFFFFF); console.log(parseElst(b, 0).length);`), '2');
  alone(`import { parseAvcSps } from './src/stream/mp4-writer.js';
    let bits = '01100111' + '01000010' + '00000000' + '00011110' + '1' + '1' + '010' + '111' + '0'.repeat(31) + '1' + '1'.repeat(31);
    while (bits.length % 8) bits += '0';
    const out = []; let z = 0;
    for (const x of bits.match(/.{8}/g).map((s) => parseInt(s, 2))) { if (z >= 2 && x <= 3) { out.push(3); z = 0; } out.push(x); z = x === 0 ? z + 1 : 0; }
    parseAvcSps(Uint8Array.from(out));`);
});

test('an MP4 index or a PES of impossible size is refused', async () => {
  const asked = [];
  const b = new Uint8Array(64);
  new DataView(b.buffer).setUint32(0, 0x7FFFFFFF);
  b.set([0x6D, 0x6F, 0x6F, 0x76], 4);
  const fetch = async (u, o) => { asked.push(o.headers.Range); return new Response(b, { status: 206, headers: { 'content-range': 'bytes 0-63/9000000000' } }); };
  await assert.rejects(new Mp4RangeSource('http://x/a.mp4', { fetch, retries: 0 }).open(), (e) => e.name === 'DownloadError' || /too large/.test(e.message));
  assert.equal(asked.length, 1, asked.join());
  const d = new TsDemuxer();
  Object.assign(d, { videoPid: 0x100, audioPid: -1, pmtPid: 0x1000 });
  const pk = new Uint8Array(188 * 1000);
  for (let o = 0; o < pk.length; o += 188) pk.set([0x47, 0x01, 0x00, 0x10], o);
  const first = pk.slice(0, 188);
  first[1] |= 0x40;
  d.push(first);
  assert.throws(() => { for (let i = 0; i < 1000; i++) d.push(pk); }, /damaged/);
});

test('an MP4 whose tables claim more than they hold is refused', ffmpeg, async () => {
  const file = readFileSync(p('a.mp4'));
  for (const type of ['stsz', 'stts', 'stco', 'stsc']) {
    const bad = Buffer.from(file), at = bad.indexOf(type, 0, 'latin1');
    if (type === 'stsz') { bad.writeUInt32BE(1, at + 8); bad.writeUInt32BE(0xFFFFFFF0, at + 12); } else bad.writeUInt32BE(0x7FFFFFFF, at + 8);
    const fetch = async (u, o) => { const [, a, b] = /bytes=(\d+)-(\d+)/.exec(o.headers.Range).map(Number); return new Response(bad.subarray(a, b + 1), { status: 206, headers: { 'content-range': `bytes ${a}-${Math.min(b, bad.length - 1)}/${bad.length}` } }); };
    await assert.rejects(new Mp4RangeSource('http://x/a.mp4', { fetch, retries: 0 }).open(), { name: 'UnsupportedMediaError', message: new RegExp(`damaged \\(${type}\\)`) });
  }
});

// ------------------------------------------------------------------ saving

/** A stand-in for the browser: `files` is its storage, `query` its lock list, `picker` its save dialog. */
async function browser({ files = new Set(), query = async () => ({ held: [] }), picker, top }, fn) {
  const handle = { getFile: async () => ({ size: 0 }), createWritable: async () => ({ async write() {}, async close() {}, async abort() {} }) };
  const folder = { async* keys() { yield* [...files]; }, async removeEntry(n) { files.delete(n); }, async getFileHandle(n) { files.add(n); return handle; } };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const locks = { query, request: async (n, f) => f() };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => folder }) }, locks } });
  globalThis.window = { showSaveFilePicker: picker };
  Object.defineProperty(globalThis.window, 'top', { get: top || (() => globalThis.window) });
  try { return await fn(handle); } finally { Object.defineProperty(globalThis, 'navigator', old); delete globalThis.window; }
}
const refuse = (name) => async () => { throw new DOMException('no', name); };

test('where the save dialog is not allowed the file goes to browser storage', async () => {
  await browser({ picker: refuse('SecurityError') }, async () => {
    assert.equal((await openSaveTarget({ suggestedName: 'a.mp4' })).kind, 'opfs');
    await assert.rejects(openSaveTarget({ suggestedName: 'a.mp4', prefer: 'file' }), { name: 'SecurityError' });
  });
  await browser({ picker: refuse('AbortError') }, async () => {
    assert.equal(saveKind(), 'file');
    await assert.rejects(openSaveTarget({ suggestedName: 'a.mp4' }), { name: 'AbortError' }); // closed by the viewer
  });
  const other = () => ({ get document() { throw new DOMException('cross-origin', 'SecurityError'); } });
  await browser({ picker: refuse('SecurityError'), top: other }, () => assert.equal(saveKind(), 'opfs'));
  await browser({ picker: refuse('SecurityError'), top: () => ({ document: {} }) }, () => assert.equal(saveKind(), 'file')); // a frame of the same origin
});

test('storage: files of other tabs stay when the lock list cannot be read', async () => {
  for (const query of [refuse('SecurityError'), null]) {
    const files = new Set(['other-tab']);
    await browser({ files, query }, () => openSaveTarget({ suggestedName: 'a.mp4', prefer: 'opfs' }));
    assert.ok(files.has('other-tab'));
  }
  const files = new Set(['in-use', 'left-over']);
  await browser({ files, query: async () => ({ held: [{ name: 'tomp4-downloads/in-use' }] }) }, () => openSaveTarget({ suggestedName: 'a.mp4', prefer: 'opfs' }));
  assert.ok(files.has('in-use') && !files.has('left-over'));
});

test('the described-download exports have types, and the README says how to delete a stored copy', () => {
  const types = readFileSync(new URL('../src/index.d.ts', import.meta.url), 'utf8');
  for (const name of ['createDownload', 'createDescribedDownload', 'describedDownloadSupport', 'planCues', 'openSaveTarget', 'saveKind', 'SaveError', 'StreamMp4Writer', 'DownloadError', 'UnsupportedMediaError']) {
    assert.equal(typeof api[name], 'function');
    assert.match(types, new RegExp(`export (class|function) ${name}\\b`));
  }
  assert.match(readFileSync(new URL('../README.md', import.meta.url), 'utf8'), /dispose\(\)/);
  assert.equal(existsSync(dir), true);
});
