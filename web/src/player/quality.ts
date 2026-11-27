// Which bytes a player plays of a version (lib/types.ts MediaInfo `url`, `copies`): the original, or a light copy when
// the connection doesn't carry it. The choice is Auto, Original or one copy, kept per browser — the connection belongs
// to the place, not to the account. This file is the part without a browser: what the ladder is, which rung a choice
// means, how Auto starts and when it steps down, and how a line's speed is told from what a <video> received
// (useQuality.ts feeds it the element's events). Frames and timecodes are the same on every rung: a copy keeps each
// frame at its own time, and what is made from a frame reads the version's own bytes on the server.
//
// Auto:
// - opening a version, it starts on the heaviest rung a recent estimate says fits with room to spare (MARGIN); with
//   no estimate, or weights the server couldn't say, on the original as before;
// - playing, a stall that no seek caused steps down one rung — at once when the estimate already says the rung is
//   too heavy, else on the second stall within STALL_WINDOW_MS;
// - it never steps up while a version is open (no flapping): a better estimate counts the next time one opens;
// - when the estimate says the original doesn't fit and the rung it wants isn't made yet, it asks for that rung and
//   every lighter one at once (rungsToAsk), and plays the heaviest that fits as each arrives: one wait, not two;
// - on the lightest rung and still stalling — or told from the start that even it doesn't fit — it loads that rung
//   whole and plays it from memory (wantsWhole; wholeVideo.ts), so playing and scrubbing stop depending on the line.
import type { MediaCopy } from '../../../lib/types.ts';

export type CopyId = MediaCopy['id'];
export type QualityChoice = 'auto' | 'original' | CopyId;
export const CHOICES: readonly QualityChoice[] = ['auto', 'original', 'hd', 'light'];
export const asChoice = (x: unknown): QualityChoice => (CHOICES.includes(x as QualityChoice) ? (x as QualityChoice) : 'auto');

/** One rung of a version's ladder: the original (what `url` plays) or a light copy. */
export interface Rung {
  id: 'original' | CopyId;
  /** Null: a copy that isn't there yet (it can be asked for; `making` while it is on its way). */
  url: string | null;
  making?: boolean;
  /** Megabits per second; absent where the server can't say, and for a copy not made yet. */
  mbps?: number;
  /** A copy's frame size. */
  width?: number;
  height?: number;
}

/** What a player knows of one version's sources: MediaInfo, or a review link's answer in the same words. */
export interface Sources {
  url: string | null | undefined;
  mbps?: number;
  copies?: MediaCopy[];
}

/** The version's ladder, heaviest first: the original, then its copies as the server listed them. */
export function ladderOf(m: Sources | null | undefined): Rung[] {
  if (!m?.url) return [];
  return [{ id: 'original', url: m.url, ...(m.mbps !== undefined ? { mbps: m.mbps } : {}) }, ...(m.copies ?? [])];
}

/** A copy's short name: its short side, as people say it ("720p"). */
export const rungLines = (r: Pick<Rung, 'width' | 'height'>): number => Math.min(r.width ?? 0, r.height ?? 0);

/** How much heavier than a rung the line must be for the rung to "fit": bitrates vary along a video, and a seek wants
 * its buffer back quickly. */
export const MARGIN = 1.4;
/** A second stall within this long of the first steps down (a single one may be anything). */
export const STALL_WINDOW_MS = 30_000;
/** An estimate older than this says nothing about the line now. */
export const ESTIMATE_FRESH_MS = 12 * 60 * 60_000;
/** After a measurement taken while the player starved, a faster reading isn't believed for this long: bytes replayed
 * from the browser's cache arrive at any speed. */
export const STARVED_HOLD_MS = 10 * 60_000;

/** What the browser keeps of the line (`vr.quality`): megabits per second, when it was last updated, and when a
 * starved player last measured it. */
export interface Estimate {
  mbps: number;
  at: number;
  starved: number;
}

/** The estimate, if it still says something. */
export const freshEstimate = (e: Estimate | null, now: number): number | null => (e && e.mbps > 0 && now - e.at < ESTIMATE_FRESH_MS ? e.mbps : null);

/** Whether a rung is known not to fit the line (with room to spare). Unknown weights are never "too heavy". */
export const tooHeavy = (r: Rung | undefined, line: number | null): boolean => line !== null && r?.mbps !== undefined && r.mbps * MARGIN > line;

