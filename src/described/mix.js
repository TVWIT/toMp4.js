/**
 * Streaming mixer: programme in, described soundtrack out, a block at a time.
 * The programme is ducked under the clips that play over it, cut (with short
 * fades) where the picture is held, and the sum is peak limited.
 *
 * @module described/mix
 */
export const MIX_DEFAULTS = {
  duck: 0.35,       // programme level under a clip
  duckDown: 0.15,   // seconds, finished when the clip starts
  duckUp: 0.3,      // seconds, after it ends
  fade: 0.02,       // at each cut and resume
  ceilingDb: -2,    // limiter ceiling (room for the encoder's overshoot)
};

/**
 * Peak limiter with look-ahead, all channels linked. Below the ceiling the audio
 * passes unchanged (bit for bit). Latency is compensated: what goes in at sample
 * n comes out at sample n.
 */
export class Limiter {
  constructor(channels, sampleRate, ceilingDb = MIX_DEFAULTS.ceilingDb) {
    this.ceiling = 10 ** (ceilingDb / 20);
    this.look = Math.max(16, Math.round(sampleRate * 0.005));
    this.release = 1 - Math.exp(-1 / (sampleRate * 0.08));
    this.channels = channels;
    this.hold = Array.from({ length: channels }, () => new Float32Array(this.look)); // delay line
    this.smooth = new Float32Array(this.look).fill(1); // box filter ring
    this.sum = this.look;
    this.env = 1;
    this.pos = 0;
    this.primed = 0;
    this.active = 0;    // samples until the limiter is idle again, counted from the last one over the ceiling
    this.minGain = 1;
    // sliding minimum over the look-ahead (monotonic queue of [index, gain])
    this.qi = new Float64Array(this.look + 2);
    this.qg = new Float32Array(this.look + 2);
    this.qh = 0; this.qn = 0;
    this.n = 0;
  }

  /** @param {Float32Array[]} block planar, changed in place. Returns planar output (the first blocks are shorter). */
  push(block) {
    const n = block[0].length, L = this.look;
    let peak = 0;
    for (const c of block) for (let i = 0; i < n; i++) { const a = c[i] < 0 ? -c[i] : c[i]; if (a > peak) peak = a; }
    const out = block.map(() => new Float32Array(n));
    if (peak <= this.ceiling && this.active <= 0) {
      // idle: a plain delay
      for (let c = 0; c < block.length; c++) {
        const line = this.hold[c];
        if (n >= L) {
          const tail = line.slice(this.pos);
          out[c].set(tail, 0);
          out[c].set(line.subarray(0, this.pos), L - this.pos);
          out[c].set(block[c].subarray(0, n - L), L);
          line.set(block[c].subarray(n - L));
        } else {
          for (let i = 0; i < n; i++) { const p = (this.pos + i) % L; out[c][i] = line[p]; line[p] = block[c][i]; }
        }
      }
      this.pos = n >= L ? 0 : (this.pos + n) % L;
      this.n += n;
    } else {
      const cap = this.qi.length;
      for (let i = 0; i < n; i++) {
        let a = 0;
        for (const c of block) { const x = c[i] < 0 ? -c[i] : c[i]; if (x > a) a = x; }
        const g = a > this.ceiling ? this.ceiling / a : 1;
        if (g < 1) this.active = L * 3 + Math.round(8 / this.release); else this.active--;
        while (this.qn && this.qg[(this.qh + this.qn - 1) % cap] >= g) this.qn--;
        const w = (this.qh + this.qn) % cap;
        this.qi[w] = this.n; this.qg[w] = g; this.qn++;
        while (this.qi[this.qh] < this.n - L) { this.qh = (this.qh + 1) % cap; this.qn--; }
        const m = this.qg[this.qh];
        this.env = m < this.env ? m : this.env + (m - this.env) * this.release;
        const s = this.n % L;
        this.sum += this.env - this.smooth[s];
        this.smooth[s] = this.env;
        const gain = Math.min(1, this.sum / L);
        if (gain < this.minGain) this.minGain = gain;
        const p = this.pos;
        for (let c = 0; c < block.length; c++) {
          out[c][i] = this.hold[c][p] * gain;
          this.hold[c][p] = block[c][i];
        }
        this.pos = p + 1 === L ? 0 : p + 1;
        this.n++;
      }
      if (this.active <= 0) { this.env = 1; this.smooth.fill(1); this.sum = L; this.qn = 0; this.qh = 0; }
    }
    if (this.primed < L) { // drop the delay
      const skip = Math.min(n, L - this.primed);
      this.primed += skip;
      return out.map((c) => c.subarray(skip));
    }
    return out;
  }

