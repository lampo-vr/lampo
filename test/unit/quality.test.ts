// The player's quality choice, the part without a browser (web/src/player/quality.ts): which rung a choice means on a
// version's ladder, what plays while a copy is still being made, where Auto starts from a line's estimate and when a
// stall steps it down (never up), and how the line's speed is told from what a <video> received — a starved player's
// reading is the line's, anything else only a floor.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type AutoState,
  afterReading,
  afterStall,
  asChoice,
  createMeter,
  ESTIMATE_FRESH_MS,
  type Estimate,
  freshEstimate,
  ladderOf,
  MARGIN,
  parseEstimate,
  playingLevel,
  type Rung,
  rungsToAsk,
  STALL_WINDOW_MS,
  STARVED_HOLD_MS,
  startLevel,
  steadyLevel,
  WHOLE_MAX_BYTES,
  wantedLevel,
  wantsWhole,
} from '../../web/src/player/quality.ts';

const copy = (id: 'hd' | 'light', mbps: number | null, there = true): Rung => ({
  id,
  url: there ? `/media/x/v1?${id}` : null,
  width: id === 'hd' ? 1920 : 1280,
  height: id === 'hd' ? 1080 : 720,
  ...(mbps !== null ? { mbps } : {}),
});
const ladder = (...copies: Rung[]): Rung[] => ladderOf({ url: '/media/x/v1', mbps: 30, copies: copies as never });
const full = ladder(copy('hd', 9), copy('light', 3));
const ids = (l: Rung[]) => l.map((r) => r.id);

test('the ladder is the original, then the copies as the server listed them; nothing while the version can’t play', () => {
  assert.deepEqual(ids(full), ['original', 'hd', 'light']);
  assert.equal(full[0]?.mbps, 30);
  assert.deepEqual(ladderOf({ url: null, copies: [] }), []);
  assert.deepEqual(ladderOf(undefined), []);
  assert.deepEqual(ids(ladderOf({ url: '/m' })), ['original']);
  assert.equal(asChoice('hd'), 'hd');
  assert.equal(asChoice('4k'), 'auto');
  assert.equal(asChoice(undefined), 'auto');
});

test('a choice means a rung; a version without that copy plays the nearest it has', () => {
  assert.equal(wantedLevel(full, 'original', 2), 0);
  assert.equal(wantedLevel(full, 'hd', 0), 1);
  assert.equal(wantedLevel(full, 'light', 0), 2);
  assert.equal(wantedLevel(full, 'auto', 2), 2, 'Auto is where Auto stands');
  assert.equal(wantedLevel(full, 'auto', 9), 2, 'never past the ladder');
  const only720 = ladder(copy('light', 3));
  assert.equal(ids(only720)[wantedLevel(only720, 'hd', 0)], 'light', 'no 1080p copy of a 720p version: its light one');
  const onlyHd = ladder(copy('hd', 9));
  assert.equal(ids(onlyHd)[wantedLevel(onlyHd, 'light', 0)], 'hd', 'no light copy: the nearest heavier');
  const none = ladder();
  assert.equal(wantedLevel(none, 'light', 3), 0, 'no copies: the original');
  assert.equal(wantedLevel([], 'light', 3), 0);
});

test('while a wanted copy is being made, the nearest heavier one that is there plays', () => {
  const making = ladder(copy('hd', 9), copy('light', null, false));
  assert.equal(playingLevel(making, 2), 1, 'light on its way: hd meanwhile');
  const both = ladder(copy('hd', null, false), copy('light', null, false));
  assert.equal(playingLevel(both, 2), 0, 'nothing made yet: the original');
  assert.equal(playingLevel(full, 2), 2);
  assert.equal(playingLevel([], 0), -1);
});

