/**
 * Described downloads in real browsers, with their own WebCodecs, storage and network.
 * The finished file comes back here and is checked with ffmpeg: sync at every second,
 * voices at their times, a clean full decode, and that the browser itself plays it.
 *
 *   node tests/described/browser.mjs chrome|msedge|chromium|firefox|webkit [seconds]
 *     needs playwright (npm i --no-save playwright) and ffmpeg
 *   node tests/described/browser.mjs chrome 14400   over 600 s: one long extended file only, from looped media
 *   node tests/described/browser.mjs safari [seconds]
 *     macOS: drives Safari through safaridriver (sudo safaridriver --enable)
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, createWriteStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import * as M from './media.mjs';

const [, , which = 'chromium', secondsArg = '60'] = process.argv;
const seconds = Number(secondsArg);
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'tomp4-browser-'));

async function driver() {
  if (which === 'safari') {
    const port = 9515;
    const proc = spawn('safaridriver', ['-p', String(port)], { stdio: 'inherit' });
    const call = async (method, path, body) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', connection: 'close' /* it drops one left idle while a file is checked */ } });
      const j = await r.json();
      if (j.value?.error) throw new Error(`${j.value.error}: ${j.value.message}`);
      return j.value;
    };
    for (let i = 0; i < 50; i++) { try { await call('GET', '/status'); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
    const s = await call('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'safari' } } });
    const b = `/session/${s.sessionId}`;
    await call('POST', `${b}/timeouts`, { script: 900000, pageLoad: 60000 });
    return {
      name: `Safari ${s.capabilities.browserVersion} (${s.capabilities.platformName})`,
      goto: (url) => call('POST', `${b}/url`, { url }),
      async call(fn, arg) {
        const v = await call('POST', `${b}/execute/async`, { script: 'const [f, a, done] = arguments; (async () => { while (!window.ready) await new Promise(r => setTimeout(r, 50)); return window[f](a); })().then((v) => done({ v }), (e) => done({ e: String(e && e.stack || e) }));', args: [fn, arg] });
        if (v.e) throw new Error(v.e);
        return v.v;
      },
      async close() { try { await call('DELETE', b); } catch { /* gone */ } proc.kill(); },
    };
  }
  let pw;
  try { pw = await import('playwright'); } catch { pw = createRequire(join(process.env.PLAYWRIGHT_FROM || root, 'x.js'))('playwright'); }
  const type = which === 'firefox' ? pw.firefox : which === 'webkit' ? pw.webkit : pw.chromium;
  const browser = await type.launch({ ...(type === pw.chromium ? { channel: which } : {}), args: type === pw.chromium ? ['--enable-precise-memory-info'] : [] });
  const page = await browser.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.log('console:', m.text()); });
  return {
    name: `${which} ${browser.version()} (${process.platform})`,
    async goto(url) { await page.goto(url); await page.waitForFunction('window.ready'); },
    call: (fn, arg) => page.evaluate(([f, a]) => window[f](a), [fn, arg]),
    close: () => browser.close(),
  };
}

const post = (req, res) => {
  const f = join(dir, new URL(req.url, 'http://x').searchParams.get('f'));
  req.pipe(createWriteStream(f)).on('finish', () => { res.writeHead(200, { 'access-control-allow-origin': '*' }); res.end(); });
};
const long = seconds > 600;
M.makeHls(join(dir, 'hls'), { seconds: long ? 60 : seconds });
if (long) M.loopHls(join(dir, 'hls'), Math.round(seconds / 60));
M.makeMp4(join(dir, 'a.mp4'), { seconds: long ? 10 : seconds });
M.makeHls(join(dir, 'mono'), { seconds: 20, rate: 44100, mono: true });
M.makeHls(join(dir, 'disc'), { seconds: 10, parts: 3 });
M.makeSplitHls(join(dir, 'split'), { seconds: 10, parts: 3 });
M.makeClip(join(dir, 'c1.mp3'), 1.2);
M.makeClip(join(dir, 'c2.mp3'), 2);
// a compressed playlist (a page of another origin sees its Content-Length, not its encoding), one that gzip
// makes longer, and a server that sends half of a range
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
const gz = (text) => (req, res) => { const b = gzipSync(text()); res.writeHead(200, { ...CORS, 'content-encoding': 'gzip', 'content-length': b.length, 'content-type': 'application/vnd.apple.mpegurl' }); res.end(b); };
const half = (req, res) => { const [, a, b] = /(\d+)-(\d+)/.exec(req.headers.range).map(Number), n = (b - a + 1) >> 1; res.writeHead(206, { ...CORS, 'content-length': n, 'content-range': `bytes ${a}-${a + n - 1}/99999999` }); res.end(Buffer.alloc(n)); };
const media = await M.serve(dir, () => null, { // another origin, as a CDN is
  '/hls/gz.m3u8': gz(() => `${readFileSync(join(dir, 'hls', 'media.m3u8'))}${'# padding\n'.repeat(500)}`), '/tiny': gz(() => '#EXTM3U'), '/half': half,
});
const site = await M.serve(root, () => null, { '/post': post });
const c1 = `${media.url}/c1.mp3`, c2 = `${media.url}/c2.mp3`;
const cues = [];
for (let t = 2.3, i = 0; t < seconds - 2; t += long ? 37.7 : 9.1, i++) cues.push({ id: `c${i}`, start: long ? Math.floor(t) + 0.5 : Number(t.toFixed(2)) /* a cut inside a beep would count twice */, pause: i % 3 !== 2, audioUrl: i % 2 ? c1 : c2 });