/**
 * Where Auto starts on a ladder: the heaviest rung not known to be too heavy for the line — so the original when
 * nothing is known, and a copy not made yet when everything heavier is too heavy (its weight will be known once it is
 * there). `phone`: a phone starts on its copy, as it always did.
 */
export function startLevel(ladder: readonly Rung[], line: number | null, phone = false): number {
  if (!ladder.length) return 0;
  const floor = phone
    ? Math.max(
        0,
        ladder.findIndex((r) => r.id === 'light'),
      )
    : 0;
  for (let i = floor; i < ladder.length; i++) if (!tooHeavy(ladder[i], line)) return i;
  return ladder.length - 1;
}

/** The rung a choice means on this ladder: Auto's level, the original, or the copy picked — where the version hasn't
 * that copy, the nearest lighter one it has, else the nearest heavier (a 720p version has no "1080p" copy). */
export function wantedLevel(ladder: readonly Rung[], choice: QualityChoice, autoLevel: number): number {
  const last = ladder.length - 1;
  if (last < 0) return 0;
  if (choice === 'auto') return Math.min(Math.max(0, autoLevel), last);
  if (choice === 'original') return 0;
  const at = ladder.findIndex((r) => r.id === choice);
  if (at >= 0) return at;
  // the ladder's order is original · hd · light: a missing `hd` falls to `light`, a missing `light` back to `hd`
  return choice === 'hd' ? last : Math.min(1, last);
}

/** What plays now for a wanted rung: itself once it is there, meanwhile the nearest heavier one that is (the original
 * always is), else the nearest lighter. -1 when nothing plays. */
export function playingLevel(ladder: readonly Rung[], wanted: number): number {
  for (let i = Math.min(wanted, ladder.length - 1); i >= 0; i--) if (ladder[i]?.url) return i;
  for (let i = wanted + 1; i < ladder.length; i++) if (ladder[i]?.url) return i;
  return -1;
}

/**
 * What Auto plays while the rung it wants is still being made: the stand-in `playingLevel` names — unless that one is
 * known to be too heavy for the line as well and something no lighter already plays (`before`, the level that played
 * until now): hopping to it would reload the video for nothing, a moment before the wanted rung arrives.
 */
export function steadyLevel(ladder: readonly Rung[], wanted: number, before: number | null, line: number | null): number {
  const standIn = playingLevel(ladder, wanted);
  if (standIn < 0 || standIn === wanted || before === null || before === standIn) return standIn;
  return before < standIn && ladder[before]?.url && tooHeavy(ladder[standIn], line) ? before : standIn;
}

/** Auto while a version is open: the rung it wants, when the player last stalled without stepping down, and whether
 * it stalled with nothing lighter left to step to (`whole`: the lightest rung is then loaded whole). */
export interface AutoState {
  level: number;
  stalledAt: number | null;
  whole?: boolean;
}

/** A stall no seek caused, on the rung at `playing`: step down — on the lightest rung, load it whole —, or remember it
 * (see the file's head). */
export function afterStall(state: AutoState, ladder: readonly Rung[], playing: number, line: number | null, now: number): AutoState {
  const second = state.stalledAt !== null && now - state.stalledAt <= STALL_WINDOW_MS;
  if (!tooHeavy(ladder[playing], line) && !second) return { ...state, stalledAt: now };
  if (state.level < ladder.length - 1) return { ...state, level: state.level + 1, stalledAt: null };
  return state.whole ? state : { ...state, stalledAt: null, whole: true };
}

/**
 * The rungs to ask the server to make, for a wanted one that isn't there: itself — and, when Auto wants it because
 * the line doesn't carry the original, every lighter one that isn't there either. A copy's weight is known only once it
 * is made, so the wanted one may turn out too heavy as well; asked for together, the lighter one is there by then
 * instead of a second wait. Never a rung that is there or on its way.
 */
export function rungsToAsk(ladder: readonly Rung[], wanted: number, auto: boolean, line: number | null): number[] {
  if (!ladder[wanted] || ladder[wanted].url) return [];
  const to = auto && tooHeavy(ladder[0], line) ? ladder.length - 1 : wanted;
  const out: number[] = [];
  for (let i = wanted; i <= to; i++) {
    const r = ladder[i] as Rung;
    if (r.id !== 'original' && !r.url && !r.making) out.push(i);
  }
  return out;
}

/** The most a video loaded whole may weigh: it is held in the browser's memory. A phone has less of it. */
export const WHOLE_MAX_BYTES = { computer: 256e6, phone: 128e6 };

