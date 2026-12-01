/**
 * A host's own AAC encoder (`audioEncoder`) in described downloads: what it is given, that it is
 * preferred over WebCodecs and MP3, and that its priming keeps the sound in sync. The encoders here
 * are stand-ins: a tiny JS one that writes silent frames, and ffmpeg behind the same interface.
 *
 * Run: node tests/audio-encoder.test.js   (needs ffmpeg and ffprobe)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as M from './described/media.mjs';
import { createDescribedDownload, describedDownloadSupport } from '../src/described/index.js';
import { aacConfig } from '../src/stream/mp4-writer.js';

if (!M.hasFfmpeg()) { console.log('audio-encoder: ffmpeg not found, skipped'); process.exit(0); }

const dir = mkdtempSync(join(tmpdir(), 'tomp4-audio-encoder-'));
const p = (f) => join(dir, f);
let srv, cues;
before(async () => {
  M.makeHls(p('hls'), { seconds: 12 });
  M.makeMp4(p('a.mp4'), { seconds: 12 });
  M.makeClip(p('c1.mp3'), 1.2);
  srv = await M.serve(dir);
  cues = [{ start: 2.5, pause: true, audioUrl: `${srv.url}/c1.mp3` }, { start: 6.5, pause: false, audioUrl: `${srv.url}/c1.mp3` }];
});
after(async () => { await srv.close(); rmSync(dir, { recursive: true, force: true }); });

/** ffmpeg decodes the programme; the encoders of the library must not be asked for. */
const codecs = { ...M.ffmpegCodecs, async encoder() { throw new Error('the built-in encoder was used'); } };

/** A silent AAC-LC frame (1024 samples) per channel count: the tiny reference encoder's whole output. */
const SILENT = { 1: Uint8Array.of(0x00, 0xC8, 0x00, 0x80, 0x23, 0x80), 2: Uint8Array.of(0x21, 0x00, 0x49, 0x90, 0x02, 0x19, 0x00, 0x23, 0x80) };

/** FFmpeg-style priming: frame 0 is priming, N samples give ceil((N + 1024) / 1024) frames. */
function stub(log, { adts = false, esds = false } = {}) {
  return {
    create(o) {
      log.created = o;
      let n = 0, sent = 0;
      const frames = (want) => { const out = []; for (; sent < want; sent++) out.push(adts ? withAdts(SILENT[o.channels], o) : SILENT[o.channels]); return out; };
      const asc = aacConfig(o);
      return {
        asc: esds ? Uint8Array.of(0x03, 0x19, 0, 0, 0, 0x04, 0x11, 0x40, 0x15, ...new Array(11).fill(0), 0x05, 2, ...asc, 0x06, 1, 2) : asc,
        push(x) {
          assert.ok(x instanceof Float32Array);
          assert.equal(x.length % o.channels, 0);
          n += x.length / o.channels;
          log.samples = n;
          return frames(Math.floor((n + 1024) / 1024));
        },
        flush() { log.flushed = true; return frames(Math.ceil((n + 1024) / 1024)); },
        close() { log.closed = (log.closed || 0) + 1; },
      };
    },
  };
}
function withAdts(raw, { sampleRate, channels }) {
  const c = aacConfig({ sampleRate, channels }), n = raw.length + 7;
  const sr = ((c[0] & 7) << 1) | (c[1] >> 7);
  return Uint8Array.of(0xFF, 0xF1, (1 << 6) | (sr << 2) | (channels >> 2), ((channels & 3) << 6) | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 0x1F, 0xFC, ...raw);
}

/** ffmpeg's AAC encoder behind the interface, `pad` more samples of priming than FFmpeg's own. */
function ffmpegEncoder(pad = 0) {
  return {
    create({ channels, sampleRate, bitrate }) {
      const parts = [new Float32Array(pad * channels)];
      return {
        asc: aacConfig({ sampleRate, channels }),
        delay: 1024 + pad,
        push(x) { parts.push(x.slice()); return []; },
        flush() {
          const all = Buffer.concat(parts.map((x) => Buffer.from(x.buffer, x.byteOffset, x.byteLength)));
          const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'f32le', '-ar', String(sampleRate), '-ac', String(channels), '-i', '-', '-c:a', 'aac', '-b:a', String(bitrate), '-f', 'adts', '-'], { input: all, maxBuffer: 1 << 28 });
          if (r.status) throw new Error(r.stderr.toString());
          const out = [];
          for (let o = 0, a = r.stdout; o < a.length;) { const s = ((a[o + 3] & 3) << 11) | (a[o + 4] << 3) | (a[o + 5] >> 5); out.push(new Uint8Array(a.subarray(o, o + s))); o += s; }
          return out; // (ADTS: the library takes the headers off)
        },
      };
    },
  };
}

