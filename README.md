<div align="center">
  <div><b>toMp4</b></div>
  <div>turn streams into files</div>
  <div><code>npm install @invintusmedia/tomp4</code></div>
</div>

&nbsp;

you've got an HLS stream, or some `.ts` segments, or fMP4 chunks.

you want an `.mp4` file.

```js
import toMp4 from '@invintusmedia/tomp4'

const mp4 = await toMp4('https://example.com/stream.m3u8')
mp4.download('my-video.mp4')
```

that's it. no ffmpeg. no wasm. no dependencies.

&nbsp;

### from different sources

```js
// HLS playlist (auto-picks highest quality)
const mp4 = await toMp4('https://example.com/master.m3u8')

// single .ts segment
const mp4 = await toMp4('https://example.com/segment.ts')

// raw bytes you already have
const mp4 = await toMp4(uint8Array)

// pick your quality
const hls = await toMp4.parseHls('https://example.com/master.m3u8')
console.log(hls.qualities) // ['1080p', '720p', '480p']
const mp4 = await toMp4(hls.select('720p'))
```

### clip to time range

```js
// one-step: download HLS + clip (only fetches needed segments)
const mp4 = await toMp4('https://example.com/stream.m3u8', {
  startTime: 0,
  endTime: 30
})

// clip existing data (frame-accurate using edit lists)
const mp4 = await toMp4(data, {
  startTime: 5,
  endTime: 15
})
```

clips start on the frame that contains `startTime`, with audio cut at the same instant. the source's edit lists (B-frame delay, AAC priming) are honored.

### stitch multiple fMP4 segments

```js
// live stream saved as 4-second fMP4 chunks (each with init+data)
const segments = [segment1, segment2, segment3] // Uint8Array[]
const mp4 = toMp4.stitchFmp4(segments)
mp4.download('combined-stream.mp4')

// or with separate init segment
const mp4 = toMp4.stitchFmp4(dataSegments, { init: initSegment })
```

### stitch multiple MPEG-TS segments

```js
// combine .ts segments into a single MP4
const segments = [segment1, segment2, segment3] // Uint8Array[]
const mp4 = toMp4.stitchTs(segments)
mp4.download('combined.mp4')

// or concatenate into a single continuous TS stream
const tsData = toMp4.concatTs(segments)
```

### analyze without converting

```js
const info = toMp4.analyze(tsData)

info.duration      // 99.5 (seconds)
info.keyframes     // [{index: 0, time: 0}, {index: 150, time: 5.0}, ...]
info.videoCodec    // "H.264/AVC"
info.audioCodec    // "AAC"
```

### progress callback

```js
const mp4 = await toMp4(url, {
  onProgress: (msg, info) => {
    if (info?.percent !== undefined) {
      console.log(`${info.percent}% - ${msg}`)
    }
  }
})
// 10% - Downloading: 10%
// 50% - Downloaded 5.2 MB
// 60% - Frames: 300 video, 450 audio
// 100% - Complete
```

### use the result

```js
mp4.download('video.mp4')   // trigger download
video.src = mp4.toURL()     // play in video element
mp4.data                    // Uint8Array
mp4.toBlob()                // Blob
mp4.toArrayBuffer()         // ArrayBuffer
mp4.revokeURL()             // free memory
```

### thumbnails from your own source

`toMp4.thumbnail()` and `toMp4.thumbnails()` (browser-only) grab frames from HLS and MP4. for an input they can't decode, register a handler that hands over the picture for a given time. scaling, encoding and the result stay the same.

```js
const unregister = toMp4.registerSource({
  name: 'test-card',
  test: (input) => input?.kind === 'test-card',   // does this handler take the input?
  async frame(input, { time }) {                  // the picture at or nearest `time` (seconds)
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 360
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = `hsl(${time * 36} 80% 50%)`
    ctx.fillRect(0, 0, 640, 360)
    return { image: canvas, time }                // + optional close(), called once drawn
  },
})

const img = await toMp4.thumbnail({ kind: 'test-card' }, { time: 5, maxWidth: 160 })
const imgs = await toMp4.thumbnails({ kind: 'test-card' }, { times: [0, 5, 10] })

unregister()
```

- `image` is anything `drawImage` accepts (ImageBitmap, canvas, VideoFrame) or an `ImageData`
- handlers are asked in registration order, before the built-in detection. the first whose `test()` is true wins
- in `thumbnails()`, a time whose `frame()` fails is left out of the Map. the call rejects only when every time failed

&nbsp;

### download a recording, whatever its length

`toMp4(url)` builds the file in memory, several times its size. For a whole recording use `createDownload`: it copies the media into an MP4 on disk as it arrives, so a five-hour event takes no more memory than a five-minute one.