// playwright's WebKit runs in private contexts, which have no OPFS: whatever the library picks there
const storage = which === 'webkit' ? undefined : 'opfs';
const b = await driver();
console.log(`# ${b.name}`);
let failed = 0;
const check = async (name, fn) => {
  try { const info = await fn(); console.log(`ok   ${name}${info ? `: ${info}` : ''}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.stack || e}${e.cause ? ` (${e.cause})` : ''}`); }
};

async function one({ label, source, mode, dur, list = cues, prefer = storage, tol = 12, slack = 1, extra = {} }) {
  const f = `${label}.mp4`;
  const res = await b.call('run', { o: { source: `${media.url}/${source}`, cues: list, mode, ...extra }, prefer, name: f, post: `${site.url}/post?f=${f}` });
  const file = join(dir, f);
  assert.ok(existsSync(file));
  assert.equal(res.size, res.r.bytes, 'file size');
  assert.equal(M.decodeErrors(file), '');
  const stream = mode === 'dual' ? 1 : 0;
  const info = M.probe(file);
  const rate = long ? 8000 : 48000; // 4 h at 48 kHz does not fit a buffer
  const x = M.pcm(file, stream, rate);
  const v = M.toneStarts(x, 3000, { rate });
  const wantVoices = list.filter((c) => mode === 'extended' || !c.pause).length;
  assert.equal(v.length, wantVoices, 'voices');
  let msg = '';
  if (mode !== 'audio') {
    const beeps = M.toneStarts(x, 1000, { threshold: 0.02, rate }), flashes = M.flashStarts(M.frames(file));
    assert.equal(beeps.length, flashes.length);
    assert.ok(Math.abs(flashes.length - dur) <= slack, `${flashes.length} flashes`);
    const ms = beeps.map((t, i) => (t - flashes[i]) * 1000);
    const worst = Math.max(...ms.map(Math.abs));
    // a beep at 0:00 has no silence before it, so its start measures up to a frame early in some decoders
    assert.ok(worst <= tol || (Math.abs(ms[0]) <= 21 && ms.slice(1).every((y) => Math.abs(y) <= tol)), `beep - flash: ${ms.slice(0, 400).map((y) => y.toFixed(1)).join(' ')}`);
    msg = `sync ${Math.min(...ms).toFixed(1)}..${Math.max(...ms).toFixed(1)} ms (first ${ms[0].toFixed(1)}, middle ${ms[ms.length >> 1].toFixed(1)}, last ${ms.at(-1).toFixed(1)}), `;
    if (long) { // beeps on a join (every 60 s) lose their start to the overlap; the rest must be tight
      const inside = ms.filter((_, i) => i % 60 !== 0);
      const top = Math.max(...inside.map(Math.abs));
      assert.ok(top <= 18, `away from joins: ${top}`);
      msg += `away from joins ${Math.min(...inside).toFixed(1)}..${Math.max(...inside).toFixed(1)} ms, `;
    }
    if (mode === 'extended') {
      const shift = (t) => res.r.holds.reduce((s, h) => (h.at <= t + 1e-6 ? s + h.seconds : s), t);
      const before = (t) => res.r.holds.reduce((s, h) => (h.at < t - 1e-6 ? s + h.seconds : s), t);
      const want = list.map((c) => (c.pause ? before(c.start) + 0.25 : shift(c.start)));
      const off = v.map((t, i) => (t - want[i]) * 1000);
      assert.ok(off.every((y) => Math.abs(y) < 35), `voices off by ${off.map((y) => y.toFixed(0)).join(' ')} ms`);
      msg += `voices ${Math.min(...off).toFixed(0)}..${Math.max(...off).toFixed(0)} ms, `;
    }
  }
  return `${msg}${info.streams.map((s) => s.codec_name).join('+')}, ${res.kind}, ${(dur * 1000 / res.ms).toFixed(1)}x realtime, ${(res.size / 1e6).toFixed(1)} MB${res.peakHeapMB ? `, heap ${res.peakHeapMB} MB` : ''}${res.r.warnings.length ? `, ${res.r.warnings}` : ''}`;
}