let n = 0;
async function make(o) {
  const file = p(`out${n++}.mp4`);
  const r = await createDescribedDownload({ source: `${srv.url}/hls/media.m3u8`, cues, target: new M.FileTarget(file), codecs, mode: 'extended', ...o });
  return { file, r };
}
const packets = (file, sel) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_packets', '-show_streams', '-of', 'json', file])).packets;

test('the host encoder is used, with what it asked for, and closed', async () => {
  for (const shape of [{}, { adts: true }, { esds: true }]) {
    const log = {};
    const { file, r } = await make({ audioEncoder: stub(log, shape), bitrate: 128000 });
    assert.equal(r.audioCodec, 'aac');
    assert.deepEqual(log.created, { channels: 2, sampleRate: 48000, bitrate: 128000 });
    assert.ok(log.flushed);
    assert.equal(log.closed, 1);
    assert.equal(M.decodeErrors(file), '', JSON.stringify(shape));
    const info = M.probe(file);
    const a = info.streams.find((s) => s.codec_type === 'audio');
    assert.equal(a.codec_name, 'aac');
    // priming is in the edit list: the track lasts as long as the picture
    const v = info.streams.find((s) => s.codec_type === 'video');
    assert.ok(Math.abs(Number(a.duration) - Number(v.duration)) < 0.03, `${a.duration} vs ${v.duration}`);
    const frames = packets(file, 'a:0').length, want = Math.ceil((r.seconds * 48000 + 1024) / 1024); // priming + the file
    assert.ok(Math.abs(frames - want) <= 1, `${frames} frames, not ${want}`);
  }
});

test('in sync, FFmpeg priming or its own', async () => {
  for (const pad of [0, 512]) {
    for (const [source, mode] of [['hls/media.m3u8', 'extended'], ['a.mp4', 'dual']]) {
      const { file, r } = await make({ source: `${srv.url}/${source}`, mode, audioEncoder: ffmpegEncoder(pad) });
      assert.equal(M.decodeErrors(file), '');
      const track = mode === 'dual' ? 1 : 0;
      const beeps = M.toneStarts(M.pcm(file, track), 1000, { threshold: 0.02 }), flashes = M.flashStarts(M.frames(file));
      assert.equal(beeps.length, 12);
      assert.equal(beeps.length, flashes.length);
      beeps.forEach((b, i) => assert.ok(Math.abs(b - flashes[i]) < 0.008, `${pad} ${source}: beep ${i} ${((b - flashes[i]) * 1000).toFixed(1)} ms`));
      const voices = M.toneStarts(M.pcm(file, track), 3000);
      const want = mode === 'extended' ? [2.5 + 0.25, 6.5 + r.holds[0].seconds] : [6.5];
      assert.equal(voices.length, want.length);
      voices.forEach((t, i) => assert.ok(Math.abs(t - want[i]) < 0.008, `${pad} voice ${t} not ${want[i]}`));
    }
  }
});

test('MP3 when asked for; a broken host encoder fails cleanly', async () => {
  const log = {};
  const { r } = await make({ audioEncoder: stub(log), audioCodec: 'mp3', codecs: M.ffmpegCodecs });
  assert.equal(r.audioCodec, 'mp3');
  assert.equal(log.created, undefined);
  for (const [bad, re] of [[{ create: () => ({}) }, /push\(\) and flush\(\)/], [{ create: () => ({ asc: Uint8Array.of(0, 0), push: () => [], flush: () => [] }) }, /AudioSpecificConfig/], [{ create: () => ({ push() { throw new Error('boom'); }, flush: () => [] }) }, /boom/]]) {
    const target = new M.FileTarget(p('bad.mp4'));
    await assert.rejects(createDescribedDownload({ source: `${srv.url}/hls/media.m3u8`, cues, target, codecs, audioEncoder: bad }), re);
    assert.equal(target.state, 'aborted');
  }
  const s = await describedDownloadSupport({ audioEncoder: stub({}), codecs: { canDecode: async () => true, encoder: codecs.encoder } });
  assert.equal(s.audio, 'aac');
});
