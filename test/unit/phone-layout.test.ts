// The phone view's geometry and the safe-zone presets agree: on every phone, each app's interface as the phone view
// draws it (web/src/player/phone/layout.ts) lies inside the zones its preset marks (web/src/player/zones.ts), once both
// are in the same 1080 × 1920 frame — the frame where the app puts it. That place is held to what was measured on
// iPhones. A preset that leaves a button or a caption line outside every zone fails here with the app, phone and point.
import assert from 'node:assert/strict';
import test from 'node:test';
import { type AppId, bodyOf, DEVICES, type Device, frameIn, tabBarOf, videoArea } from '../../web/src/player/phone/devices.ts';
import { appLayout } from '../../web/src/player/phone/layout.ts';
import { PRESETS, presetsFor, ZONES } from '../../web/src/player/zones.ts';

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const APPS = PRESETS().filter((p) => p.app);
/** The 19.5:9 phones the presets are for; the SE (16:9) crops the frame's top and bottom instead (checked below). */
const TALL = DEVICES.filter((d) => d.kind !== 'home');

/** The frame on the screen, in points. */
function frameOn(app: AppId | null, d: Device): Box {
  const area = videoArea(app, d);
  const f = frameIn(app, area);
  return { ...f, x: f.x + area.x, y: f.y + area.y };
}
/** Screen points → the preset's 1080 × 1920 frame. */
function toFrame(app: AppId, d: Device) {
  const f = frameOn(app, d);
  const k = 1080 / f.w;
  return (b: Box): Box => ({ x: (b.x - f.x) * k, y: (b.y - f.y) * k, w: b.w * k, h: b.h * k });
}
/** What of `b` lies on the picture, or null (TikTok's rail and caption reach into the black under it). */
function onPicture(b: Box): Box | null {
  const y = Math.max(0, b.y);
  const h = Math.min(1920, b.y + b.h) - y;
  return h > 0 ? { ...b, y, h } : null;
}

/** Points of `b` (every 4 px of the frame, edges included) that no zone covers. */
function uncovered(b: Box, zones: Box[]): [number, number][] {
  const out: [number, number][] = [];
  const steps = (from: number, len: number) => {
    const n = Math.max(1, Math.ceil(len / 4));
    return Array.from({ length: n + 1 }, (_, i) => from + (len * i) / n);
  };
  for (const x of steps(b.x, b.w))
    for (const y of steps(b.y, b.h)) if (!zones.some((z) => x >= z.x - 0.5 && x <= z.x + z.w + 0.5 && y >= z.y - 0.5 && y <= z.y + z.h + 0.5)) out.push([x, y]);
  return out;
}

test('every app preset names its app for the phone view, and vertical and square videos list all four', () => {
  assert.deepEqual(
    APPS.map((p) => p.app),
    ['reels', 'tiktok', 'shorts', 'stories'],
  );
  for (const p of APPS) assert.ok(p.name && p.orient === 'vertical', p.id);
  for (const [w, h] of [
    [1080, 1920],
    [1080, 1350],
    [1080, 1080],
  ])
    assert.deepEqual(
      presetsFor(w, h)
        .filter((p) => p.app)
        .map((p) => p.id),
      APPS.map((p) => p.id),
      `${w}×${h}`,
    );
  assert.equal(presetsFor(1920, 1080).filter((p) => p.app).length, 0, 'a landscape video has no app around it');
});

test('the phones: bodies around their screens, turned for a landscape video, the picture where each app puts it', () => {
  for (const d of DEVICES) {
    const up = bodyOf(d, false);
    const turned = bodyOf(d, true);
    assert.deepEqual([turned.w, turned.h], [up.h, up.w], d.id);
    assert.ok(
      up.screen.x > 0 && up.screen.y > 0 && up.screen.x + up.screen.w < up.w && up.screen.y + up.screen.h < up.h,
      `${d.id}: the screen sits inside the body`,
    );
    // no app: the whole screen is the picture's; Reels, TikTok and Shorts: above the tab bar
    assert.deepEqual(videoArea(null, d), { x: 0, y: 0, w: d.w, h: d.h, r: 0 }, d.id);
    for (const app of ['reels', 'tiktok', 'shorts'] as const) assert.equal(videoArea(app, d).h, d.h - tabBarOf(d, app), `${d.id} ${app}`);
    // Stories: a 9:16 card under the status bar with the reply field below it, or the whole screen on the SE
    const card = videoArea('stories', d);
    assert.ok(Math.abs(card.w / card.h - 9 / 16) < 0.01, `${d.id}: the card is 9:16`);
    if (d.kind === 'home') assert.equal(card.y, 0);
    else assert.equal(card.y, d.safeTop);
  }
});

