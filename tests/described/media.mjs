/** Synthetic media and an HTTP server with faults, for the described-download tests. Needs ffmpeg. */
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync, createReadStream, statSync, openSync, writeSync, closeSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const ff = (args, opts = {}) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 30, ...opts });
export const hasFfmpeg = () => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };

/** One second: a white flash and a 1 kHz beep in its first 80 ms. `t0` offsets the pattern. */
const FLASH = "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t+0.0001,1),0.08)'";
const BEEP = "aevalsrc='0.4*sin(2*PI*1000*t)*lt(mod(t,1),0.08)+0.001*sin(2*PI*200*t)'";

const vf = (o) => ['-f', 'lavfi', '-i', `color=c=0x202020:s=${o.size || '320x180'}:r=${o.fps || 30}:d=${o.seconds}`, '-f', 'lavfi', '-i', `${BEEP}:s=${o.rate || 48000}:c=${o.mono ? 'mono' : 'stereo'}:d=${o.seconds}`.replace("'0.4", o.mono ? "'0.4" : "'0.4").replace(/aevalsrc='([^']*)'/, (m, e) => (o.mono ? `aevalsrc='${e}'` : `aevalsrc='${e}|${e}'`))];
const enc = (o) => ['-vf', FLASH, '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-x264-params', 'b-adapt=0:scenecut=0', '-g', String((Number(o.fps) || 30) * 2), '-pix_fmt', 'yuv420p', '-c:a', o.audio || 'aac', '-b:a', '128k', '-shortest'];

export function makeMp4(file, o) {
  if (!existsSync(file)) ff([...vf(o), ...enc(o), '-movflags', '+faststart', file]);
  return file;
}

/** HLS in `dir`. parts > 1: separately encoded parts joined with #EXT-X-DISCONTINUITY (or untagged). */
export function makeHls(dir, o) {
  const list = join(dir, 'media.m3u8');
  if (existsSync(list)) return list;
  mkdirSync(dir, { recursive: true });
  const parts = o.parts || 1;
  let out = '';
  for (let p = 0; p < parts; p++) {
    const sub = join(dir, `p${p}.m3u8`);
    ff([...vf(o), ...enc(o), '-output_ts_offset', String(o.tsOffset?.[p] ?? 10 + p * 1000), '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0', '-hls_playlist_type', 'vod', '-hls_segment_filename', join(dir, `p${p}_%04d.ts`), sub]);
    const text = readFileSync(sub, 'utf8');
    if (p && !o.untagged) out += '#EXT-X-DISCONTINUITY\n';
    out += p === 0 ? text.replace('#EXT-X-ENDLIST\n', '') : text.split('\n').filter((l) => l && !/^#EXT(M3U|-X-(VERSION|TARGET|MEDIA|PLAYLIST|ENDLIST|INDEP))/.test(l)).join('\n') + '\n';
  }
  writeFileSync(list, `${out}#EXT-X-ENDLIST\n`);
  writeFileSync(join(dir, 'master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180\nmedia.m3u8\n');
  return list;
}

/** HLS in `dir` with the audio as a rendition of its own, as inv-stream makes it. Same options as makeHls; master.m3u8. */
export function makeSplitHls(dir, o) {
  mkdirSync(dir, { recursive: true });
  const out = ['', ''];
  const parts = o.parts || 1;
  for (let p = 0; p < parts; p++) {
    ff([...vf(o), ...enc(o), '-map', '0:v', '-map', '1:a', '-output_ts_offset', String(o.tsOffset?.[p] ?? 10 + p * 1000), '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0', '-hls_playlist_type', 'vod',
      '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud', '-hls_segment_filename', join(dir, `p${p}_%v_%04d.ts`), join(dir, `p${p}_%v.m3u8`)]);
    out.forEach((_, k) => {
      const lines = readFileSync(join(dir, `p${p}_${k}.m3u8`), 'utf8').split('\n').filter((l) => /^#EXTINF|\.ts$/.test(l)).join('\n');
      out[k] += `${p && !o.untagged ? '#EXT-X-DISCONTINUITY\n' : ''}${lines}\n`;
    });
  }
  out.forEach((text, k) => writeFileSync(join(dir, `${k ? 'audio' : 'video'}.m3u8`), `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n${text}#EXT-X-ENDLIST\n`));
  writeFileSync(join(dir, 'master.m3u8'), '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",DEFAULT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180,AUDIO="aud"\nvideo.m3u8\n');
  return join(dir, 'master.m3u8');
}

/** A VOD playlist that plays `dir`'s media `loops` times over, with a discontinuity at each join. */
export function loopHls(dir, loops) {
  const lines = readFileSync(join(dir, 'media.m3u8'), 'utf8').split('\n').filter((l) => /^#EXTINF|\.ts$/.test(l)).join('\n');
  const head = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-PLAYLIST-TYPE:VOD\n';
  writeFileSync(join(dir, 'loop.m3u8'), `${head}${Array(loops).fill(lines).join('\n#EXT-X-DISCONTINUITY\n')}\n#EXT-X-ENDLIST\n`);
  return join(dir, 'loop.m3u8');
}

/** A voice clip: a 3 kHz tone, MP3 48 kHz mono 80 kb/s (a LAME file by default). */
export function makeClip(file, seconds, args = []) {
  if (!existsSync(file)) ff(['-f', 'lavfi', '-i', `sine=frequency=3000:sample_rate=48000:duration=${seconds}`, '-af', 'volume=6dB', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '80k', ...args, file]);
  return file;
}

/** Static server with byte ranges. `fault(path, n)` may answer 'drop' | 'stall' | 'short' | 'reset' | a status, for the nth request of a path. */
export async function serve(root, fault = () => null, extra = {}) {
  const counts = new Map();
  const stats = { open: 0, maxOpen: 0, requests: 0 };
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    stats.requests++;
    stats.open++;
    stats.maxOpen = Math.max(stats.maxOpen, stats.open);
    res.on('close', () => stats.open--);
    const n = (counts.get(path) || 0) + 1;
    counts.set(path, n);
    const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-range', 'access-control-allow-headers': 'range', 'accept-ranges': 'bytes' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (extra[path]) return extra[path](req, res);
    const f = fault(path, n, req);
    if (typeof f === 'number') { res.writeHead(f, cors); return res.end('no'); }
    if (f === 'reset') return req.socket.destroy();
    if (f === 'stall') { res.writeHead(200, { ...cors, 'content-length': 1000000 }); return res.write('x'); }
    const file = join(root, path);
    if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404, cors); return res.end(); }
    const size = statSync(file).size;
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.m3u8': 'application/vnd.apple.mpegurl', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.json': 'application/json' }[/\.\w+$/.exec(file)?.[0]] || 'application/octet-stream';
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const from = m ? Number(m[1]) : 0, to = m ? Math.min(size - 1, m[2] ? Number(m[2]) : size - 1) : size - 1;
    if (m && from >= size) { res.writeHead(416, cors); return res.end(); }
    res.writeHead(m ? 206 : 200, { ...cors, 'content-type': type, 'content-length': to - from + 1, 'cache-control': 'no-store', ...(m ? { 'content-range': `bytes ${from}-${to}/${size}` } : {}) });
    if (f === 'short') { res.write(readFileSync(file).subarray(from, from + Math.floor((to - from) / 2))); return setTimeout(() => req.socket.destroy(), 20); }
    createReadStream(file, { start: from, end: to }).pipe(res);
  });
  server.keepAliveTimeout = 0; // the client closes idle connections (no race with a request going out on one)
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, stats, counts, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