test('while the wanted rung is being made, Auto doesn’t hop to a stand-in the line can’t carry either', () => {
  const lightMaking = ladder(copy('hd', 9), copy('light', null, false));
  // the original plays, light is wanted, hd just arrived: on a 5 Mbit/s line hd (9) is no better — stay
  assert.equal(steadyLevel(lightMaking, 2, 0, 5), 0);
  // a line that carries hd, or nothing known of it: hd is the stand-in
  assert.equal(steadyLevel(lightMaking, 2, 0, 20), 1);
  assert.equal(steadyLevel(lightMaking, 2, 0, null), 1);
  // hd already plays: it plays on; nothing played yet (the version just opened): the stand-in
  assert.equal(steadyLevel(lightMaking, 2, 1, 5), 1);
  assert.equal(steadyLevel(lightMaking, 2, null, 5), 1);
  // the wanted rung is there: that one, whatever played
  assert.equal(steadyLevel(full, 2, 0, 1), 2);
  assert.equal(steadyLevel([], 0, null, 1), -1);
});

test('Auto starts on the heaviest rung not known to be too heavy; with nothing known, on the original', () => {
  assert.equal(startLevel(full, null), 0, 'no estimate: as before');
  assert.equal(startLevel(full, 30 * MARGIN), 0, 'fits with room to spare');
  assert.equal(startLevel(full, 30 * MARGIN - 0.1), 1, 'the original has no room to spare: hd');
  assert.equal(startLevel(full, 10), 2, 'hd needs more than 10: light');
  assert.equal(startLevel(full, 1), 2, 'nothing fits: the lightest there is');
  // a copy not made yet has no weight: it is where Auto goes when everything heavier is too heavy
  const unmade = ladder(copy('hd', null, false), copy('light', null, false));
  assert.equal(startLevel(unmade, 10), 1);
  // a store that says no weights: stalls alone decide
  const unknown = ladderOf({ url: '/m', copies: [copy('hd', null), copy('light', null)] as never });
  assert.equal(startLevel(unknown, 1), 0);
  // a phone starts on its copy, whatever the line
  assert.equal(startLevel(full, null, true), 2);
  assert.equal(startLevel(ladder(copy('hd', 9)), null, true), 0, 'a phone whose version has no phone copy');
});

test('a stall steps down at once when the estimate says the rung is too heavy, else on the second within the window; never up', () => {
  const t0 = 1_000_000;
  const start: AutoState = { level: 0, stalledAt: null };
  assert.deepEqual(afterStall(start, full, 0, 20, t0), { level: 1, stalledAt: null }, '30 Mbit/s on a 20 Mbit/s line');
  const first = afterStall(start, full, 0, null, t0);
  assert.deepEqual(first, { level: 0, stalledAt: t0 }, 'one stall with nothing known: remembered');
  assert.deepEqual(afterStall(first, full, 0, null, t0 + STALL_WINDOW_MS), { level: 1, stalledAt: null }, 'a second in time');
  assert.deepEqual(afterStall(first, full, 0, null, t0 + STALL_WINDOW_MS + 1), { level: 0, stalledAt: t0 + STALL_WINDOW_MS + 1 }, 'too late: a first again');
  assert.deepEqual(afterStall(first, full, 0, 500, t0 + 5), { level: 1, stalledAt: null }, 'a line that seems fast and stalls twice all the same');
  // nothing lighter to go to: the lightest rung is loaded whole — once, and a single stall with nothing known isn't it
  const lowest: AutoState = { level: 2, stalledAt: null };
  const whole = afterStall(lowest, full, 2, 1, t0);
  assert.deepEqual(whole, { level: 2, stalledAt: null, whole: true });
  assert.equal(afterStall(whole, full, 2, 1, t0 + 5), whole, 'already loading whole: nothing more to do');
  assert.deepEqual(afterStall(lowest, full, 2, null, t0), { level: 2, stalledAt: t0 }, 'one stall, nothing known: remembered');
  assert.deepEqual(afterStall({ level: 2, stalledAt: t0 }, full, 2, null, t0 + 1000), { level: 2, stalledAt: null, whole: true }, 'the second');
  // whatever happens, the level never falls
  let s = start;
  for (let i = 0; i < 10; i++) {
    const next = afterStall(s, full, Math.min(s.level, 2), i % 2 ? 1 : null, t0 + i * 1000);
    assert.ok(next.level >= s.level);
    s = next;
  }
  assert.equal(s.level, 2);
});