// A 9:16 video as the apps show it. iPhone 15/16: screenshots of 31 December 2026 (kadenzo.app/tools/safe-zone-checker);
// iPhone 13 Pro: a Reel with a ruler on it, 22 September 2026 (github.com/AnotherPerspective/SafeZones).
// iPhone 16 Pro Max: a screen recording laid over the film itself, 1 January 2027; a Reel opened from its post, which shows
// all of it until then.
test('where each app puts the picture, and what it cuts off the sides, as measured on iPhones', () => {
  const iphone15 = DEVICES[0];
  const iphone13 = { ...iphone15, w: 390, h: 844, safeTop: 47 };
  const measured: [AppId, Device, top: number, bottom: number, cut: number][] = [
    ['reels', iphone15, 0, 767, 48],
    ['reels', iphone13, 0, 761, 48],
    ['reels', DEVICES[2], 0, 873, 56],
    ['tiktok', iphone15, 35, 734, 0],
    ['shorts', iphone15, 0, 752, 38],
    ['stories', iphone15, 59, 758, 0],
  ];
  for (const [app, d, top, bottom, cut] of measured) {
    const f = frameOn(app, d);
    const said = `${app} on ${d.w} × ${d.h}: ${JSON.stringify(f)}`;
    assert.ok(Math.abs(f.y - top) <= 2 && Math.abs(f.y + f.h - bottom) <= 2, said);
    assert.ok(Math.abs((-f.x / f.w) * 1080 - cut) <= 1.5, said);
  }
  // without an app nothing is cut off: the whole picture on every tall phone
  for (const d of TALL) {
    const f = frameOn(null, d);
    assert.ok(f.x === 0 && f.w === d.w && f.y >= 0 && f.y + f.h <= d.h, `${d.id}: ${JSON.stringify(f)}`);
  }
});

test('on the 19.5:9 phones, every app’s rail, caption and top bar lie inside its preset’s zones', () => {
  const misses: string[] = [];
  for (const preset of APPS) {
    const app = preset.app as AppId;
    const zones = ZONES()[preset.id];
    for (const d of TALL) {
      const L = appLayout(app, d);
      const map = toFrame(app, d);
      // the top bar from the picture's top: where that is the screen's, the status bar over it covers the picture too
      const parts: [string, Box | null][] = [
        ['top', { ...L.top, y: L.area.y, h: L.top.y + L.top.h - L.area.y }],
        ['rail', L.rail],
        ['caption', L.caption],
        // Stories' reply field only counts where it lies over the card
        ['reply', L.reply && L.reply.y < L.area.y + L.area.h ? L.reply : null],
      ];
      for (const [part, b] of parts) {
        const seen = b && onPicture(map(b));
        if (!seen) continue;
        const miss = uncovered(seen, zones);
        if (miss.length)
          misses.push(`${preset.id} on ${d.id}: the ${part} reaches ${miss.length} points outside every zone, e.g. ${miss[0].map(Math.round).join(', ')}`);
      }
    }
  }
  assert.deepEqual(misses, []);
});

test('the SE: the interface stays on its screen, inside the picture and clear of the tab bar', () => {
  const se = DEVICES.find((d) => d.kind === 'home') as Device;
  for (const preset of APPS) {
    const L = appLayout(preset.app as AppId, se);
    for (const b of [L.top, L.rail, L.caption, L.reply].filter(Boolean) as Box[]) {
      assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= se.w && b.y + b.h <= se.h, `${preset.id}: ${JSON.stringify(b)} on the screen`);
      if (L.tabs) assert.ok(b.y + b.h <= L.tabs.y, `${preset.id}: above the tab bar`);
    }
  }
});

test('the rail and the caption never overlap, and both clear the top bar', () => {
  for (const preset of APPS.filter((p) => p.app !== 'stories'))
    for (const d of DEVICES) {
      const L = appLayout(preset.app as AppId, d);
      const rail = L.rail as Box;
      const cap = L.caption as Box;
      assert.ok(cap.x + cap.w <= rail.x, `${preset.id} on ${d.id}: the caption stops before the rail`);
      assert.ok(rail.y > L.top.y + L.top.h, `${preset.id} on ${d.id}: the rail starts under the top bar`);
      const last = L.railItems[L.railItems.length - 1];
      assert.equal(last.y + last.h, rail.y + rail.h, 'the items fill the rail');
    }
});
