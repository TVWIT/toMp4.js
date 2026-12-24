/**
 * HLS Playlist Parser and Downloader
 * Handles master playlists, variant selection, and segment downloading
 */
import { fetchBytes, prefetchOrdered } from './stream/fetch.js';

/** Fetch every segment, six at a time and with retries: a recording has thousands. */
async function fetchSegments(segments, onSegment = () => {}) {
  const get = (url, init) => fetch(url, { ...init, credentials: 'same-origin' });
  const out = [], pulse = {};
  const load = async (seg, signal) => {
    const { bytes } = await fetchBytes(seg.url || seg, { signal, fetch: get, pulse });
    onSegment();
    return bytes;
  };
  for await (const bytes of prefetchOrdered(segments, load, { concurrency: 6, maxAhead: Infinity, maxBytes: Number.MAX_SAFE_INTEGER })) out.push(bytes);
  return out;
}

/**
 * Represents a quality variant in an HLS stream
 */
class HlsVariant {
  constructor({ bandwidth, resolution, codecs, url, name, audioGroup = null }) {
    this.bandwidth = bandwidth;
    this.resolution = resolution;
    this.codecs = codecs;
    this.url = url;
    this.name = name || this._generateName();
    // GROUP-ID of the demuxed audio rendition this variant references (AUDIO="...").
    // null when audio is muxed into the variant's own segments.
    this.audioGroup = audioGroup;
  }

  _generateName() {
    if (this.resolution) return this.resolution;
    if (this.bandwidth) return `${Math.round(this.bandwidth / 1000)}kbps`;
    return 'unknown';
  }

  /** Bandwidth in kbps */
  get kbps() {
    return Math.round(this.bandwidth / 1000);
  }

  /** Bandwidth in Mbps */
  get mbps() {
    return (this.bandwidth / 1000000).toFixed(2);
  }
}

/**
 * Represents a parsed HLS stream with quality variants
 */
class HlsStream {
  constructor(masterUrl, variants, segments = null) {
    this.masterUrl = masterUrl;
    this.variants = variants;
    this.iframeVariants = [];
    // Demuxed audio renditions (#EXT-X-MEDIA:TYPE=AUDIO with a URI). Empty when
    // the master carries no separate audio group (audio muxed into variants).
    this.audioRenditions = [];
    this.segments = segments;
    this._selectedVariant = null;
  }

  /** Whether this is a master playlist with multiple qualities */
  get isMaster() {
    return this.variants.length > 0;
  }

  /** Get all available qualities sorted by bandwidth (highest first) */
  get qualities() {
    return [...this.variants].sort((a, b) => b.bandwidth - a.bandwidth);
  }

  /** Get the highest quality variant */
  get highest() {
    return this.qualities[0] || null;
  }

  /** Get the lowest quality variant */
  get lowest() {
    const q = this.qualities;
    return q[q.length - 1] || null;
  }

  /** Currently selected variant */
  get selected() {
    return this._selectedVariant || this.highest;
  }

  /**
   * Select a quality variant
   * @param {string|number|HlsVariant} selector - 'highest', 'lowest', bandwidth number, or variant object
   * @returns {HlsStream} this for chaining
   */
  select(selector) {
    if (selector === 'highest') {
      this._selectedVariant = this.highest;
    } else if (selector === 'lowest') {
      this._selectedVariant = this.lowest;
    } else if (typeof selector === 'number') {
      // Find by bandwidth (closest match)
      this._selectedVariant = this.qualities.reduce((best, v) => 
        Math.abs(v.bandwidth - selector) < Math.abs(best.bandwidth - selector) ? v : best
      );
    } else if (selector instanceof HlsVariant) {
      this._selectedVariant = selector;
    } else if (typeof selector === 'string' && selector.includes('x')) {
      // Match by resolution string like "1920x1080"
      this._selectedVariant = this.variants.find(v => v.resolution === selector) || this.highest;
    }
    return this;
  }
}

/**
 * Convert relative URL to absolute
 */
function toAbsoluteUrl(relative, base) {
  if (relative.startsWith('http://') || relative.startsWith('https://')) {
    return relative;
  }
  return new URL(relative, base).href;
}

/**
 * Represents a segment with duration info
 */
class HlsSegment {
  constructor(url, duration, startTime) {
    this.url = url;
    this.duration = duration;
    this.startTime = startTime;
    this.endTime = startTime + duration;
  }
}

/**
 * Parse an HLS playlist text
 * @param {string} text - Playlist content
 * @param {string} baseUrl - Base URL for resolving relative paths
 * @returns {{ variants: HlsVariant[], segments: HlsSegment[] }}
 */