```js
import { createDownload, openSaveTarget } from '@invintusmedia/tomp4'

button.onclick = async () => {
  const target = await openSaveTarget({ suggestedName: 'video.mp4' }) // first: the dialog needs the click
  await createDownload({
    source: 'https://example.com/master.m3u8',
    target,
    signal,                                                         // optional AbortSignal
    onProgress: ({ seconds, total }) => bar.value = seconds / total,
  })
  await target.save('video.mp4')
  // browser storage only: the stored copy stays until dispose(). give the browser time to copy it out first
  setTimeout(() => target.dispose?.(), 10 * 60 * 1000)
}
```

- H.264 with AAC or MP3 in MPEG-TS segments, the audio in them or in a rendition of its own (`#EXT-X-MEDIA`). Nothing is re-encoded.
- Failed and stalled requests are retried. What cannot be fetched is an error, never a file with a hole. If the recording itself has no sound, or sound that starts late or ends early, `warnings` in the result says so.
- `quality` picks the variant (default `'highest'`). `maxBytes` is how much media may wait in memory (default 16 MB).
- Not supported: live, encrypted or fMP4 HLS; HEVC in TS.

&nbsp;

### described downloads

Put an audio description into a video in the browser: no server render, no video re-encode, streamed to disk.

```js
import { createDescribedDownload, describedDownloadSupport, openSaveTarget } from '@invintusmedia/tomp4'

button.onclick = async () => {
  const target = await openSaveTarget({ suggestedName: 'video.mp4' }) // first: the dialog needs the click
  const result = await createDescribedDownload({
    source: 'https://example.com/master.m3u8', // H.264 + AAC TS, or an MP4 with byte ranges
    mode: 'extended',                          // 'described' | 'dual' | 'extended' | 'audio' | 'extended-audio'
    cues: [{ start: 12.5, pause: true, audioUrl: 'https://example.com/1.mp3' }],
    target, signal, onProgress,
  })
  await target.save('video.mp4')
  // browser storage only: the stored copy stays until dispose(). give the browser time to copy it out first
  setTimeout(() => target.dispose?.(), 10 * 60 * 1000)
}
```

- `pause: true` cues hold the picture while they play (`extended`); `pause: false` cues play over the ducked programme. `described` and `dual` keep the programme's timing, so they list the pausing cues in `result.omitted`.
- The described track is AAC where the browser can encode it, else MP3. `describedDownloadSupport()` says which, in plain words.
- Or bring your own AAC encoder (a WASM build, say). It is used before the browser's and the MP3 fallback:

  ```js
  const audioEncoder = {
    create({ channels, sampleRate, bitrate }) {
      const enc = myAac.open({ channels, sampleRate, bitrate })
      return {
        asc: enc.audioSpecificConfig,          // Uint8Array
        push: (interleaved) => enc.encode(interleaved), // Float32Array in, raw AAC frames (Uint8Array[], 1024 samples each) out
        flush: () => enc.flush(),              // the frames still inside
        close: () => enc.free(),
        // delay: 1024                         // priming, in samples. 1024 (FFmpeg's) when left out
      }
    },
  }
  await createDescribedDownload({ ...options, audioEncoder })
  ```

  Priming is taken as FFmpeg's: the first frame is priming, and N samples in give ceil((N + 1024) / 1024) frames. An encoder with other priming says so in `delay`; the edit list then keeps the sound in sync.
- The file runs to the end of the picture or of the programme's sound, whichever is later, and the last picture stays up. Sound after the picture ends is in every track: the described one, and in `dual` the original too, whole.
- Saves through the save dialog where there is one (Chrome, Edge), else through browser storage (Safari, Firefox, and frames of another origin than the page's, where the dialog is not allowed). A failed or cancelled download is discarded.
- `target.dispose()` deletes the copy in browser storage (`target.kind === 'opfs'`; there is none to delete otherwise). Not called, the copy goes when a later download starts after its tab has closed.
- Among HLS variants, one whose `CODECS` is not H.264 (HEVC, AV1) is only taken when there is nothing else.
- Not supported: live, encrypted or fMP4 HLS; HEVC in TS; fragmented MP4.

### what it does

remuxes video. no transcoding.

| input | output |
|-------|--------|
| `.ts` (MPEG-TS) | `.mp4` |
| `.m4s` (fMP4) | `.mp4` |
| `.m3u8` (HLS) | `.mp4` |

video: H.264, H.265  
audio: AAC

&nbsp;

### what it doesn't do

- transcode (no converting h264→h265, etc)
- handle DRM/encrypted streams
- support MP3, AC-3 audio (yet)

&nbsp;

### browser + node

works in both. ~50kb minified.

```html
<script type="module">
  import toMp4 from '@invintusmedia/tomp4'
</script>
```

&nbsp;

MIT