test('Auto asks for every rung it may need at once: the wanted one and, on a line too slow for the original, the lighter ones', () => {
  const none = ladder(copy('hd', null, false), copy('light', null, false));
  const at = (l: Rung[], which: number[]) => which.map((i) => l[i]?.id);
  // the line doesn't carry the original (30 Mbit/s): hd is wanted, and light is asked for with it
  assert.deepEqual(at(none, rungsToAsk(none, 1, true, 10)), ['hd', 'light']);
  // no estimate, or one that carries the original: only what is wanted (a stall stepped down, a 720p version)
  assert.deepEqual(at(none, rungsToAsk(none, 1, true, null)), ['hd']);
  assert.deepEqual(at(none, rungsToAsk(none, 1, true, 500)), ['hd']);
  // a person's own pick is that copy alone
  assert.deepEqual(at(none, rungsToAsk(none, 1, false, 10)), ['hd']);
  assert.deepEqual(at(none, rungsToAsk(none, 2, false, 10)), ['light']);
  // never one that is there or on its way; the wanted one on its way still brings the lighter one
  const hdMaking = ladder({ ...copy('hd', null, false), making: true }, copy('light', null, false));
  assert.deepEqual(at(hdMaking, rungsToAsk(hdMaking, 1, true, 10)), ['light']);
  const lightThere = ladder(copy('hd', null, false), copy('light', 3));
  assert.deepEqual(at(lightThere, rungsToAsk(lightThere, 1, true, 10)), ['hd']);
  // what is wanted is there: nothing to ask, whatever is missing below it
  const hdThere = ladder(copy('hd', 9), copy('light', null, false));
  assert.deepEqual(rungsToAsk(hdThere, 1, true, 10), []);
  assert.deepEqual(rungsToAsk(full, 0, true, 10), [], 'the original is never asked for');
  assert.deepEqual(rungsToAsk([], 0, true, 10), []);
});

test('the whole video first: only the lightest rung, only when Auto has nothing lighter left or the line carries less than it weighs', () => {
  const cap = WHOLE_MAX_BYTES.computer;
  const calm: AutoState = { level: 2, stalledAt: null };
  const stalled: AutoState = { level: 2, stalledAt: null, whole: true };
  // 3 Mbit/s light copy, 60 s: 22.5 MB
  assert.equal(wantsWhole(full, 2, stalled, null, 60, cap)?.id, 'light', 'it stalled on the lightest rung');
  assert.equal(wantsWhole(full, 2, calm, 2, 60, cap)?.id, 'light', 'the line carries 2 of its 3 Mbit/s');
  assert.equal(wantsWhole(full, 2, calm, 3.5, 60, cap), null, 'a line that carries it barely still streams it');
  assert.equal(wantsWhole(full, 2, calm, null, 60, cap), null, 'nothing known, no stall: it streams');
  assert.equal(wantsWhole(full, 1, stalled, 1, 60, cap), null, 'only when the lightest rung is what Auto wants');
  // not one that isn't there yet, and not one heavier than may be held
  const making = ladder(copy('hd', 9), copy('light', null, false));
  assert.equal(wantsWhole(making, 2, stalled, 1, 60, cap), null);
  assert.equal(wantsWhole(full, 2, stalled, 1, 3600, cap), null, '3 Mbit/s for an hour is 1.35 GB');
  assert.equal(wantsWhole(full, 2, stalled, 1, 600, cap)?.id, 'light', '225 MB fits a computer');
  assert.equal(wantsWhole(full, 2, stalled, 1, 600, WHOLE_MAX_BYTES.phone), null, 'and not a phone');
  // a version with no copies: the original is its lightest rung
  const plain = ladder();
  assert.equal(wantsWhole(plain, 0, { level: 0, stalledAt: null, whole: true }, null, 10, cap)?.id, 'original');
  assert.equal(wantsWhole([], 0, stalled, 1, 60, cap), null);
});