// ------------------------------------------------------------------ measuring

const f32 = (b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));

/** Decoded mono PCM of one audio stream, placed on the file's timeline (edit lists applied). */
export function pcm(file, stream = 0, rate = 48000) {
  return f32(ff(['-i', file, '-map', `0:a:${stream}`, '-af', `aresample=${rate}:async=1:first_pts=0:min_hard_comp=0.001`, '-ac', '1', '-f', 'f32le', '-']));
}

/** Times at which a tone of `hz` starts (Goertzel over 5 ms windows, refined to 1 ms). */
export function toneStarts(x, hz, { threshold = 0.05, gap = 0.2, rate = 48000 } = {}) {
  const w = rate / 200, hop = rate / 1000, k = 2 * Math.cos(2 * Math.PI * hz / rate);
  const out = [];
  let lastOn = -Infinity;
  for (let i = 0; i + w <= x.length; i += hop) {
    let s1 = 0, s2 = 0;
    for (let j = 0; j < w; j++) { const s = x[i + j] + k * s1 - s2; s2 = s1; s1 = s; }
    const a = 2 * Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - k * s1 * s2)) / w;
    if (a > threshold) {
      const t = (i + w / 2) / rate;
      if (t - lastOn > gap) out.push(t);
      lastOn = t;
    }
  }
  return out;
}

/** {t, y} of every decoded frame: its presentation time on the file's timeline and mean luma. */
export function frames(file, from = 0) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-copyts', ...(from ? ['-ss', String(from)] : []), '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-vf', 'scale=8:8,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 30 });
  const ts = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', ...(from ? ['-read_intervals', `${from}%`] : []), '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', file], { maxBuffer: 1 << 28 }).toString().trim().split('\n').map((l) => parseFloat(l)).filter((t) => t >= from);
  const n = raw.length / 64;
  if (n !== ts.length) throw new Error(`frames: ${n} decoded, ${ts.length} timestamps`);
  return ts.map((t, i) => { let y = 0; for (let j = 0; j < 64; j++) y += raw[i * 64 + j]; return { t, y: y / 64 }; });
}

