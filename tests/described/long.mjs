/**
 * Memory and throughput of the whole pipeline except the audio codecs: a long HLS VOD at a
 * realistic bitrate is fetched over HTTP, demuxed, mixed, muxed and written to a counting
 * sink. Prints peak RSS and checks the file's structure past 4 GiB.
 *
 *   node tests/described/long.mjs [hours=4] [Mbps=5]
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as M from './media.mjs';
import { createDescribedDownload } from '../../src/described/index.js';

const [, , hours = '4', mbps = '5'] = process.argv;
const dir = mkdtempSync(join(tmpdir(), 'tomp4-long-'));
const hls = join(dir, 'hls');
// 24 s of video, noisy so it fills the bitrate
import { mkdirSync } from 'node:fs';
mkdirSync(hls);
M.ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=24,noise=alls=40:allf=t', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000:d=24', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-b:v', `${mbps}M`, '-minrate', `${mbps}M`, '-maxrate', `${mbps}M`, '-bufsize', `${mbps}M`, '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-threads', '4', '-f', 'hls', '-hls_time', '6', '-hls_list_size', '0', '-hls_playlist_type', 'vod', '-hls_segment_filename', join(hls, '%04d.ts'), join(hls, 'media.m3u8')]);
const loops = Math.round(Number(hours) * 3600 / 24);
M.loopHls(hls, loops);
M.makeClip(join(dir, 'c.mp3'), 6);
// the server in its own process, so its memory is not counted
if (process.env.LONG_SERVER) throw new Error('unexpected');
const { spawn } = await import('node:child_process');
const child = spawn(process.execPath, ['--input-type=module', '-e', `import * as M from ${JSON.stringify(new URL('./media.mjs', import.meta.url).href)}; const s = await M.serve(${JSON.stringify(dir)}); console.log(s.url);`]);
const url = await new Promise((r) => child.stdout.once('data', (d) => r(String(d).trim())));

const codecs = {
  async canDecode() { return true; },
  async decoder(o) {
    let n = 0;
    return { outRate: o.sampleRate, outChannels: 2, bad: 0, async push(f) { n += f.length; }, take() { const b = n ? [[new Float32Array(n * 1024), new Float32Array(n * 1024)]] : []; n = 0; return b; }, async finish() {}, close() {} };
  },
  async encoder({ sampleRate, channels, bitrate }) {
    let have = 0, out = [];
    const frame = new Uint8Array(427);
    const add = (n) => { have += n; while (have >= 1024) { out.push(frame); have -= 1024; } };
    return { kind: 'aac', delay: 1024, samplesPerFrame: 1024, bitrate, config: null, async push(b) { add(b[0].length); }, take() { const f = out; out = []; return f; }, async finish() { add(8192); }, close() {}, sampleRate, channels };
  },
  async decodeClip(bytes, rate) { return new Float32Array(6 * rate); },
};
const sink = { position: 0, tail: null, writes: 0, async write(b) { this.tail = b.slice(); this.position += b.length; this.writes++; }, async writeAt(p, b) { this.patch = [p, b.slice()]; }, async close() {}, async abort() {} };
const cues = Array.from({ length: Math.floor(Number(hours) * 60) }, (_, i) => ({ id: i, start: i * 60 + 7, pause: i % 4 !== 0, audioUrl: `${url}/c.mp3` }));
let peak = 0, at = [];
const watch = setInterval(() => { const m = process.memoryUsage(); peak = Math.max(peak, m.rss); at.push(Math.round(m.rss / 1048576)); }, 250);
const t0 = performance.now();
const r = await createDescribedDownload({ source: `${url}/hls/loop.m3u8`, cues, target: sink, codecs, mode: 'extended' });
const s = (performance.now() - t0) / 1000;
clearInterval(watch);
const quarter = (k) => Math.max(...at.slice(Math.floor(at.length * k / 4), Math.floor(at.length * (k + 1) / 4)));
console.log(`${(r.seconds / 3600).toFixed(2)} h file, ${(r.bytes / 2 ** 30).toFixed(2)} GiB, ${r.held} holds (${r.heldSeconds.toFixed(0)} s), ${s.toFixed(0)} s = ${(Number(hours) * 3600 / s).toFixed(0)}x realtime, ${(r.bytesIn / 1e6 / s).toFixed(0)} MB/s`);
console.log(`peak RSS ${Math.round(peak / 1048576)} MB; per quarter ${[0, 1, 2, 3].map(quarter).join(', ')} MB; ${sink.writes} writes`, r.warnings);
assert.equal(sink.patch[0], 40);
const mdat = Number(new DataView(sink.patch[1].buffer).getBigUint64(0));
assert.ok(mdat < r.bytes && r.bytes - mdat < 64 * 2 ** 20);
child.kill();
rmSync(dir, { recursive: true, force: true });