test('the line’s speed: a starved player’s reading is firm, anything else a floor', () => {
  // 10 Mbit/s source, starved all along, half a second of media per second of wall clock: the line carries 5
  const m = createMeter();
  let last = null;
  for (let i = 0; i <= 6; i++) last = m.push({ t: i * 350, buffered: i * 0.175, starved: true }, 10) ?? last;
  assert.ok(last?.firm, 'a firm reading after 1.5 s starved');
  assert.ok(Math.abs((last?.mbps ?? 0) - 5) < 0.01, `5 Mbit/s, got ${last?.mbps}`);
  // not starved (a paused first load, a full buffer): only a floor, from 300 ms on
  const f = createMeter();
  assert.equal(f.push({ t: 0, buffered: 0, starved: false }, 10), null);
  assert.deepEqual(f.push({ t: 350, buffered: 7, starved: false }, 10), { mbps: 200, firm: false });
  // starved at the start, then the buffer filled: the browser may pace itself now, so the reading is a floor again
  const p = createMeter();
  p.push({ t: 0, buffered: 0, starved: true }, 3);
  p.push({ t: 350, buffered: 4, starved: true }, 3);
  const paced = p.push({ t: 2000, buffered: 5.6, starved: false }, 3);
  assert.equal(paced, null, 'a gap in the loading starts a new stretch');
  const q = createMeter();
  for (let i = 0; i <= 3; i++) q.push({ t: i * 350, buffered: i * 2, starved: true }, 3);
  const after = q.push({ t: 1400, buffered: 6.35, starved: false }, 3);
  assert.equal(after?.firm, false, 'no longer starved: never a firm reading');
  // no weight for the source, or less held than before: no reading
  const n = createMeter();
  n.push({ t: 0, buffered: 0, starved: true }, undefined);
  assert.equal(n.push({ t: 2000, buffered: 5, starved: true }, undefined), null);
  const e = createMeter();
  e.push({ t: 0, buffered: 9, starved: true }, 10);
  assert.equal(e.push({ t: 350, buffered: 2, starved: true }, 10), null, 'the browser let go of some: a new stretch');
});

test('the kept estimate: a firm reading is taken, a floor only raises it, and not right after a starved one', () => {
  const now = 10_000_000;
  const firm = afterReading(null, { mbps: 8.123, firm: true }, now) as Estimate;
  assert.deepEqual(firm, { mbps: 8.12, at: now, starved: now });
  assert.equal(afterReading(firm, { mbps: 200, firm: false }, now + 60_000), null, 'bytes from the cache a minute later: not believed');
  assert.equal(afterReading(firm, { mbps: 4, firm: false }, now + STARVED_HOLD_MS + 1), null, 'a floor never lowers');
  assert.deepEqual(afterReading(firm, { mbps: 200, firm: false }, now + STARVED_HOLD_MS + 1), { mbps: 200, at: now + STARVED_HOLD_MS + 1, starved: now });
  assert.deepEqual(afterReading(firm, { mbps: 2, firm: true }, now + 5), { mbps: 2, at: now + 5, starved: now + 5 }, 'a firm one lowers at once');
  assert.deepEqual(afterReading(null, { mbps: 50, firm: false }, now), { mbps: 50, at: now, starved: 0 });
  assert.equal(afterReading(null, { mbps: Number.POSITIVE_INFINITY, firm: true }, now), null);
  assert.equal(afterReading(null, { mbps: 0, firm: true }, now), null);
  // an old estimate says nothing; a floor replaces it whatever it said
  assert.equal(freshEstimate(firm, now + ESTIMATE_FRESH_MS - 1), 8.12);
  assert.equal(freshEstimate(firm, now + ESTIMATE_FRESH_MS), null);
  assert.equal(freshEstimate(null, now), null);
  assert.deepEqual(afterReading(firm, { mbps: 3, firm: false }, now + ESTIMATE_FRESH_MS), { mbps: 3, at: now + ESTIMATE_FRESH_MS, starved: now });
  // as it is kept
  assert.deepEqual(parseEstimate(JSON.stringify(firm)), firm);
  for (const bad of [null, '', 'x', '{}', '{"mbps":"8","at":1,"starved":0}', '{"mbps":-1,"at":1,"starved":0}', 7]) assert.equal(parseEstimate(bad), null);
});