/** Times at which the picture turns white. */
export function flashStarts(fr) {
  const out = [];
  for (let i = 0; i < fr.length; i++) if (fr[i].y > 128 && (i === 0 || fr[i - 1].y <= 128)) out.push(fr[i].t);
  return out;
}

export function probe(file) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]).toString());
}

/** A full decode must print nothing at warning level (strict about DTS order and corruption). */
export function decodeErrors(file, from = 0) {
  const r = spawnSync('ffmpeg', ['-v', 'warning', '-ss', String(from), '-i', file, '-map', '0', '-f', 'null', '-'], { maxBuffer: 1 << 28 });
  return (r.status === 0 ? '' : `exit ${r.status} `) + r.stderr.toString().trim();
}

// ------------------------------------------------------------------ ffmpeg as the codec, for Node

const run = (args, input) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', ...args], { input, maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(r.stderr.toString());
  return r.stdout;
};
const planar = (f, ch) => Array.from({ length: ch }, (_, c) => { const o = new Float32Array(f.length / ch); for (let i = 0; i < o.length; i++) o[i] = f[i * ch + c]; return o; });

function adts(data, config) {
  const o = new Uint8Array(7 + data.length), n = o.length;
  const type = config[0] >> 3, sr = ((config[0] & 7) << 1) | (config[1] >> 7), ch = (config[1] >> 3) & 15;
  o.set([0xFF, 0xF1, ((Math.min(type, 4) - 1) << 6) | (sr << 2) | (ch >> 2), ((ch & 3) << 6) | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 0x1F, 0xFC]);
  o.set(data, 7);
  return o;
}

/** The codec interface createDescribedDownload takes, run by ffmpeg (native AAC: 1024 samples of priming). */
export const ffmpegCodecs = {
  async canDecode() { return true; },
  async decoder(o) {
    const parts = [];
    let out = [];
    return {
      outRate: null, outChannels: null, bad: 0,
      async push(fr) { for (const f of fr) parts.push(o.codec === 'aac' ? adts(f.data, o.config) : f.data); },
      take() { const b = out; out = []; return b; },
      async finish() {
        const b = run(['-flags2', '+skip_manual', '-f', o.codec === 'aac' ? 'aac' : 'mp3', '-i', '-', '-f', 'f32le', '-ac', String(o.channels), '-ar', String(o.sampleRate), '-'], Buffer.concat(parts));
        this.outRate = o.sampleRate; this.outChannels = o.channels;
        const f = f32(b);
        out = [planar(f, o.channels)];
        this.got = f.length / o.channels;
      },
      close() {},
    };
  },
  async encoder({ sampleRate, channels, bitrate, want }) {
    const blocks = [];
    let frames = [];
    if (want === 'mp3') { const { JsMp3Encoder } = await import('../../src/described/codecs.js'); return new JsMp3Encoder({ sampleRate, channels, bitrate }); }
    return {
      kind: 'aac', delay: 1024, samplesPerFrame: 1024, bitrate, config: null,
      async push(b) { blocks.push(b.map((c) => c.slice())); },
      take() { const f = frames; frames = []; return f; },
      async finish() {
        const n = blocks.reduce((s, b) => s + b[0].length, 0) + 4096;
        const x = new Float32Array(n * channels);
        let o = 0;
        for (const b of blocks) { for (let i = 0; i < b[0].length; i++) for (let c = 0; c < channels; c++) x[(o + i) * channels + c] = b[c][i]; o += b[0].length; }
        const a = run(['-f', 'f32le', '-ar', String(sampleRate), '-ac', String(channels), '-i', '-', '-c:a', 'aac', '-b:a', String(bitrate), '-f', 'adts', '-'], Buffer.from(x.buffer));
        for (let p = 0; p < a.length;) { const s = ((a[p + 3] & 3) << 11) | (a[p + 4] << 3) | (a[p + 5] >> 5); frames.push(new Uint8Array(a.subarray(p + (a[p + 1] & 1 ? 7 : 9), p + s))); p += s; }
      },
      close() {},
    };
  },
  async decodeClip(bytes, rate) { return f32(run(['-i', '-', '-f', 'f32le', '-ac', '1', '-ar', String(rate), '-'], Buffer.from(bytes))); },
};

/** A StreamTarget over a file, with the same abort rule as the browser targets. */
export class FileTarget {
  constructor(file) { this.file = file; this.fd = openSync(file, 'w'); this.position = 0; this.state = 'open'; this.writes = 0; }
  async write(b) { writeSync(this.fd, b, 0, b.length, this.position); this.position += b.length; this.writes++; }
  async writeAt(p, b) { writeSync(this.fd, b, 0, b.length, p); }
  async close() { closeSync(this.fd); this.state = 'closed'; }
  async abort() { if (this.state === 'open') { closeSync(this.fd); unlinkSync(this.file); this.state = 'aborted'; } }
}