/**
 * The rung Auto loads whole instead of streaming it, or null: the lightest one, when it is what Auto wants, it is
 * there, and either it stalled with nothing lighter left (`auto.whole`) or the line is known to carry less than it
 * weighs (no margin here: a line that carries it barely still plays it, and a whole load keeps the person waiting).
 * Not one known to weigh more than `cap` bytes (its megabits × the version's seconds): that one streams as before.
 */
export function wantsWhole(ladder: readonly Rung[], wanted: number, auto: AutoState, line: number | null, seconds: number, cap: number): Rung | null {
  const last = ladder.length - 1;
  const r = ladder[last];
  if (!r?.url || wanted !== last) return null;
  if (!auto.whole && !(line !== null && r.mbps !== undefined && r.mbps > line)) return null;
  if (r.mbps !== undefined && seconds > 0 && ((r.mbps * 1e6) / 8) * seconds > cap) return null;
  return r;
}

// ---------------------------------------------------------------- the line's speed

/** One look at a loading <video>: when, how many seconds of media it holds in all, and whether it was starved then —
 * playing (or trying to) with next to nothing ahead of the playhead, so the browser fetched as fast as the line gave. */
export interface Sample {
  t: number;
  buffered: number;
  starved: boolean;
}
/** A reading: megabits per second. `firm`: measured while starved throughout, so it is the line's speed; otherwise a
 * floor — the browser may have paced itself (it stops fetching once it holds enough). */
export interface Reading {
  mbps: number;
  firm: boolean;
}

/** Looks further apart than this belong to different stretches of loading. */
const GAP_MS = 1200;
/** How far back a reading looks. */
const WINDOW_MS = 6000;
/** A firm reading needs this long a starved stretch; a floor is taken from less (a short file loads in a moment). */
const FIRM_MS = 1500;
const FLOOR_MS = 300;

/**
 * Tells a line's speed from how fast a <video>'s buffered seconds grow, times the megabits a second of this source
 * weighs. Fed a look at every `progress` (and at `loadstart`: nothing held yet).
 */
export function createMeter(): { push(s: Sample, sourceMbps: number | undefined): Reading | null; reset(): void } {
  let run: Sample[] = [];
  return {
    reset() {
      run = [];
    },
    push(s, sourceMbps) {
      const last = run.at(-1);
      // a pause in loading, or less held than before (the browser let go of some, another source): a new stretch
      if (last && (s.t - last.t > GAP_MS || s.buffered < last.buffered || s.t <= last.t)) run = [];
      run.push(s);
      while (run.length > 2 && s.t - (run[0] as Sample).t > WINDOW_MS) run.shift();
      if (!sourceMbps || run.length < 2) return null;
      const rate = (from: Sample): number => (((s.buffered - from.buffered) * 1000) / (s.t - from.t)) * sourceMbps;
      // the longest stretch up to now in which every look was starved
      let i = run.length - 1;
      while (i > 0 && (run[i] as Sample).starved && (run[i - 1] as Sample).starved) i--;
      const since = run[i] as Sample;
      if (s.starved && s.t - since.t >= FIRM_MS && s.buffered > since.buffered) return { mbps: rate(since), firm: true };
      const first = run[0] as Sample;
      if (s.t - first.t >= FLOOR_MS && s.buffered > first.buffered) return { mbps: rate(first), firm: false };
      return null;
    },
  };
}

/** The estimate after a reading: a firm one is taken as it is; a floor only raises it, and not for a while after a
 * starved player measured less. Null: nothing changes. */
export function afterReading(e: Estimate | null, r: Reading, now: number): Estimate | null {
  const mbps = Math.round(r.mbps * 100) / 100;
  if (!(mbps > 0) || !Number.isFinite(mbps)) return null;
  if (r.firm) return { mbps, at: now, starved: now };
  if (e && now - e.at < ESTIMATE_FRESH_MS && (mbps <= e.mbps || now - e.starved < STARVED_HOLD_MS)) return null;
  return { mbps, at: now, starved: e?.starved ?? 0 };
}

/** The estimate as it is kept (a JSON string in `vr.quality`), or null for anything else. */
export function parseEstimate(raw: unknown): Estimate | null {
  if (typeof raw !== 'string') return null;
  try {
    const e = JSON.parse(raw) as Partial<Estimate> | null;
    const ok = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;
    return e && ok(e.mbps) && ok(e.at) && ok(e.starved) ? { mbps: e.mbps, at: e.at, starved: e.starved } : null;
  } catch {
    return null;
  }
}