function parsePlaylistText(text, baseUrl) {
  const lines = text.split('\n').map(l => l.trim());
  const variants = [];
  const iframeVariants = [];
  const audioRenditions = [];
  const segments = [];
  let initSegmentUrl = null;
  let encryption = null;
  let discontinuity = false;
  let gap = false;
  let byteRange = null;
  let currentDuration = 0;
  let runningTime = 0;
  const isMaster = lines.some(l => l.startsWith('#EXT-X-STREAM-INF'));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Parse master playlist variants
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = line.substring(18);
      const bandwidth = parseInt(attrs.match(/BANDWIDTH=(\d+)/)?.[1] || '0');
      const resolution = attrs.match(/RESOLUTION=(\d+x\d+)/)?.[1] || null;
      const codecs = attrs.match(/CODECS="([^"]+)"/)?.[1] || null;
      const audioGroup = attrs.match(/AUDIO="([^"]+)"/)?.[1] || null;

      // Next non-comment line is the URL
      let urlLine = lines[i + 1];
      if (urlLine && !urlLine.startsWith('#')) {
        variants.push(new HlsVariant({
          bandwidth,
          resolution,
          codecs,
          audioGroup,
          url: toAbsoluteUrl(urlLine, baseUrl)
        }));
      }
    }

    // Parse a demuxed audio rendition (separate audio group).
    // Example: #EXT-X-MEDIA:TYPE=AUDIO,URI="audio/playlist.m3u8",GROUP-ID="aac",DEFAULT=YES
    // Only renditions WITH a URI are separate playlists; a URI-less entry means
    // the audio is already muxed into the video variant's segments.
    if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/.test(line)) {
      const uri = line.match(/URI="([^"]+)"/)?.[1];
      if (uri) {
        audioRenditions.push({
          groupId: line.match(/GROUP-ID="([^"]+)"/)?.[1] || null,
          name: line.match(/NAME="([^"]+)"/)?.[1] || null,
          language: line.match(/LANGUAGE="([^"]+)"/)?.[1] || null,
          isDefault: /DEFAULT=YES/.test(line),
          autoselect: /AUTOSELECT=YES/.test(line),
          url: toAbsoluteUrl(uri, baseUrl)
        });
      }
    }

    // Parse I-frame-only variants (URI is inline in the tag)
    if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const attrs = line.substring(26);
      const bandwidth = parseInt(attrs.match(/BANDWIDTH=(\d+)/)?.[1] || '0');
      const resolution = attrs.match(/RESOLUTION=(\d+x\d+)/)?.[1] || null;
      const codecs = attrs.match(/CODECS="([^"]+)"/)?.[1] || null;
      const uri = attrs.match(/URI="([^"]+)"/)?.[1];
      if (uri) {
        iframeVariants.push(new HlsVariant({
          bandwidth,
          resolution,
          codecs,
          url: toAbsoluteUrl(uri, baseUrl)
        }));
      }
    }

    // Parse CMAF init segment for fMP4 playlists
    // Example: #EXT-X-MAP:URI="init.m4s"
    if (line.startsWith('#EXT-X-MAP:')) {
      const match = line.match(/URI="([^"]+)"/);
      if (match?.[1]) {
        initSegmentUrl = toAbsoluteUrl(match[1], baseUrl);
      }
    }

    // Per-segment state (read by the streaming sources)
    if (line === '#EXT-X-DISCONTINUITY') discontinuity = true;
    if (line === '#EXT-X-GAP') gap = true;
    if (line.startsWith('#EXT-X-KEY:')) {
      const method = line.match(/METHOD=([^,]+)/)?.[1];
      encryption = !method || method === 'NONE' ? null : method;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) byteRange = line.substring(17).trim();

    // Parse segment duration
    if (line.startsWith('#EXTINF:')) {
      const match = line.match(/#EXTINF:([\d.]+)/);
      currentDuration = match ? parseFloat(match[1]) : 0;
    }

    // Parse media playlist segments
    if (line && !line.startsWith('#')) {
      // It's a segment URL
      if (!isMaster) {
        segments.push(new HlsSegment(
          toAbsoluteUrl(line, baseUrl),
          currentDuration,
          runningTime
        ));
        const added = segments[segments.length - 1];
        if (discontinuity) added.discontinuity = true;
        if (gap) added.gap = true;
        if (encryption) added.encryption = encryption;
        if (byteRange) added.byteRange = byteRange;
        discontinuity = false;
        gap = false;
        byteRange = null;
        runningTime += currentDuration;
        currentDuration = 0;
      }
    }
  }

  const ended = lines.includes('#EXT-X-ENDLIST') || lines.includes('#EXT-X-PLAYLIST-TYPE:VOD');
  return { variants, iframeVariants, audioRenditions, segments, initSegmentUrl, ended };
}