try {
  await b.goto(`${site.url}/tests/described/browser.html`);
  console.log(`AAC encoder: ${(await b.call('aac')).join(', ')}`);
  if (long) await check(`plain download, ${seconds} s`, () => one({ label: 'pl', source: 'hls/loop.m3u8', mode: 'plain', dur: seconds, list: [], tol: 40, slack: seconds / 600 }));
  if (long) await check(`HLS extended, ${seconds} s`, () => one({ label: 'he', source: 'hls/loop.m3u8', mode: 'extended', dur: seconds, tol: 40, slack: seconds / 600 }));
  else {
  await check('HLS extended', () => one({ label: 'he', source: 'hls/media.m3u8', mode: 'extended', dur: seconds }));
  await check('HLS dual', () => one({ label: 'hd', source: 'hls/media.m3u8', mode: 'dual', dur: seconds }));
  await check('MP4 extended', () => one({ label: 'me', source: 'a.mp4', mode: 'extended', dur: seconds }));
  await check('MP4 described', () => one({ label: 'md', source: 'a.mp4', mode: 'described', dur: seconds }));
  await check('HLS extended, MP3 audio', () => one({ label: 'h3', source: 'hls/media.m3u8', mode: 'extended', dur: seconds, extra: { audioCodec: 'mp3' } }));
  await check('HLS extended, built in memory', () => one({ label: 'hm', source: 'hls/media.m3u8', mode: 'extended', dur: seconds, prefer: 'memory' }));
  await check('44.1 kHz mono', () => one({ label: 'mono', source: 'mono/media.m3u8', mode: 'extended', dur: 20, list: cues.filter((c) => c.start < 18), tol: 20 }));
  await check('discontinuities', () => one({ label: 'disc', source: 'disc/media.m3u8', mode: 'extended', dur: 30, list: cues.filter((c) => c.start < 28), tol: 30 }));
  await check('plain download, audio in a rendition of its own', () => one({ label: 'pl', source: 'split/master.m3u8', mode: 'plain', dur: 30, list: [], tol: 35 }));
  await check('audio only', () => one({ label: 'au', source: 'hls/media.m3u8', mode: 'audio', dur: seconds }));
  if (['chrome', 'msedge', 'chromium'].includes(which)) {
    await check('HLS extended, to a picked file', () => one({ label: 'hp', source: 'hls/media.m3u8', mode: 'extended', dur: seconds, prefer: 'file' }));
    await check('a picked file: cancel and failure leave no file, or the old one', async () => {
      writeFileSync(join(dir, 'hls', 'broken.m3u8'), readFileSync(join(dir, 'hls', 'media.m3u8'), 'utf8').replace('p0_0003.ts', 'gone.ts'));
      const r = await b.call('picked', { o: { source: `${media.url}/hls/media.m3u8`, cues, mode: 'extended' }, failing: `${media.url}/hls/broken.m3u8` });
      assert.deepEqual(r, { 'new cancel': ['file', 'AbortError', null], 'new fail': ['file', 'DownloadError', null], 'replaced cancel': ['file', 'AbortError', 'old contents'], 'replaced fail': ['file', 'DownloadError', 'old contents'] });
    });
  }
  await check('compressed and short responses from another origin', async () => {
    const info = await one({ label: 'gz', source: 'hls/gz.m3u8', mode: 'audio', dur: seconds });
    assert.equal(await b.call('get', { url: `${media.url}/tiny` }), 7);
    assert.equal(await b.call('get', { url: `${media.url}/half`, range: [0, 9999], exact: true }), 'truncated');
    return info;
  });
  if (['chrome', 'msedge', 'chromium'].includes(which)) {
    await check('a frame of another origin saves through browser storage', async () => {
      const other = await M.serve(root);
      try { assert.deepEqual(await b.call('framed', `${other.url}/tests/described/frame.html`), ['opfs', 'opfs', 1000]); } finally { await other.close(); }
    });
  }
  await check('cancel leaves nothing', async () => {
    const r = await b.call('cancelled', { o: { source: `${media.url}/hls/media.m3u8`, cues, mode: 'extended' }, prefer: storage });
    assert.deepEqual([r.error, r.state, r.left], ['AbortError', storage ? 'removed' : 'aborted', []]);
  });
  await check('the browser plays what it made, held frames included', async () => {
    const out = await M.serve(dir);
    try {
      const fl = M.flashStarts(M.frames(join(dir, 'he.mp4')));
      // in the dark just before a flash, in the flash, and mid-hold (the held picture: 2.3 s, dark)
      const times = [fl[10] - 0.15, fl[10] + 0.04, 2.3 + 1, fl.at(-2) + 0.04];
      const r = await b.call('play', { url: `${out.url}/he.mp4`, times });
      assert.deepEqual(r.luma.map((y) => y > 128), [false, true, false, true], JSON.stringify(r));
      assert.ok(Math.abs(r.duration - Number(M.probe(join(dir, 'he.mp4')).format.duration)) < 0.1);
    } finally { await out.close(); }
  });
  }
} finally {
  await b.close();
  await media.close();
  await site.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