  flush() { return this.push(Array.from({ length: this.channels }, () => new Float32Array(this.look))); }
}

/** Fold N planar channels to 1 or 2 (ITU-R BS.775 for 5.1). */
export function toChannels(ch, want) {
  if (ch.length === want) return ch;
  const n = ch[0].length;
  if (want === 1) {
    const [l, r] = toChannels(ch, 2);
    const o = new Float32Array(n);
    for (let i = 0; i < n; i++) o[i] = (l[i] + r[i]) / 2;
    return [o];
  }
  if (ch.length === 1) return [ch[0], ch[0].slice()];
  const l = ch[0].slice(), r = ch[1].slice(); // L R C (LFE) Ls Rs
  const k = Math.SQRT1_2;
  const c = ch[2], ls = ch[ch.length >= 6 ? 4 : 3], rs = ch[ch.length >= 6 ? 5 : 4];
  for (let i = 0; i < n; i++) {
    if (c) { l[i] += k * c[i]; r[i] += k * c[i]; }
    if (ls) l[i] += k * ls[i];
    if (rs) r[i] += k * rs[i];
  }
  return [l, r];
}

export class Mixer {
  /**
   * @param {object} o
   * @param {number} o.sampleRate
   * @param {number} o.channels
   * @param {Array<{at: number, seconds: number}>} o.holds source clock, seconds
   * @param {Array<{at: number, seconds: number, load: () => Promise<Float32Array>}>} o.voices output clock,
   *   seconds, in order. load gives mono PCM at sampleRate; it is called shortly before it is needed.
   */
  constructor(o) {
    Object.assign(this, MIX_DEFAULTS, o);
    const R = this.sampleRate;
    let held = 0; // rounded on the running total, so many holds cannot add up a drift
    this.holds = o.holds.map((h) => {
      const n = Math.round((held + h.seconds) * R) - Math.round(held * R);
      held += h.seconds;
      return { at: Math.round(h.at * R), n };
    });
    this.voices = o.voices.map((v) => ({ ...v, start: Math.round(v.at * R), n: Math.ceil(v.seconds * R), pcm: null, pending: null }));
    this.srcPos = 0;
    this.outPos = 0;
    this._h = 0;
    this._v = 0;
    this.limiter = new Limiter(this.channels, R, this.ceilingDb);
    this._fade = Math.max(1, Math.round(this.fade * R));
  }

  /** Programme samples are cut at `hold.at`: fade out before it, in after it. */
  _fadeCuts(block, pos) {
    const n = block[0].length, F = this._fade;
    for (const h of this.holds) {
      if (h.at - F >= pos + n) break;
      if (h.at + F <= pos) continue;
      for (let i = Math.max(0, h.at - F - pos); i < Math.min(n, h.at + F - pos); i++) {
        const k = pos + i - h.at;
        const g = k < 0 ? 0.5 + 0.5 * Math.cos(Math.PI * (k + F + 1) / F) : 0.5 - 0.5 * Math.cos(Math.PI * k / F);
        for (const c of block) c[i] *= g;
      }
    }
  }

  /** Duck and add voices to a block at output position `pos` (in place). */
  async _voices(block, pos, programme) {
    const n = block[0].length, R = this.sampleRate;
    const down = Math.round(this.duckDown * R), up = Math.round(this.duckUp * R);
    while (this._v < this.voices.length && this.voices[this._v].start + this.voices[this._v].n + up <= pos) {
      this.voices[this._v].pcm = null;
      this.voices[this._v].pending = null;
      this._v++;
    }
    let gain = null;
    for (let k = this._v; k < this.voices.length; k++) {
      const v = this.voices[k];
      if (v.start - down >= pos + n + 8 * R) break;
      if (!v.pcm && !v.pending) { v.pending = v.load(); v.pending.catch(() => {}); }
      if (v.start - down >= pos + n) continue;
      if (programme) {
        gain ||= new Float32Array(n).fill(1);
        const a = v.start - down, b = v.start, c = v.start + v.n, d = c + up;
        for (let i = Math.max(0, a - pos); i < Math.min(n, d - pos); i++) {
          const t = pos + i;
          const w = t < b ? (t - a) / down : t < c ? 1 : (d - t) / up;
          const g = 1 - (1 - this.duck) * (0.5 - 0.5 * Math.cos(Math.PI * w));
          if (g < gain[i]) gain[i] = g;
        }
      }
    }
    if (gain) for (const c of block) for (let i = 0; i < n; i++) c[i] *= gain[i];
    for (let k = this._v; k < this.voices.length; k++) {
      const v = this.voices[k];
      if (v.start >= pos + n) break;
      if (!v.pcm) v.pcm = await v.pending;
      const from = Math.max(0, v.start - pos), to = Math.min(n, v.start + v.pcm.length - pos);
      for (let i = from; i < to; i++) { const x = v.pcm[pos + i - v.start]; for (const c of block) c[i] += x; }
    }
  }

