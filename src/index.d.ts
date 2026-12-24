declare module '@invintusmedia/tomp4' {
  // ---- described downloads (audio description muxed in the browser, streamed to disk)

  export interface DescribedCue {
    id?: string;
    /** Seconds on the media timeline */
    start: number;
    /** true: hold the picture at `start` while it plays (extended modes) */
    pause?: boolean;
    /** The voice clip (fetched with CORS, no credentials), or its bytes */
    audioUrl?: string;
    audio?: Uint8Array | ArrayBuffer;
    /** Linear gain on top of the level matching */
    gain?: number;
  }
  export type DescribedMode = 'described' | 'dual' | 'extended' | 'audio' | 'extended-audio';
  export interface SaveTarget {
    kind: 'file' | 'opfs' | 'memory';
    position: number;
    write(chunk: Uint8Array): Promise<void>;
    writeAt(position: number, chunk: Uint8Array): Promise<void>;
    close(): Promise<void>;
    /** Discard everything written */
    abort(): Promise<void>;
    /** Hand the finished file to the viewer (nothing to do for 'file') */
    save(name: string): Promise<void>;
    /** 'opfs': delete the stored copy (after the browser has saved it) */
    dispose?(): Promise<void>;
  }
  export interface DescribedProgress { phase: 'prepare' | 'media' | 'finish'; seconds: number; total: number; bytes: number; }
  export interface DescribedOptions {
    /** HLS playlist (H.264 + AAC/MP3 TS) or MP4 (byte ranges) */
    source: string;
    cues: DescribedCue[];
    target: SaveTarget;
    /** Default 'extended' */
    mode?: DescribedMode;
    signal?: AbortSignal;
    onProgress?(p: DescribedProgress): void;
    /** HLS variant; default 'highest' ('lowest' for audio only) */
    quality?: string | number;
    /** HLS: the stream time (seconds) that is 0:00; default its first timestamp */
    origin?: number;
    /** Described track, bits per second. Default 160000 */
    bitrate?: number;
    /** 'match' (default): 1 dB above the programme's loudness; a number: fixed gain in dB */
    voiceLevel?: 'match' | number;
    mix?: { duck?: number; duckDown?: number; duckUp?: number; fade?: number; ceilingDb?: number };
    plan?: { lead?: number; tail?: number; between?: number; spacing?: number };
    /** ISO 639-2 */
    language?: string;
    audioCodec?: 'aac' | 'mp3';
    /** Your own AAC encoder: used before WebCodecs and the MP3 fallback (not with audioCodec: 'mp3') */
    audioEncoder?: AudioEncoderFactory;
    concurrency?: number;
    retries?: number;
    stallMs?: number;
    fetch?: typeof fetch;
  }
  /** An AAC-LC encoder the host supplies. */
  export interface AudioEncoderFactory {
    create(o: { channels: number; sampleRate: number; bitrate: number }): HostAudioEncoder | Promise<HostAudioEncoder>;
  }
  export interface HostAudioEncoder {
    /** AudioSpecificConfig (or an ES descriptor holding one); may be set after the first frames */
    asc?: Uint8Array;
    /**
     * Samples the decoder shows before the first input sample (priming). Default 1024, FFmpeg's:
     * the first frame is priming and N samples in give ceil((N + 1024) / 1024) frames.
     */
    delay?: number;
    /** Interleaved samples in, raw AAC frames (1024 samples each, no ADTS) out */
    push(samples: Float32Array): Uint8Array[] | Promise<Uint8Array[]>;
    /** The frames still inside */
    flush(): Uint8Array[] | Promise<Uint8Array[]>;
    close?(): void;
  }
  export interface DescribedResult {
    bytes: number;
    bytesIn: number;
    seconds: number;
    audioCodec: 'aac' | 'mp3';
    described: number;
    held: number;
    heldSeconds: number;
    holds: { at: number; seconds: number }[];
    omitted: { id?: string; start: number; reason: 'needs_pause' | 'after_end' | 'invalid' }[];
    moved: { id?: string; start: number; by: number }[];
    warnings: string[];
    programmeLufs: number;
    voiceLufs: number | null;
  }
  export interface DescribedSupport {
    ok: boolean;
    audio: 'aac' | 'mp3' | null;
    save: 'file' | 'opfs' | 'memory';
    problems: string[];
    notes: string[];
  }
  /** Make a described file. Rejects (after discarding what was written) on failure or cancel. */
  export function createDescribedDownload(options: DescribedOptions): Promise<DescribedResult>;
  /** What this browser can do, in plain words */
  export function describedDownloadSupport(o?: { sampleRate?: number; channels?: number; audioEncoder?: AudioEncoderFactory }): Promise<DescribedSupport>;
  export interface PlanOptions {
    /** The programme's length, seconds */
    duration: number;
    /** false: no held pictures; pausing cues are omitted */
    holds?: boolean;
    lead?: number;
    tail?: number;
    between?: number;
    spacing?: number;
    merge?: number;
    /** Holds are rounded up to whole multiples of this (seconds) */
    quantum?: number;
  }
  export interface CuePlan<C> {
    /** When each clip speaks, seconds on the file's clock */
    voices: { cue: C; at: number }[];
    /** Held pictures: `at` on the programme's clock */
    holds: { at: number; seconds: number; out: number; cues: number }[];
    omitted: { cue: C; reason: 'needs_pause' | 'after_end' | 'invalid' }[];
    moved: { cue: C; by: number }[];
    /** Seconds held in all */
    added: number;
    /** When the last clip ends on the file's clock; -Infinity without clips */
    speechEnd: number;
    /** Programme time to file time */
    toOutput(t: number): number;
  }
  /** Where every voice clip and every held picture goes (`seconds`: the clip's length). */
  export function planCues<C extends { start: number; pause?: boolean; seconds: number }>(cues: C[], options: PlanOptions): CuePlan<C>;

  export interface DownloadOptions {
    /** HLS playlist of a finished recording: H.264 + AAC/MP3 TS, the audio in the segments or in a rendition of its own */
    source: string;
    /** From openSaveTarget() */
    target: SaveTarget;
    /** HLS variant; default 'highest' */
    quality?: string | number;
    signal?: AbortSignal;
    onProgress?(p: DescribedProgress): void;
    /** ISO 639-2 */
    language?: string;
    /** Media held in memory, downloaded and not yet written. Default 16 MB */
    maxBytes?: number;
    concurrency?: number;
    retries?: number;
    stallMs?: number;
    fetch?: typeof fetch;
  }
  /** Copy a recording into one MP4 as it downloads, in the same small memory whatever its length. Rejects (after discarding what was written) on failure or cancel. */
  export function createDownload(options: DownloadOptions): Promise<{ bytes: number; bytesIn: number; seconds: number; warnings: string[] }>;

  /** What StreamMp4Writer writes to: appends, and patches of bytes already written. */
  export interface StreamTarget {
    position: number;
    write(chunk: Uint8Array): Promise<void>;
    writeAt(position: number, chunk: Uint8Array): Promise<void>;
  }
  export interface StreamMp4TrackOptions {
    type: 'video' | 'audio';
    timescale: number;
    /** Sample entry boxes (avc1, mp4a, ...), or a whole stsd box instead */
    sampleEntries?: Uint8Array[];
    stsd?: Uint8Array | null;
    width?: number;
    height?: number;
    /** ISO 639-2 */
    language?: string;
    name?: string;
    enabled?: boolean;
    alternateGroup?: number;
    /** Mark the track as audio description */
    describesVideo?: boolean;
    /** Presentation zero on the track's media clock (timescale units); default its first sample */
    origin?: number | null;
  }
  export interface StreamMp4Track {
    readonly id: number;
    readonly type: 'video' | 'audio';
    readonly timescale: number;
    /** Samples written */
    readonly count: number;
    width: number;
    height: number;
    origin: number | null;
    /** Presented length in seconds (trims encoder padding), or null: to the end of the media */
    presentedSeconds: number | null;
  }
  /** Streaming multi-track MP4 writer: media goes to the target as it arrives, the moov at the end. */
  export class StreamMp4Writer {
    constructor(target: StreamTarget, options?: { movieTimescale?: number; writeBytes?: number });
    /** File offset of the next byte */
    readonly position: number;
    addTrack(options: StreamMp4TrackOptions): StreamMp4Track;
    /** Register another sample entry; returns its index for writeSample's `desc` */
    addSampleEntry(track: StreamMp4Track, entry: Uint8Array): number;
    /** Append a sample; times in track timescale units, decode times ascending */
    writeSample(track: StreamMp4Track, data: Uint8Array, sample: { dts: number; pts?: number; duration: number; key?: boolean; desc?: number }): Promise<void>;
    /** Hold the last sample until `endPts` */
    extendTo(track: StreamMp4Track, endPts: number): void;
    /** Write the moov and patch the mdat size. Does not close the target. */
    finish(): Promise<{ bytes: number; seconds: number }>;
  }

  /** Open a place to save to. Call it straight from the click. */
  export function openSaveTarget(o: { suggestedName: string; mime?: string; estimatedBytes?: number; prefer?: 'file' | 'opfs' | 'memory'; memoryLimit?: number }): Promise<SaveTarget>;
  export function saveKind(): 'file' | 'opfs' | 'memory';
  export class SaveError extends Error { code: 'no_space' | 'write_failed' | 'too_large'; }
  export class DownloadError extends Error { code: string; status?: number; url?: string; }
  export class UnsupportedMediaError extends Error { code: 'unsupported_media'; }

  export interface Mp4Result {
    /** Raw MP4 data */
    data: Uint8Array;
    /** Suggested filename */
    filename: string;
    /** Size in bytes */
    size: number;
    /** Human-readable size (e.g. "2.5 MB") */
    sizeFormatted: string;
    /** Get as Blob */
    toBlob(): Blob;
    /** Get as object URL for video.src */
    toURL(): string;
    /** Revoke the object URL to free memory */
    revokeURL(): void;
    /** Trigger browser download */
    download(filename?: string): void;
    /** Get as ArrayBuffer */
    toArrayBuffer(): ArrayBuffer;
  }

  export interface HlsVariant {
    url: string;
    bandwidth: number;
    resolution?: string;
    width?: number;
    height?: number;
    codecs?: string;
    /** GROUP-ID of the demuxed audio rendition this variant references, if any */
    audioGroup?: string | null;
  }

  export interface HlsAudioRendition {
    groupId: string | null;
    name: string | null;
    language: string | null;
    isDefault: boolean;
    autoselect: boolean;
    /** Absolute URL of the audio media playlist */
    url: string;
  }

  export interface HlsStream {
    masterUrl: string;
    variants: HlsVariant[];
    /** Demuxed audio renditions (#EXT-X-MEDIA:TYPE=AUDIO with a URI) */
    audioRenditions: HlsAudioRendition[];
    qualities: string[];
    select(quality: string | number): HlsStream;
    segments: string[];
  }

  export interface ProgressInfo {
    /** Current phase: 'download' or 'convert' */
    phase: 'download' | 'convert';
    /** Progress percentage (0-100) */
    percent: number;
    /** Current segment (download phase only) */
    segment?: number;
    /** Total segments (download phase only) */
    totalSegments?: number;
  }

  export interface ToMp4Options {
    /** Progress callback - receives message string and optional progress info */
    onProgress?: (message: string, info?: ProgressInfo) => void;
    /** Suggested filename for downloads */
    filename?: string;
    /** HLS quality: 'highest', 'lowest', or bandwidth number */
    quality?: 'highest' | 'lowest' | number;
    /** Max HLS segments to download */
    maxSegments?: number;
    /** Start time in seconds (snaps to nearest keyframe) */
    startTime?: number;
    /** End time in seconds */
    endTime?: number;
  }

  export interface ThumbnailOptions {
    /** Time in seconds to capture (default ~0.15; 0 for an input taken by a SourceHandler) */
    time?: number;
    /** Resize output to this width (preserve aspect) */
    maxWidth?: number;
    /** Output mime type */
    mimeType?: 'image/jpeg' | 'image/webp' | 'image/png';
    /** 0..1 (jpeg/webp only) */
    quality?: number;
    /** Overall timeout (ms) */
    timeoutMs?: number;
    /** HLS quality to download for thumbnail generation */
    hlsQuality?: 'lowest' | 'highest';
  }

  export interface ThumbnailsOptions {
    /** Times in seconds to capture */
    times: number[];
    /** Resize output to this width (default 80) */
    maxWidth?: number;
    /** Output mime type */
    mimeType?: 'image/jpeg' | 'image/webp' | 'image/png';
    /** 0..1 (jpeg/webp only, default 0.6) */
    quality?: number;
    /** Overall timeout in ms (default 30000) */
    timeoutMs?: number;
    /** HLS quality variant to use (default 'lowest') */
    hlsQuality?: 'lowest' | 'highest';
    /** Max segments fetched in parallel, or SourceHandler frame() calls at once (default 4) */
    concurrency?: number;
    /** Called as each thumbnail completes */
    onThumbnail?: (time: number, image: ImageResult) => void;
    /**
     * If true, always fetch full media segments and extract the exact frame
     * at each requested time. Use this when the thumbnail must match what
     * the player shows at time `t` (e.g. scene descriptions, title cards).
     * Default (`false`) prefers the I-frame playlist when available — faster
     * but snaps to the nearest keyframe, which can be several seconds off.
     */
    accurate?: boolean;
  }

  export class ImageResult {
    blob: Blob;
    filename: string;
    /** Time in seconds of the picture; set only on images from a SourceHandler */
    time?: number;
    constructor(blob: Blob, filename?: string);
    toBlob(): Blob;
    toURL(): string;
    revokeURL(): void;
    download(filename?: string): void;
  }

  /** What a SourceHandler's frame() resolves to */
  export interface SourceFrame {
    /** Anything CanvasRenderingContext2D.drawImage accepts, or an ImageData */
    image: CanvasImageSource | ImageData;
    /** Time in seconds of the picture actually given (default: the time asked for) */
    time?: number;
    /** Called once the image has been drawn; release it here */
    close?: () => void;
  }

  /**
   * Supplies the pictures for thumbnail() / thumbnails() when the input is one
   * the library cannot decode itself. Register with toMp4.registerSource().
   */
  export interface SourceHandler {
    /** Used in error messages */
    name: string;
    /** Does this handler take the input given to thumbnail() / thumbnails()? */
    test(input: unknown): boolean;
    /** The picture at or nearest `time` (seconds). `signal` is currently always undefined. */
    frame(input: any, request: { time: number; signal?: AbortSignal }): Promise<SourceFrame>;
  }

  export interface StitchFmp4Options {
    /** Separate init segment (ftyp/moov) if not included in data segments */
    init?: Uint8Array | ArrayBuffer;
  }

  export interface KeyframeInfo {
    /** Frame index */
    index: number;
    /** Time in seconds */
    time: number;
  }

  export interface AnalysisResult {
    /** Total duration in seconds */
    duration: number;
    /** Number of video frames */
    videoFrames: number;
    /** Number of audio frames */
    audioFrames: number;
    /** Keyframe positions */
    keyframes: KeyframeInfo[];
    /** Number of keyframes */
    keyframeCount: number;
    /** Video codec name */
    videoCodec: string;
    /** Audio codec name */
    audioCodec: string;
    /** Audio sample rate */
    audioSampleRate: number | null;
    /** Audio channel count */
    audioChannels: number | null;
  }

  export interface MP4Sample {
    /** Sample index */
    index: number;
    /** Byte offset in file */
    offset: number;
    /** Sample size in bytes */
    size: number;
    /** Decode timestamp in seconds */
    dts: number;
    /** Presentation timestamp in seconds */
    pts: number;
    /** Alias for pts */
    time: number;
    /** Sample duration in seconds */
    duration: number;
    /** Whether this is a keyframe */
    isKeyframe: boolean;
    /** Sample data (only present after getSampleData) */
    data?: Uint8Array;
  }

  export interface MP4ParserInfo {
    /** Duration in seconds */
    duration: number;
    /** Video width */
    width: number;
    /** Video height */
    height: number;
    /** Whether source has audio */
    hasAudio: boolean;
    /** Whether video has B-frames */
    hasBframes: boolean;
    /** Number of video samples */
    videoSampleCount: number;
    /** Number of audio samples */
    audioSampleCount: number;
    /** Number of keyframes */
    keyframeCount: number;
  }

  /**
   * MP4 Parser - Parse local MP4 files
   * 
   * @example
   * const parser = new MP4Parser(uint8ArrayData);
   * console.log(parser.duration, parser.width, parser.height);
   * 
   * // Get samples
   * const videoSamples = parser.getVideoSamples();
   * const audioSamples = parser.getAudioSamples();
   * 
   * // Build HLS segments
   * const segments = parser.buildSegments(4);
   * 
   * // Get sample data
   * const samplesWithData = parser.getSampleData(videoSamples.slice(0, 10));
   */
  export class MP4Parser {
    /** Duration in seconds */
    readonly duration: number;
    /** Video width */
    readonly width: number;
    /** Video height */
    readonly height: number;
    /** Whether source has audio */
    readonly hasAudio: boolean;
    /** Whether video has B-frames */
    readonly hasBframes: boolean;
    /** Video codec config (SPS/PPS) */
    readonly videoCodecConfig: { sps: Uint8Array[]; pps: Uint8Array[]; profile: number; level: number; nalLengthSize: number } | null;
    /** Audio codec config */
    readonly audioCodecConfig: { sampleRate: number; channels: number } | null;

    /**
     * Create parser from MP4 data
     * @param data - Complete MP4 file data
     */
    constructor(data: Uint8Array);

    /** Get video sample table */
    getVideoSamples(): MP4Sample[];

    /** Get audio sample table */
    getAudioSamples(): MP4Sample[];

    /**
     * Build HLS-style segments
     * @param targetDuration - Target segment duration in seconds (default 4)
     * @param options.boundary - 'before' (default): segments stay under the
     *   target; 'after': each ends at the first keyframe at or after it
     *   (ffmpeg's hls_time)
     */
    buildSegments(targetDuration?: number, options?: { boundary?: 'before' | 'after' }): RemoteMp4Segment[];

    /**
     * Get sample data for a range of samples
     * Reads data from the original buffer
     * @param samples - Samples to extract
     */
    getSampleData(samples: MP4Sample[]): MP4Sample[];

    /** Get parser info */
    getInfo(): MP4ParserInfo;
  }

  export interface RemoteMp4Info {
    /** Source URL */
    url: string;
    /** File size in bytes */
    fileSize: number;
    /** Duration in seconds */
    duration: number;
    /** Video width */
    width: number;
    /** Video height */
    height: number;
    /** Whether source has audio */
    hasAudio: boolean;
    /** Whether video has B-frames */
    hasBframes: boolean;
    /** Number of HLS segments */
    segmentCount: number;
    /** Number of video samples */
    videoSampleCount: number;
    /** Number of audio samples */
    audioSampleCount: number;
    /** Number of keyframes */
    keyframeCount: number;
    /** Frames per second */
    frameRate: number;
    /** RFC 6381 codecs, e.g. `avc1.4d4028,mp4a.40.2` */
    codecs: string;
    /** Peak bitrate estimate (bits/s, MPEG-TS) */
    bandwidth: number;
    /** Average bitrate estimate (bits/s, MPEG-TS) */
    averageBandwidth: number;
    /** Edit lists applied (seconds); null when the track is absent */
    edits: { video: RemoteMp4Edit; audio: RemoteMp4Edit | null } | null;
    /** Origin ETag pinned at init */
    etag: string | null;
  }

  export interface RemoteMp4Edit {
    /** Leading empty edits (track starts this much later) */
    emptyDuration: number;
    /** Media time presented first (trimmed from the start) */
    mediaTime: number;
    entryCount: number;
  }

  export interface RemoteMp4Segment {
    /** Segment index */
    index: number;
    /** Start time in seconds */
    startTime: number;
    /** End time in seconds */
    endTime: number;
    /** Duration in seconds */
    duration: number;
  }

  export interface RemoteMp4Options {
    /** Target segment duration in seconds, keyframe-aligned (default 4) */
    segmentDuration?: number;
    /**
     * 'before' (default): segments stay under `segmentDuration`; 'after':
     * each ends at the first keyframe at or after it (ffmpeg's hls_time)
     */
    segmentBoundary?: 'before' | 'after';
    /** Per-request origin timeout in ms, whole body (default 30000) */
    timeoutMs?: number;
    /** Retries for network errors / 5xx (default 2) */
    retries?: number;
    /** Extra origin request headers */
    headers?: Record<string, string>;
    /** fetch implementation (default globalThis.fetch) */
    fetch?: typeof fetch;
    /** Progress callback */
    onProgress?: (message: string) => void;
  }

  export interface RemoteMp4PlaylistOptions {
    /** Segment URI for a 0-based index (default `segment{index}.ts`) */
    segmentName?: (index: number) => string;
    /** Slice start, seconds */
    start?: number;
    /** Slice end, seconds */
    end?: number;
  }

  /**
   * Error with an HTTP-style status; `code` mirrors Fastly OTFP's
   * X-Fastly-Package-Error ("Origin 404", "Origin timeout", ...).
   */
  export class RemoteMp4Error extends Error {
    constructor(code: string, options?: { status?: number; detail?: string; cause?: unknown; retryable?: boolean });
    readonly code: string;
    readonly status: number;
    readonly retryable: boolean;
  }

  /** A sample from RemoteMp4's tables (presentation-time seconds; edit lists applied) */
  export interface RemoteMp4Sample {
    /** Position in the table (matches segment videoStart/videoEnd) */
    index: number;
    /** Byte offset in the file */
    offset: number;
    size: number;
    duration: number;
    pts: number;
    dts: number;
    /** Presentation time (same as pts) */
    time: number;
    isKeyframe: boolean;
  }

  /**
   * Remote MP4 parser for on-demand HLS serving
   * 
   * @example
   * const source = await RemoteMp4.fromUrl('https://example.com/video.mp4');
   * console.log(source.duration, source.segments.length);
   * 
   * // Get HLS playlists
   * const masterPlaylist = source.getMasterPlaylist();
   * const mediaPlaylist = source.getMediaPlaylist();
   * 
   * // Get segment as MPEG-TS
   * const tsData = await source.getSegment(0);
   */
  export class RemoteMp4 {
    /** Source URL */
    readonly url: string;
    /** File size in bytes */
    readonly fileSize: number;
    /** Duration in seconds */
    readonly duration: number;
    /** Video width */
    readonly width: number;
    /** Video height */
    readonly height: number;
    /** Whether source has audio */
    readonly hasAudio: boolean;
    /** Whether video has B-frames */
    readonly hasBframes: boolean;
    /** HLS segments */
    readonly segments: RemoteMp4Segment[];
    /** Frames per second */
    readonly frameRate: number;
    /** RFC 6381 codecs */
    readonly codecs: string;
    /** Peak bitrate estimate (bits/s) */
    readonly bandwidth: number;
    /** Average bitrate estimate (bits/s) */
    readonly averageBandwidth: number;
    /** Origin ETag pinned at init (null when absent or not exposed cross-origin) */
    readonly etag: string | null;
    /** Origin Last-Modified at init */
    readonly lastModified: string | null;
    /** The file's moov box */
    readonly moov: Uint8Array | null;
    /** Parsed video track (sample tables in media time) */
    readonly videoTrack: object | null;
    /** Parsed audio track (sample tables in media time) */
    readonly audioTrack: object | null;
    /** Video samples in decode order, built on first access */
    readonly videoSamples: RemoteMp4Sample[];
    /** Audio samples, built on first access */
    readonly audioSamples: RemoteMp4Sample[];

    /**
     * Create RemoteMp4 from URL
     * Only fetches metadata (moov) - segments are loaded on-demand
     */
    static fromUrl(url: string, options?: RemoteMp4Options): Promise<RemoteMp4>;

    /** Get source information */
    getInfo(): RemoteMp4Info;

    /** Get segment definitions */
    getSegments(): RemoteMp4Segment[];

    /** Segments overlapping [start, end) seconds; all when unset */
    segmentsInRange(start?: number, end?: number): RemoteMp4Segment[];

    /**
     * Generate HLS master playlist
     * @param baseUrl - Base URL for playlist references (default '')
     */
    getMasterPlaylist(baseUrl?: string, variantUri?: string): string;

    /** Master playlist for several renditions, in the order given */
    static buildMasterPlaylist(variants: Array<{ source: RemoteMp4; uri: string }>): string;

    /** `#EXT-X-STREAM-INF` attributes (BANDWIDTH, CODECS, RESOLUTION, ...) */
    getStreamInfAttributes(): string;

    /**
     * Generate HLS media playlist
     * @param baseUrl - Base URL for segment references (default '')
     */
    getMediaPlaylist(baseUrl?: string, options?: RemoteMp4PlaylistOptions): string;

    /**
     * Get a segment as MPEG-TS data
     * Fetches only the required byte ranges from the source
     * @param index - Segment index
     */
    getSegment(index: number): Promise<Uint8Array>;
  }

  /**
   * Convert video to MP4
   * @param input - URL, HLS stream, or video data
   * @param options - Conversion options
   */
  function toMp4(
    input: string | Uint8Array | ArrayBuffer | Blob | HlsStream,
    options?: ToMp4Options
  ): Promise<Mp4Result>;

  namespace toMp4 {
    /** Library version */
    const version: string;

    /** Convert MPEG-TS data to MP4 */
    function fromTs(data: Uint8Array | ArrayBuffer, options?: ToMp4Options): Mp4Result;

    /** Convert fMP4 data to MP4 */
    function fromFmp4(data: Uint8Array | ArrayBuffer, options?: ToMp4Options): Mp4Result;

    /** Detect format of video data */
    function detectFormat(data: Uint8Array): 'mpegts' | 'fmp4' | 'mp4' | 'unknown';

    /** Check if data is MPEG-TS */
    function isMpegTs(data: Uint8Array): boolean;

    /** Check if data is fMP4 */
    function isFmp4(data: Uint8Array): boolean;

    /** Check if data is standard MP4 */
    function isStandardMp4(data: Uint8Array): boolean;

    /** Parse HLS playlist */
    function parseHls(url: string): Promise<HlsStream>;

    /** Download and combine HLS segments */
    function downloadHls(
      input: string | HlsStream,
      options?: ToMp4Options
    ): Promise<Uint8Array>;

    /** Check if URL is an HLS playlist */
    function isHlsUrl(url: string): boolean;

    /** Analyze MPEG-TS data without converting */
    function analyze(data: Uint8Array): AnalysisResult;

    /** MP4 Parser for local files */
    const MP4Parser: typeof import('@invintusmedia/tomp4').MP4Parser;

    /** Remote MP4 parser for on-demand HLS serving */
    const RemoteMp4: typeof import('@invintusmedia/tomp4').RemoteMp4;

    /** Error thrown by RemoteMp4 (HTTP-style status, OTFP-style code) */
    const RemoteMp4Error: typeof import('@invintusmedia/tomp4').RemoteMp4Error;

    /** 
     * Stitch multiple fMP4 segments into a single MP4
     * For live streams saved as 4-second fMP4 chunks
     */
    function stitchFmp4(
      segments: (Uint8Array | ArrayBuffer)[],
      options?: StitchFmp4Options
    ): Mp4Result;

    /**
     * Extract a single frame as an image (browser-only).
     * For HLS inputs, downloads a minimal range and remuxes to MP4 before capture.
     */
    function thumbnail(
      input:
        | string
        | Uint8Array
        | ArrayBuffer
        | Blob
        | HlsStream
        | { init?: Uint8Array | ArrayBuffer; segments: (Uint8Array | ArrayBuffer)[] },
      options?: ThumbnailOptions
    ): Promise<ImageResult>;

    /**
     * Batch thumbnail extraction from an HLS stream (browser-only).
     * Parses the playlist once, groups times by segment, fetches each segment
     * once, and reuses a single video element per segment.
     */
    function thumbnails(
      input: string | HlsStream,
      options: ThumbnailsOptions
    ): Promise<Map<number, ImageResult>>;

    /**
     * Register a SourceHandler.
     * thumbnail() and thumbnails() ask the registered handlers, in
     * registration order, before the built-in detection; the first whose
     * test(input) is true supplies the pictures. In thumbnails(), a time whose
     * frame() fails is left out of the Map; the call rejects only when every
     * time failed.
     * @returns a function that removes the handler
     */
    function registerSource(source: SourceHandler): () => void;
  }

  export default toMp4;
  export { toMp4 };
  export const stitchFmp4: typeof toMp4.stitchFmp4;
  export const thumbnail: typeof toMp4.thumbnail;
  export const thumbnails: typeof toMp4.thumbnails;
  export const registerSource: typeof toMp4.registerSource;
}