/**
 * Parse an HLS playlist from URL
 * If it's a master playlist, returns variants. If media playlist, returns segments.
 * 
 * @param {string} url - HLS playlist URL
 * @param {object} [options] - Options
 * @param {function} [options.onProgress] - Progress callback
 * @returns {Promise<HlsStream>}
 */
async function parseHls(url, options = {}) {
  const log = options.onProgress || (() => {});
  
  log('Fetching playlist...');
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch playlist: ${response.status} ${response.statusText}`);
  }
  
  const text = await response.text();
  const { variants, iframeVariants, audioRenditions, segments, initSegmentUrl } = parsePlaylistText(text, url);

  if (variants.length > 0) {
    // Master playlist
    log(`Found ${variants.length} quality variants`);
    const stream = new HlsStream(url, variants);
    stream.iframeVariants = iframeVariants;
    stream.audioRenditions = audioRenditions;
    return stream;
  } else if (segments.length > 0) {
    // Media playlist (no variants)
    log(`Found ${segments.length} segments`);
    const stream = new HlsStream(url, [], segments);
    stream.initSegmentUrl = initSegmentUrl;
    return stream;
  } else {
    throw new Error('Invalid HLS playlist: no variants or segments found');
  }
}

/**
 * Download and concatenate the segments of a single media playlist into one
 * buffer (with the same time-range/maxSegments filtering as the video path).
 * Used to pull a demuxed audio rendition alongside the video variant.
 *
 * @param {string} mediaUrl - Audio media playlist URL
 * @param {object} options - startTime/endTime/maxSegments
 * @returns {Promise<Uint8Array>} Combined audio segment data (init prepended if CMAF)
 */
async function downloadMediaSegments(mediaUrl, options = {}) {
  const resp = await fetch(mediaUrl);
  if (!resp.ok) throw new Error(`Failed to fetch audio playlist: ${resp.status}`);
  const { segments, initSegmentUrl } = parsePlaylistText(await resp.text(), mediaUrl);
  if (!segments || segments.length === 0) throw new Error('Audio rendition has no segments');

  let toDownload = segments;
  if (options.startTime !== undefined || options.endTime !== undefined) {
    const startTime = options.startTime || 0;
    const endTime = options.endTime !== undefined ? options.endTime : Infinity;
    toDownload = segments.filter(seg => seg.endTime > startTime && seg.startTime < endTime);
  }
  if (options.maxSegments && toDownload.length > options.maxSegments) {
    toDownload = toDownload.slice(0, options.maxSegments);
  }

  const buffers = await fetchSegments(toDownload);

  let initBytes = null;
  if (initSegmentUrl) {
    const ir = await fetch(initSegmentUrl);
    if (!ir.ok) throw new Error(`Audio init segment failed: ${ir.status}`);
    initBytes = new Uint8Array(await ir.arrayBuffer());
  }

  const total = buffers.reduce((s, b) => s + b.length, 0) + (initBytes ? initBytes.length : 0);
  const combined = new Uint8Array(total);
  let o = 0;
  if (initBytes) { combined.set(initBytes, o); o += initBytes.length; }
  for (const b of buffers) { combined.set(b, o); o += b.length; }
  return combined;
}

/**
 * Pick the audio rendition a variant references (by GROUP-ID), falling back to
 * the DEFAULT rendition, then the first. Returns null when there is no group.
 */
function resolveAudioRendition(stream, variant) {
  const renditions = stream.audioRenditions;
  if (!renditions || renditions.length === 0) return null;
  const grp = variant && variant.audioGroup;
  return renditions.find(a => grp && a.groupId === grp && a.isDefault)
      || renditions.find(a => grp && a.groupId === grp)
      || renditions.find(a => a.isDefault)
      || renditions[0];
}

/**
 * Download segments from an HLS stream
 *
 * @param {HlsStream|string} source - HlsStream object or URL
 * @param {object} [options] - Options
 * @param {string|number} [options.quality] - 'highest', 'lowest', or bandwidth number
 * @param {number} [options.maxSegments] - Max segments to download (default: all)
 * @param {number} [options.startTime] - Start time in seconds (downloads segments that overlap)
 * @param {number} [options.endTime] - End time in seconds
 * @param {function} [options.onProgress] - Progress callback
 * @returns {Promise<Uint8Array>} Combined segment data
 */
async function downloadHls(source, options = {}) {
  const log = options.onProgress || (() => {});
  
  // Parse if given a URL string
  let stream = source;
  if (typeof source === 'string') {
    stream = await parseHls(source, options);
  }
  
  // Select quality if specified
  if (options.quality) {
    stream.select(options.quality);
  }

  // Get segments
  let segments = stream.segments;
  let initSegmentUrl = stream.initSegmentUrl || null;
  
  // If master playlist, fetch the selected variant's media playlist
  if (stream.isMaster && stream.selected) {
    const variant = stream.selected;
    log(`Selected: ${variant.name} (${variant.kbps} kbps)`);
    
    const mediaResponse = await fetch(variant.url);
    if (!mediaResponse.ok) {
      throw new Error(`Failed to fetch media playlist: ${mediaResponse.status}`);
    }
    
    const mediaText = await mediaResponse.text();
    const { segments: mediaSegments, initSegmentUrl: mediaInit } = parsePlaylistText(mediaText, variant.url);
    segments = mediaSegments;
    initSegmentUrl = mediaInit || null;
  }

  if (!segments || segments.length === 0) {
    throw new Error('No segments found in playlist');
  }

  // Filter by time range if specified
  let toDownload = segments;
  const hasTimeRange = options.startTime !== undefined || options.endTime !== undefined;
  
  if (hasTimeRange) {
    const startTime = options.startTime || 0;
    const endTime = options.endTime !== undefined ? options.endTime : Infinity;
    
    // Find segments that overlap with the time range
    toDownload = segments.filter(seg => seg.endTime > startTime && seg.startTime < endTime);
    
    if (toDownload.length > 0) {
      const actualStart = toDownload[0].startTime;
      const actualEnd = toDownload[toDownload.length - 1].endTime;
      log(`Time range: ${startTime}s-${endTime}s → segments ${actualStart.toFixed(1)}s-${actualEnd.toFixed(1)}s`);
    }
  }

  // Limit segments if specified (applied after time filtering)
  if (options.maxSegments && toDownload.length > options.maxSegments) {
    toDownload = toDownload.slice(0, options.maxSegments);
  }
  
  const totalSegments = toDownload.length;
  log(`Downloading ${totalSegments} segment${totalSegments > 1 ? 's' : ''}...`);

  // Download segments with progress tracking
  let completedSegments = 0;
  const buffers = await fetchSegments(toDownload, () => {
    completedSegments++;
    const percent = Math.round((completedSegments / totalSegments) * 50); // Download is 0-50%
    log(`Downloading: ${percent}%`, { phase: 'download', percent, segment: completedSegments, totalSegments });
  });

  // If CMAF/fMP4 playlist includes an init segment, prepend it so the combined
  // buffer starts with ftyp+moov and conversion can succeed.
  let initBytes = null;
  if (initSegmentUrl) {
    log('Downloading init segment...', { phase: 'download', percent: 0 });
    const initResp = await fetch(initSegmentUrl);
    if (!initResp.ok) {
      throw new Error(`Init segment failed: ${initResp.status}`);
    }
    initBytes = new Uint8Array(await initResp.arrayBuffer());
  }

  // Combine into single buffer
  const totalSize = buffers.reduce((sum, buf) => sum + buf.length, 0) + (initBytes ? initBytes.length : 0);
  const combined = new Uint8Array(totalSize);
  let offset = 0;
  if (initBytes) {
    combined.set(initBytes, offset);
    offset += initBytes.length;
  }
  for (const buf of buffers) {
    combined.set(buf, offset);
    offset += buf.length;
  }

  log(`Downloaded ${(totalSize / 1024 / 1024).toFixed(2)} MB`, { phase: 'download', percent: 50 });
  
  // Return with metadata for precise clipping
  combined._hlsTimeRange = hasTimeRange ? {
    requestedStart: options.startTime || 0,
    requestedEnd: options.endTime,
    actualStart: toDownload[0]?.startTime || 0,
    actualEnd: toDownload[toDownload.length - 1]?.endTime || 0
  } : null;

  // If the selected variant references a demuxed audio group, pull it too and
  // attach it so the converter can mux it as a second track. Video-only HLS
  // (as inv-stream produces) is silent without this.
  if (stream.isMaster && stream.selected) {
    const rendition = resolveAudioRendition(stream, stream.selected);
    if (rendition) {
      log(`Fetching demuxed audio group: ${rendition.name || rendition.groupId || 'audio'}...`);
      try {
        combined._hlsAudioData = await downloadMediaSegments(rendition.url, options);
      } catch (e) {
        if (stream.selected.audioGroup) throw e; // the variant has no sound of its own: no silent file
        log(`Audio rendition fetch failed (${e.message}); continuing with the variant's own audio`);
      }
    }
  }

  return combined;
}

/**
 * Check if a URL looks like an HLS playlist
 * @param {string} url - URL to check
 * @returns {boolean}
 */
function isHlsUrl(url) {
  if (typeof url !== 'string') return false;
  const lower = url.toLowerCase();
  return lower.includes('.m3u8') || lower.includes('format=m3u8');
}

export {
  HlsStream,
  HlsVariant,
  HlsSegment,
  parseHls,
  downloadHls,
  downloadMediaSegments,
  resolveAudioRendition,
  isHlsUrl,
  parsePlaylistText,
  toAbsoluteUrl
};
