// The player's quality choice at work (quality.ts has the rules): which rung of the version's ladder plays, Auto's
// level while the version is open, the copies it asks the server to make, and — from the <video> itself — the stalls
// that step Auto down and the line's speed kept for the next version. The choice and the speed live in this browser
// (`vr.quality`, `vr.line`: device keys, lib/signedOut.ts), for the team's player and a review link alike. On a line
// slower than the lightest rung it loads that rung whole (wholeVideo.ts) and hands the player its object URL.
import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from 'react';
import { usePrefs } from '../lib/prefs.ts';
import {
  type AutoState,
  afterReading,
  afterStall,
  asChoice,
  type CopyId,
  createMeter,
  type Estimate,
  freshEstimate,
  ladderOf,
  parseEstimate,
  playingLevel,
  type QualityChoice,
  type Reading,
  type Rung,
  rungsToAsk,
  type Sources,
  startLevel,
  steadyLevel,
  WHOLE_MAX_BYTES,
  wantedLevel,
  wantsWhole,
} from './quality.ts';
import { createProgressStore, forgetWhole, keptWhole, loadWhole } from './wholeVideo.ts';

export const QUALITY_PREFS = 'vr.quality';
export const LINE_KEY = 'vr.line';

function keptLine(): Estimate | null {
  try {
    return parseEstimate(localStorage.getItem(LINE_KEY));
  } catch {
    return null;
  }
}
function keepLine(e: Estimate): void {
  try {
    localStorage.setItem(LINE_KEY, JSON.stringify(e));
  } catch {}
}
/** A reading of the line, from a <video>'s loading or a whole-file fetch: into what the browser keeps, if it says more. */
function noteReading(r: Reading): Estimate | null {
  const next = afterReading(keptLine(), r, Date.now());
  if (next) keepLine(next);
  return next;
}

/** One version a player shows: what identifies it here, what the server said of its sources, and how to ask for a copy. */
export interface QualityTarget {
  key: string;
  sources: Sources | null | undefined;
  ask?: (id: CopyId) => Promise<unknown>;
}

interface Options {
  /** The version on screen. */
  a: QualityTarget;
  /** The other side of a compare: it plays its own copy of the kind A plays. */
  b?: QualityTarget | null;
  /** The server named a phone copy (`phone`, `phoneMedia`): Auto starts on it, as a phone always did. */
  phone?: boolean;
  /** How long the version is, in seconds: what a rung weighs in all (megabits × seconds), for the whole-file cap. */
  seconds?: number;
  /** A phone's layout: less may be held in memory. */
  small?: boolean;
}

export interface Quality {
  choice: QualityChoice;
  setChoice: (c: QualityChoice) => void;
  /** The version's ladder, heaviest first (empty until it can play). */
  ladder: Rung[];
  /** The rung the choice means now, and the one that plays (the same once it is there). */
  wanted: Rung | undefined;
  playing: Rung | undefined;
  /** For usePlayback: what A plays and which kind it is; what B plays. */
  url: string | null | undefined;
  kind: string | undefined;
  bUrl: string | null | undefined;
  /** Which kind B plays (for its own still of the original). */
  bKind: string | undefined;
  /** For usePlayback: the playing rung is being loaded whole, so the element lets go of its stream meanwhile. */
  hold: boolean;
  /** The lightest rung loaded whole, or on its way: `loading` with its progress and a way to stop it (the stream
   * plays on then), `ready` once it plays from memory. Null while the video streams. */
  whole: { state: 'loading' | 'ready'; progress: ReturnType<typeof createProgressStore>; stop: () => void } | null;
  /** For useQualityWatch: where Auto stands, and how a stall moves it. */
  watch: { auto: boolean; autoLevel: number; playingAt: number; setOpen: Dispatch<SetStateAction<Opened>> };
}

/** Auto, per version opened: what the line was said to carry then (lowered by a stall that measured less, never
 * raised), the level it stepped down to, its last stall — and `streams`: loading it whole was stopped or failed. */
interface Opened {
  key: string;
  line: number | null;
  auto: AutoState;
  streams?: boolean;
}