  async _emit(block, programme, out) {
    if (!block[0].length) return;
    await this._voices(block, this.outPos, programme);
    this.outPos += block[0].length;
    const done = this.limiter.push(block);
    if (done[0].length) out.push(done);
  }

  async _hold(n, out) {
    const step = this.sampleRate;
    for (let left = n; left > 0; left -= step) {
      const k = Math.min(step, left);
      await this._emit(Array.from({ length: this.channels }, () => new Float32Array(k)), false, out);
    }
  }

  /** @param {Float32Array[]} block programme, planar (changed in place). @returns {Promise<Float32Array[][]>} output blocks */
  async push(block) {
    const out = [];
    const n = block[0].length;
    this._fadeCuts(block, this.srcPos);
    let cut = 0;
    while (this._h < this.holds.length && this.holds[this._h].at < this.srcPos + n) {
      const h = this.holds[this._h++];
      const k = Math.max(cut, h.at - this.srcPos);
      await this._emit(block.map((c) => c.subarray(cut, k)), true, out);
      cut = k;
      await this._hold(h.n, out);
    }
    await this._emit(block.map((c) => c.subarray(cut)), true, out);
    this.srcPos += n;
    return out;
  }

  /** The programme ended: the holds at its end, and what the limiter still has. */
  async finish() {
    const out = [];
    while (this._h < this.holds.length) await this._hold(this.holds[this._h++].n, out);
    out.push(this.limiter.flush());
    return out;
  }
}

/** Integrated loudness in LUFS (ITU-R BS.1770-4: K-weighting, gated), -70 for silence. */
export function loudness(channels, sampleRate) {
  const step = Math.round(sampleRate * 0.1), n = channels[0].length;
  const blocks = new Float64Array(Math.floor(n / step));
  const f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  const K = Math.tan(Math.PI * f0 / sampleRate), Vh = 10 ** (G / 20), Vb = Vh ** 0.4996667741545416, a0 = 1 + K / Q + K * K;
  const s1 = { b: [(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0], a: [2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0] };
  const f1 = 38.13547087602444, Q1 = 0.5003270373238773, K1 = Math.tan(Math.PI * f1 / sampleRate), d1 = 1 + K1 / Q1 + K1 * K1;
  const s2 = { b: [1, -2, 1], a: [2 * (K1 * K1 - 1) / d1, (1 - K1 / Q1 + K1 * K1) / d1] };
  for (const ch of channels) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
    for (let b = 0; b < blocks.length; b++) {
      let e = 0;
      for (let i = b * step; i < (b + 1) * step; i++) {
        const x = ch[i];
        const y = s1.b[0] * x + s1.b[1] * x1 + s1.b[2] * x2 - s1.a[0] * y1 - s1.a[1] * y2;
        const z = y + s2.b[1] * y1 + s2.b[2] * y2 - s2.a[0] * z1 - s2.a[1] * z2;
        x2 = x1; x1 = x; y2 = y1; y1 = y; z2 = z1; z1 = z;
        e += z * z;
      }
      blocks[b] += e / step;
    }
  }
  const win = [];
  for (let i = 0; i + 4 <= blocks.length; i++) win.push((blocks[i] + blocks[i + 1] + blocks[i + 2] + blocks[i + 3]) / 4);
  if (!win.length && blocks.length) win.push(blocks.reduce((a, b) => a + b, 0) / blocks.length);
  const lufs = (p) => -0.691 + 10 * Math.log10(p);
  const mean = (l) => l.reduce((a, b) => a + b, 0) / l.length;
  const g1 = win.filter((p) => p > 0 && lufs(p) > -70);
  if (!g1.length) return -70;
  const gate = lufs(mean(g1)) - 10;
  return lufs(mean(g1.filter((p) => lufs(p) > gate)));
}
