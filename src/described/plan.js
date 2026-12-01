/**
 * Where every voice clip and every held frame goes.
 *
 * A cue is {start, pause, seconds, ...}: `pause: false` speaks over the programme
 * from `start`; `pause: true` holds the frame shown at `start` while it speaks.
 * Two clocks: the programme's (source) and the file's (output). A hold of H
 * seconds at C moves everything after C by H.
 *
 * Rules:
 *  - a hold is `lead` + speech + `tail`, rounded up to whole `quantum`s (the frame duration when
 *    it is known, so a constant frame rate stays on its grid; else 10 ms);
 *  - cues that pause within `merge` seconds of each other share a hold, `between` apart;
 *  - clips never overlap: one that would start while another speaks waits `spacing` after it;
 *  - a clip still speaking when a hold begins keeps speaking into it, and the hold's own
 *    clip waits for it (the hold grows).
 *
 * @module described/plan
 */
export const PLAN_DEFAULTS = {
  lead: 0.25,     // frame held -> voice
  tail: 0.35,     // voice -> the programme resumes
  between: 0.4,   // two descriptions in one hold
  spacing: 0.15,  // two clips over the programme
  merge: 0.02,
  quantum: 0.01,
};

/**
 * @param {Array<{start: number, pause: boolean, seconds: number}>} cues seconds: the clip's length
 * @param {{duration: number, holds?: boolean}} o duration: the programme's, seconds. holds: false keeps
 *   the programme's timing (described and dual-audio files) and leaves the pausing cues out.
 * @returns {{voices: Array<{cue, at: number}>, holds: Array<{at: number, seconds: number}>, omitted: Array<{cue, reason: string}>,
 *   moved: Array<{cue, by: number}>, added: number, toOutput: (t: number) => number}}
 */
export function planCues(cues, { duration, holds: allowHolds = true, ...opts }) {
  const P = { ...PLAN_DEFAULTS, ...opts };
  const up = (s) => Math.ceil(s / P.quantum - 1e-6) * P.quantum;
  const voices = [], holds = [], omitted = [], moved = [];
  const list = cues.map((cue, i) => ({ cue, i })).sort((a, b) => a.cue.start - b.cue.start || a.i - b.i).map((x) => x.cue);
  let shift = 0;          // seconds held so far
  let speechEnd = -Infinity; // output clock
  let hold = null;        // the hold just made
  for (const cue of list) {
    if (!Number.isFinite(cue.start) || cue.start < 0 || !(cue.seconds > 0)) { omitted.push({ cue, reason: 'invalid' }); continue; }
    if (cue.pause) {
      if (!allowHolds) { omitted.push({ cue, reason: 'needs_pause' }); continue; }
      const at = Math.min(cue.start, duration);
      if (hold && at - hold.at <= P.merge) {
        const start = speechEnd + P.between;
        const grown = up(start + cue.seconds + P.tail - hold.out) - hold.seconds;
        hold.seconds += grown;
        hold.cues++;
        shift += grown;
        voices.push({ cue, at: start });
        speechEnd = start + cue.seconds;
        continue;
      }
      const out = at + shift;
      const start = Math.max(out + P.lead, speechEnd + P.between);
      hold = { at, out, seconds: up(start + cue.seconds + P.tail - out), cues: 1 };
      holds.push(hold);
      shift += hold.seconds;
      voices.push({ cue, at: start });
      speechEnd = start + cue.seconds;
      continue;
    }
    if (cue.start >= duration) { omitted.push({ cue, reason: 'after_end' }); continue; }
    const want = cue.start + shift;
    const at = Math.max(want, speechEnd + P.spacing);
    if (at - want > 0.005) moved.push({ cue, by: at - want });
    voices.push({ cue, at });
    speechEnd = at + cue.seconds;
  }
  const toOutput = (t) => holds.reduce((s, h) => (h.at <= t ? s + h.seconds : s), t);
  return { voices, holds, omitted, moved, added: shift, speechEnd, toOutput };
}