/** Seconds of media the element holds in all, and how many of them lie ahead of the playhead. */
function held(el: HTMLVideoElement): { all: number; ahead: number } {
  let all = 0;
  let ahead = 0;
  const at = el.currentTime;
  for (let i = 0; i < el.buffered.length; i++) {
    const from = el.buffered.start(i);
    const to = el.buffered.end(i);
    all += to - from;
    if (from <= at + 0.05 && at < to) ahead = to - at;
  }
  return { all, ahead };
}
/** Less than this many seconds ahead of a playing video, the browser fetches as fast as the line gives. */
const STARVED_AHEAD = 3;
/** Playback counts as under way once it moved this far since the last seek or start: a wait after that is a stall. */
const UNDER_WAY = 1;

export function useQuality({ a, b = null, phone = false, seconds = 0, small = false }: Options): Quality {
  const [prefs, setPref] = usePrefs(QUALITY_PREFS);
  const choice = asChoice(prefs.choice);
  const setChoice = useCallback((c: QualityChoice) => setPref('choice', c === 'auto' ? undefined : c), [setPref]);

  const opened = (): Opened => ({
    key: a.key,
    line: freshEstimate(keptLine(), Date.now()),
    auto: { level: 0, stalledAt: null },
  });
  const [open, setOpen] = useState(opened);
  const now = open.key === a.key ? open : opened();
  if (now !== open) setOpen(now);

  const ladder = ladderOf(a.sources);
  // never back up while the version is open: the start can only move down as copies' weights become known
  const autoLevel = Math.max(now.auto.level, startLevel(ladder, now.line, phone));
  const wantedAt = wantedLevel(ladder, choice, autoLevel);
  // what plays: the wanted rung once it is there; until then Auto doesn't hop to a stand-in the line can't carry either
  const played = useRef<{ key: string; at: number } | null>(null);
  const before = played.current?.key === a.key ? played.current.at : null;
  const playingAt = choice === 'auto' ? steadyLevel(ladder, wantedAt, before, now.line) : playingLevel(ladder, wantedAt);
  played.current = playingAt >= 0 ? { key: a.key, at: playingAt } : null;
  const wanted = ladder[wantedAt];
  const playing = playingAt >= 0 ? ladder[playingAt] : undefined;

  // B plays its own copy of the kind A wants (a missing one: the nearest it has), by the same rule
  const bLadder = ladderOf(b?.sources);
  const bWantedAt = wantedLevel(bLadder, wanted?.id ?? 'original', 0);
  const bPlaying = bLadder[playingLevel(bLadder, bWantedAt)];

  // A copy the choice wants and the server hasn't made: asked for once per version and copy (the server makes it once
  // whoever asks; its answer, then the review's announcement, bring it here). Auto on a line that doesn't carry the
  // original asks for every lighter rung with it (rungsToAsk): one wait, not one per rung.
  const asked = useRef(new Set<string>());
  const need = (target: QualityTarget | null, rungs: readonly Rung[], which: number[]) => {
    for (const i of which) {
      const rung = rungs[i];
      if (!target?.ask || !rung || rung.id === 'original') continue;
      const k = `${target.key} ${rung.id}`;
      if (asked.current.has(k)) continue;
      asked.current.add(k);
      // refused or unreachable: the heavier rung plays on, and nothing asks in a loop
      target.ask(rung.id).catch(() => {});
    }
  };
  const auto = choice === 'auto';
  const toAsk = rungsToAsk(ladder, wantedAt, auto, now.line);
  const bToAsk = rungsToAsk(bLadder, bWantedAt, auto, now.line);
  const needs = useRef(() => {});
  needs.current = () => {
    need(a, ladder, toAsk);
    need(b, bLadder, bToAsk);
  };
  const needKey = `${a.key} ${toAsk.map((i) => ladder[i]?.id)} ${b?.key} ${bToAsk.map((i) => bLadder[i]?.id)}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: asks again only when what is to ask for changed
  useEffect(() => needs.current(), [needKey]);

  // The lightest rung, whole: Auto's last step, never with a compare open (two videos would be two downloads).
  const wholeRung =
    auto && !b && !now.streams ? wantsWhole(ladder, wantedAt, now.auto, now.line, seconds, WHOLE_MAX_BYTES[small ? 'phone' : 'computer']) : null;
  const wholeFrom = wholeRung?.url ?? null;
  const [progress] = useState(createProgressStore);
  const [got, setGot] = useState<{ from: string; blob: string } | null>(null);
  const cap = WHOLE_MAX_BYTES[small ? 'phone' : 'computer'];
  const key = a.key;
  useEffect(() => {
    if (!wholeFrom) return;
    const there = keptWhole(wholeFrom);
    if (there) return setGot({ from: wholeFrom, blob: there });
    let live = true;
    const load = loadWhole(wholeFrom, { cap, onProgress: (p) => live && progress.set(p), onReading: noteReading });
    load.done.then((blob) => {
      if (!live) return;
      progress.set(null);
      if (blob) setGot({ from: wholeFrom, blob });
      // refused by another origin, broken off, or too big after all: it streams, and isn't tried again while open
      else setOpen((o) => (o.key === key ? { ...o, streams: true } : o));
    });
    // another version, another choice, the player gone: the fetch ends with it
    return () => {
      live = false;
      load.stop();
      progress.set(null);
    };
  }, [wholeFrom, cap, key, progress]);
  // the player is gone: what was held in memory for it goes too
  useEffect(() => forgetWhole, []);
  const blob = wholeFrom && got?.from === wholeFrom ? got.blob : null;
  const stopWhole = useCallback(() => setOpen((o) => ({ ...o, streams: true })), []);

  return {
    choice,
    setChoice,
    ladder,
    wanted,
    playing,
    url: wholeFrom ? blob : playing ? playing.url : a.sources?.url,
    kind: playing?.id,
    bUrl: bPlaying ? bPlaying.url : b?.sources?.url,
    bKind: bPlaying?.id,
    hold: !!wholeFrom && !blob,
    whole: wholeFrom ? { state: blob ? 'ready' : 'loading', progress, stop: stopWhole } : null,
    watch: { auto, autoLevel, playingAt, setOpen },
  };
}

/**
 * Watches the element that plays (usePlayback's `video`): every look at its loading feeds the line's speed, and a
 * wait once playback was under way — not the wait a seek or a start brings — is a stall for Auto.
 */
export function useQualityWatch(q: Quality, el: HTMLVideoElement | null): void {
  const state = useRef(q);
  state.current = q;
  const src = q.url;
  // biome-ignore lint/correctness/useExhaustiveDependencies: one watch per element and source; the rest is read when an event comes
  useEffect(() => {
    if (!el) return;
    const meter = createMeter();
    let from: number | null = null;
    let underWay = false;
    const fresh = () => {
      from = null;
      underWay = false;
    };
    const look = () => {
      const { all, ahead } = held(el);
      const starved = !el.paused && !el.ended && (el.readyState < 3 || ahead < STARVED_AHEAD);
      // the weight is the playing rung's only while the element plays that rung's bytes (the scrub copy takes the
      // original's place at the next pause: until then its weight isn't this source's)
      const rung = state.current.playing;
      const mine = !!rung?.url && new URL(rung.url, location.href).href === el.currentSrc;
      const reading = meter.push({ t: performance.now(), buffered: all, starved }, mine ? rung?.mbps : undefined);
      if (reading) noteReading(reading);
    };
    const onLoadStart = () => {
      meter.reset();
      fresh();
      look();
    };
    const onTime = () => {
      if (el.paused || el.seeking) return;
      if (from === null) from = el.currentTime;
      else if (Math.abs(el.currentTime - from) >= UNDER_WAY) underWay = true;
    };
    const onWaiting = () => {
      look();
      const cur = state.current;
      const watch = cur.watch;
      if (!watch.auto || el.paused || el.seeking || !underWay) return;
      fresh();
      const at = Date.now();
      const line = freshEstimate(keptLine(), at);
      watch.setOpen((o) => {
        const auto = afterStall({ ...o.auto, level: Math.max(o.auto.level, watch.autoLevel) }, cur.ladder, watch.playingAt, line, at);
        // what the stall measured counts from here on, if it is less than was known when the version opened: the rungs
        // that arrive are weighed against it (never more: Auto doesn't step back up)
        const lower = line !== null && (o.line === null || line < o.line) ? line : o.line;
        return auto.level === o.auto.level && auto.stalledAt === o.auto.stalledAt && !!auto.whole === !!o.auto.whole && lower === o.line
          ? o
          : { ...o, auto, line: lower };
      });
    };
    const on: [string, () => void][] = [
      ['loadstart', onLoadStart],
      ['emptied', onLoadStart],
      ['progress', look],
      ['waiting', onWaiting],
      ['seeking', fresh],
      ['play', fresh],
      ['timeupdate', onTime],
    ];
    for (const [type, fn] of on) el.addEventListener(type, fn);
    return () => {
      for (const [type, fn] of on) el.removeEventListener(type, fn);
    };
  }, [el, src]);
}
