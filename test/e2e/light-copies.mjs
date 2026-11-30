#!/usr/bin/env node
// covers: web/src/player/quality.ts web/src/player/useQuality.ts web/src/player/Quality.tsx web/src/player/useOriginalStill.ts web/src/player/wholeVideo.ts web/src/player/usePlayback.ts web/src/player/Stage.tsx web/src/player/Transport.tsx web/src/player/PhoneDock.tsx web/src/styles/quality.css web/src/guest/GuestPlayer.tsx web/src/guest/GuestCompare.tsx server/playback.ts server/routes/review.ts server/routes/media.ts server/routes/shares/guest.ts lib/shots.ts
// Browser end-to-end test of the playback quality: a real server (local mode, temp store, free port) + headless Chrome.
// The transport's menu offers Auto, Original and the version's light copies; picking a copy has the server make it,
// says so on the stage, then plays it — on the frame that was on screen, which is still ffmpeg's decode of the
// render's frame, as is the next step. The choice is kept in the browser. A change of copy while a section plays on
// repeat plays on inside it; in a compare each side plays its own copy and shows its own version's frame. On a line
// too slow for the original (throttled through CDP), Auto stalls, asks for every lighter copy at once and — the line
// being slower than the lightest — loads that one whole: the frame stays up with a progress line, then it plays from
// memory, and playing and seeking ask the line for nothing; the next video then starts that way without a stall. The
// load can be stopped, ends with a change of version, and its memory goes with the player; a fetch another origin
// refuses falls back to streaming. Resting on a frame of a light copy lays that frame from the original over it (the
// label says "Original frame"): ffmpeg's frame of the render, under the drawing layer, gone with the next step, never
// asked for by a held key, each side its own in a compare; a refusal leaves the copy's picture. In German, at a
// phone's width (the choice behind More), and on a review link that never plays the original ("Full quality").
// Screenshots land in LAMPO_SHOTS when it is set.
import fs from 'node:fs';
import path from 'node:path';
import { age, makeShotsVideo, makeVideo, sleep, until } from '../lib/helpers.ts';
import { settle } from './layout.mjs';
import { jsonApi } from './lib/api.mjs';
import { launch, requireChrome, shotsDir, signedIn } from './lib/browser.mjs';
import { assert, check, crashed, finish, screenshotFailures } from './lib/checks.mjs';
import { closestFrame, ffFrame, mae } from './lib/frames.mjs';
import { startServer } from './lib/server.mjs';

const LABEL = 'light-copies e2e';
requireChrome(LABEL);
const SHOTS = shotsDir();
const srv = await startServer({ prefix: 'vr-light-copies-e2e-', user: 'Sam' });
const { dir, base: BASE } = srv;
const api = jsonApi(BASE);
const enc = encodeURIComponent;

const N = 120; // makeShotsVideo: 25 fps, 4.8 s; testsrc2 moves on every frame, so a picture names its frame
const FPS = 25;
const SIZE = { w: 1600, h: 900 }; // bigger than the light rung, within the hd one: "Light 900p" and "Light 720p"
const DESKTOP = { width: 1440, height: 900, deviceScaleFactor: SHOTS ? 2 : 1 };
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

let browser;
let page;
screenshotFailures(() => page, 'light-copies');
try {
  // film: two versions that differ on every frame (V2 is V1's negative), each kept as its own file for ffmpeg
  const v1 = makeShotsVideo(path.join(dir, 'renders/v1.mp4'), SIZE);
  const v2 = makeShotsVideo(path.join(dir, 'renders/v2.mp4'), { ...SIZE, extra: 'negate' });
  const film = path.join(dir, 'Spot/export/film.mp4');
  fs.mkdirSync(path.dirname(film), { recursive: true });
  fs.copyFileSync(v1, film);
  age(film);
  const { video } = await api('/api/library', 'POST', { path: film });
  const slug = video.slug;
  fs.copyFileSync(v2, film);
  age(film);
  await api(`/api/review/${enc(slug)}/sync`, 'POST');
  const section = { in: 40, out: 79 };
  await api(`/api/review/${enc(slug)}/comments`, 'POST', { v: 2, frame: section.in, range: section, text: 'Music too loud here', severity: 'should' });
  // other: the video opened after the slow line was measured; teaser: for the slow line itself
  const tfile = makeShotsVideo(path.join(dir, 'Spot/export/teaser.mp4'), { ...SIZE, extra: 'hflip' });
  age(tfile);
  const teaser = (await api('/api/library', 'POST', { path: tfile })).video.slug;
  const ofile = makeVideo(path.join(dir, 'Spot/export/other.mp4'), { ...SIZE, fps: FPS, dur: 2, pattern: 'testsrc2', freq: 660 });
  age(ofile);
  const other = (await api('/api/library', 'POST', { path: ofile })).video.slug;
  const link = await api(`/api/review/${enc(slug)}/shares`, 'POST', { label: 'For review', versions: 'all' });
  const mediaOf = async (s, v) => (await api(`/api/review/${enc(s)}`)).media[v];

  browser = await launch();
  const errors = [];
  /** A page in a context of its own (no kept choice, no measured line); `lang`: the language chosen on this device. */
  const fresh = async (viewport = DESKTOP, lang = null) => {
    const ctx = await browser.createBrowserContext();
    const p = await ctx.newPage();
    await p.setViewport(viewport);
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('console', (m) => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && errors.push(m.text()));
    // every request it makes, and the ones that ended unfinished (a fetch stopped: net::ERR_ABORTED)
    p.reqs = [];
    p.stopped = [];
    p.on('request', (r) => p.reqs.push({ url: r.url(), method: r.method(), type: r.resourceType(), body: r.postData() ?? '' }));
    p.on('requestfailed', (r) => p.stopped.push({ url: r.url(), type: r.resourceType(), why: r.failure()?.errorText ?? '' }));
    await p.evaluateOnNewDocument((lang) => {
      try {
        localStorage.setItem('vr.zoomhint', '{"seen":true}');
        if (lang) localStorage.setItem('vr.lang', lang);
      } catch {}
    }, lang);
    page = p;
    return p;
  };
  /** The requests of a page for the original's stills, and for a video's bytes (the element's, or a whole-file fetch). */
  const stillAsks = (p) => p.reqs.filter((r) => /\/frame\?.*size=still/.test(r.url));
  const mediaAsks = (p, type) => p.reqs.filter((r) => /\/media\//.test(r.url) && (!type || r.type === type));
  const shot = async (p, name) => SHOTS && p.screenshot({ path: path.join(SHOTS, `light-copies-${name}.png`) });
  const videosReady = (p, n = 1) =>
    p.waitForFunction(
      (n) => {
        const vs = [...document.querySelectorAll('.stage video')];
        return vs.length === n && vs.every((v) => v.readyState >= 2 && !v.seeking);
      },
      { polling: 100, timeout: 30000 },
      n,
    );
  const openPlayer = async (p, s = slug, n = 1) => {
    await p.goto(`${BASE}/#/v/${enc(s)}`, { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('.transport, .ptransport');
    await videosReady(p, n);
  };
  const shownFrame = (p, sel = '.transport .tc .sub b') => p.$eval(sel, (e) => Number(e.textContent));
  const srcs = (p) => p.$$eval('.stage video', (vs) => vs.map((v) => v.currentSrc));
  const label = (p) =>
    p.$eval('[data-testid=quality-label]', (e) => ({ kind: e.dataset.kind, shows: e.dataset.shows ?? null, text: e.textContent.trim() })).catch(() => null);
  /** The label's words while the video plays: a paused player soon rests on its frame and says "Original frame". */
  const labelPlaying = async (p) => {
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press(' ');
    await p.waitForFunction(() => !document.querySelector('.stage video').paused, { timeout: 10_000 });
    const l = await label(p);
    await p.keyboard.press(' ');
    await p.waitForFunction(() => document.querySelector('.stage video').paused, { timeout: 10_000 });
    return l;
  };
  /** The original's still that lies over the stage's `i`th picture: its size, where it lies against the video, what
   * follows it in the picture's box, and its picture small and grey — or null while none is up. */
  const stillOf = (p, i = 0) =>
    p.evaluate(async (i) => {
      const img = [...document.querySelectorAll('.stage [data-testid=original-still]')][i];
      if (!img?.complete || !img.naturalWidth) return null;
      const v = img.parentElement.querySelector(':scope > video');
      const a = img.getBoundingClientRect();
      const b = v.getBoundingClientRect();
      const c = document.createElement('canvas');
      c.width = 96;
      c.height = 54;
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, 0, 0, 96, 54);
      const d = g.getImageData(0, 0, 96, 54).data;
      const pixels = [];
      for (let k = 0; k < d.length; k += 4) pixels.push(Math.round(0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2]));
      const under = [];
      for (let n = img.previousElementSibling; n; n = n.previousElementSibling) under.push(n.tagName.toLowerCase());
      return {
        src: img.src,
        size: `${img.naturalWidth}×${img.naturalHeight}`,
        onVideo: Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5,
        under,
        pixels,
      };
    }, i);
  /** The still over the `i`th picture is frame `n` of `file` as ffmpeg decodes the render: waited for. */
  const stillIs = (p, file, n, what, i = 0) =>
    until(
      async () => {
        const st = await stillOf(p, i);
        return st && closestFrame(file, st.pixels, n, N, 2).k === n ? st : null;
      },
      async () => {
        const st = await stillOf(p, i);
        return `${what}: ${st ? `the still isn't ffmpeg's frame ${n} (${closestFrame(file, st.pixels, n, N, 2).line})` : 'no still came'}`;
      },
      20_000,
    );
  const playsKind = (p, kind) =>
    until(
      async () => {
        const l = await label(p);
        return (Array.isArray(kind) ? kind.includes(l?.kind) : l?.kind === kind) ? l : null;
      },
      `the label of the ${kind} copy`,
      60_000,
    );
  const button = (p) => p.$eval('[data-testid=quality]', (e) => ({ name: e.getAttribute('aria-label'), value: e.dataset.quality })).catch(() => null);
  /** Opens the quality menu and answers its entries' words. */
  const openMenu = async (p) => {
    await p.click('[data-testid=quality]');
    await p.waitForSelector('[role=menu] [role^=menuitem]');
    return p.$$eval('[role=menu] [role^=menuitem]', (els) => els.map((e) => e.textContent.trim()));
  };
  const pick = async (p, words) => {
    await openMenu(p);
    const done = await p.evaluate((words) => {
      const el = [...document.querySelectorAll('[role=menu] [role^=menuitem]')].find((e) => e.textContent.trim() === words);
      el?.click();
      return !!el;
    }, words);
    assert(done, `no "${words}" in the quality menu`);
    await until(async () => !(await p.$('[role=menu]')), 'the menu to close');
    // the keys are the player's again, not the menu button's
    await p.evaluate(() => document.activeElement?.blur());
  };
  /** What the stage's `i`th video shows now, small and grey (A first). */
  const grab = (p, i) =>
    p.evaluate((i) => {
      const v = [...document.querySelectorAll('.stage video')][i];
      const c = document.createElement('canvas');
      c.width = 96;
      c.height = 54;
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(v, 0, 0, 96, 54);
      const d = g.getImageData(0, 0, 96, 54).data;
      const out = [];
      for (let k = 0; k < d.length; k += 4) out.push(Math.round(0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2]));
      return out;
    }, i);
  /** The frame on screen is frame `n` of `file`, as ffmpeg decodes the render (the stage's `i`th video): waited for,
   * since a paused video presents nothing new once its seek's frame is up. */
  const pictureIs = (p, file, n, what, i = 0) =>
    until(
      async () => closestFrame(file, await grab(p, i), n, N, 2).k === n,
      async () => `${what}: the picture isn't ffmpeg's frame ${n} (${closestFrame(file, await grab(p, i), n, N, 2).line})`,
      10_000,
    );
  /**
   * From now on, what a person sees of each of the stage's videos: every frame it presents (A first), with whether its
   * kept picture lay over it then (a new source's frames from before its seek landed are under it) and what the
   * transport said; and, change by change, the transport's frame and whether it warned of another frame than asked for.
   */
  const watchSeen = (p) =>
    p.evaluate((fps) => {
      const log = [];
      const marks = [];
      window.__seen = log;
      window.__marks = marks;
      const tc = () => Number(document.querySelector('.transport .tc .sub b, .g-transport .tc .sub b')?.textContent);
      [...document.querySelectorAll('.stage video')].forEach((v, i) => {
        const cb = (_n, m) => {
          if (window.__seen !== log) return;
          log.push({
            i,
            f: Math.max(0, Math.floor(m.mediaTime * fps + 0.05)),
            covered: !!v.parentElement.querySelector(':scope > [data-testid=held-frame]:not([hidden])'),
            tc: tc(),
            src: /[?&]c=hd(&|$)/.test(v.currentSrc)
              ? 'hd'
              : /[?&]p=1(&|$)/.test(v.currentSrc)
                ? 'light'
                : v.currentSrc.startsWith('blob:')
                  ? 'whole'
                  : 'original',
          });
          v.requestVideoFrameCallback(cb);
        };
        v.requestVideoFrameCallback(cb);
      });
      const look = () => {
        if (window.__marks !== marks) return;
        const f = tc();
        if (marks.at(-1)?.f !== f) marks.push({ f });
        if (document.querySelector('.tc .badge.warn') && !marks.some((x) => x.warn))
          marks.push({ warn: document.querySelector('.tc .badge.warn').textContent });
      };
      look();
      new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    }, FPS);
  const seen = (p) => p.evaluate(() => ({ frames: window.__seen, marks: window.__marks }));

  const seekTo = async (p, n, sel) => {
    // the keys are the player's, not a button's that kept the focus
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press('Home');
    for (let i = 0; i < Math.floor(n / 10); i++) {
      await p.keyboard.down('Shift');
      await p.keyboard.press('ArrowRight');
      await p.keyboard.up('Shift');
    }
    for (let i = 0; i < n % 10; i++) await p.keyboard.press('ArrowRight');
    await until(async () => (await shownFrame(p, sel)) === n, `the transport on f${n}`);
  };

  let owner;
  await check('the menu offers Auto, Original and the version’s copies; nothing plays a copy until one is chosen', async () => {
    owner = await fresh();
    await openPlayer(owner);
    assert((await button(owner))?.name === 'Playback quality: Auto', `the button: ${JSON.stringify(await button(owner))}`);
    assert((await label(owner)) === null, 'no label while the original plays');
    const words = await openMenu(owner);
    assert(words.join(' | ') === 'Auto | Original | Light 900p | Light 720p', `the menu: ${words.join(' | ')}`);
    const ticked = await owner.$$eval('[role=menu] [aria-checked=true]', (els) => els.map((e) => e.textContent.trim()));
    assert(ticked.join() === 'Auto', `ticked: ${ticked.join()}`);
    await shot(owner, 'menu');
    await owner.keyboard.press('Escape');
    const m = await mediaOf(slug, 2);
    assert(
      m.copies.every((c) => c.url === null && !c.making),
      `no copy was made by looking: ${JSON.stringify(m.copies)}`,
    );
  });

  await check('picking a copy: the server makes it, the stage says which copy plays, and the frame on screen stays the frame', async () => {
    await seekTo(owner, 37);
    await pictureIs(owner, v2, 37, 'the original');
    await pick(owner, 'Light 720p');
    await playsKind(owner, 'light');
    await videosReady(owner);
    assert(/[?&]p=1(&|$)/.test((await srcs(owner))[0]), `it plays the light copy: ${await srcs(owner)}`);
    assert((await shownFrame(owner)) === 37, `the transport moved to f${await shownFrame(owner)}`);
    await pictureIs(owner, v2, 37, 'the light copy');
    assert((await owner.$eval('.stage video', (v) => `${v.videoWidth}×${v.videoHeight}`)) === '1280×720', 'the copy’s own size');
    // a step on the copy is a step of one frame
    await owner.keyboard.press('ArrowRight');
    await until(async () => (await shownFrame(owner)) === 38, 'a step');
    await pictureIs(owner, v2, 38, 'the light copy, one step on');
    assert((await button(owner))?.name === 'Playback quality: Light 720p', `the button: ${(await button(owner))?.name}`);
    // playing, the label names the copy, and its tooltip says what that means
    await owner.evaluate(() => document.activeElement?.blur());
    await owner.keyboard.press('r');
    await owner.keyboard.press(' ');
    await owner.waitForFunction(() => !document.querySelector('.stage video').paused, { timeout: 10_000 });
    const l = await label(owner);
    assert(l?.text === 'Light copy · 720p' && l.shows === null, `the label while it plays: ${JSON.stringify(l)}`);
    await owner.hover('[data-testid=quality-label]');
    await owner.waitForFunction(() => [...document.querySelectorAll('[role=tooltip]')].some((t) => /exact/.test(t.textContent)), { timeout: 5000 });
    await shot(owner, 'label');
    await owner.mouse.move(700, 300);
    await owner.keyboard.press(' ');
    await owner.waitForFunction(() => document.querySelector('.stage video').paused, { timeout: 10_000 });
    await owner.keyboard.press('r');
  });

  await check('resting on a frame of a light copy: that frame from the original lies over it, and the label says so', async () => {
    await seekTo(owner, 37);
    const st = await stillIs(owner, v2, 37, 'the original’s frame');
    assert(st.size === '1600×900', `the version's own size, not the copy's: ${st.size}`);
    assert(st.onVideo, 'the still lies exactly where the video is');
    // over the video and nothing else: marks, drawings and safe zones come after it in the picture's box, so over it
    assert(st.under.join() === 'video', `the still lies over more than the video: ${st.under.join(' ')}`);
    await owner.keyboard.press('g');
    await owner.waitForSelector('.stage svg.ig-layer');
    const over = await owner.evaluate(() => {
      const img = document.querySelector('.stage [data-testid=original-still]');
      const zones = document.querySelector('.stage svg.ig-layer');
      return !!img && !!zones && !!(img.compareDocumentPosition(zones) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    assert(over, 'the safe zones are drawn under the still');
    // G goes round the zones: on until none are drawn again
    await until(async () => {
      if (!(await owner.$('.stage svg.ig-layer'))) return true;
      await owner.keyboard.press('g');
      return false;
    }, 'the safe zones to be off again');
    const l = await until(async () => {
      const x = await label(owner);
      return x?.shows === 'original-frame' ? x : null;
    }, 'the label to say what is on screen');
    assert(l.text === 'Original frame' && l.kind === 'light', `the label: ${JSON.stringify(l)}`);
    // the video under it is still the copy on the same frame: nothing moved, nothing reloaded
    assert(/[?&]p=1(&|$)/.test((await srcs(owner))[0]) && (await shownFrame(owner)) === 37, 'the copy stays under it');
    await owner.hover('[data-testid=quality-label]');
    await owner.waitForFunction(() => [...document.querySelectorAll('[role=tooltip]')].some((t) => /from the original/.test(t.textContent)), { timeout: 5000 });
    await shot(owner, 'original-frame');
    await owner.mouse.move(700, 300);
    // the phone view and the safe zones move the picture: the still goes with it
    await owner.keyboard.press('v');
    await owner.waitForSelector('.stage .phone');
    await settle(owner);
    assert((await stillIs(owner, v2, 37, 'in the phone view')).onVideo, 'the still left the picture in the phone view');
    await owner.keyboard.press('v');
    await until(async () => !(await owner.$('.stage .phone')), 'the phone view to go');
    assert(
      stillAsks(owner).every((r) => /[?&]v=2(&|$)/.test(r.url)),
      'asked of the version on screen',
    );
  });

  await check('a step takes the still away at once; a held key asks for nothing; only the frame rested on is asked for', async () => {
    // what the stage shows from now on, change by change: the still's address (none: null) with the transport's frame
    await owner.evaluate(() => {
      const log = [];
      window.__stills = log;
      const look = () => {
        const img = document.querySelector('.stage [data-testid=original-still]');
        const f = Number(document.querySelector('.transport .tc .sub b').textContent);
        const last = log.at(-1);
        if (!last || last.src !== (img?.src ?? null) || last.f !== f) log.push({ src: img?.src ?? null, f });
      };
      look();
      new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    });
    const before = stillAsks(owner).length;
    await owner.keyboard.press('ArrowRight');
    await stillIs(owner, v2, 38, 'one step on');
    const log = await owner.evaluate(() => window.__stills);
    // never the picture of f37 under the timecode of f38: it went in the very change that moved the frame
    const stale = log.filter((x) => x.f === 38 && x.src === log[0].src);
    assert(log[0].src && !stale.length, `the still of f37 stayed up on f38: ${JSON.stringify(log)}`);
    assert(
      log.some((x) => x.f === 38 && x.src === null),
      `the copy's own picture showed in between: ${JSON.stringify(log)}`,
    );
    assert(stillAsks(owner).length === before + 1, `one still asked for the one frame rested on, not ${stillAsks(owner).length - before}`);
    // a held key: twelve steps as a keyboard repeats them, then a rest
    const held = stillAsks(owner).length;
    await owner.evaluate(async () => {
      for (let i = 0; i < 12; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, repeat: i > 0 }));
        await new Promise((r) => setTimeout(r, 40));
      }
    });
    await until(async () => (await shownFrame(owner)) === 50, 'the transport on f50');
    await stillIs(owner, v2, 50, 'where the key was let go');
    const asked = stillAsks(owner)
      .slice(held)
      .map((r) => Number(/[?&]frame=(\d+)/.exec(r.url)[1]));
    assert(asked.join() === '50', `the held key asked for f${asked.join(', f')}: only f50, where it rested, is to be asked for`);
    // playing takes it away too, and nothing is asked for while it plays
    const played = stillAsks(owner).length;
    await owner.keyboard.press(' ');
    await owner.waitForFunction(() => !document.querySelector('.stage video').paused, { timeout: 10_000 });
    assert(!(await owner.$('.stage [data-testid=original-still]')), 'a still over a playing video');
    await owner.keyboard.press(' ');
    await owner.waitForFunction(() => document.querySelector('.stage video').paused, { timeout: 10_000 });
    const at = await shownFrame(owner);
    await stillIs(owner, v2, at, 'where it was paused');
    assert(stillAsks(owner).length === played + 1, 'only the frame it was paused on');
  });

  await check('the choice is kept in this browser; Original takes the label away and keeps the frame', async () => {
    await owner.reload({ waitUntil: 'domcontentloaded' });
    await playsKind(owner, 'light');
    await videosReady(owner);
    assert(/[?&]p=1(&|$)/.test((await srcs(owner))[0]), 'the light copy plays after a reload');
    await seekTo(owner, 52);
    await pick(owner, 'Original');
    await until(async () => (await label(owner)) === null, 'the label to go');
    await videosReady(owner);
    assert(!/[?&](p=1|c=hd)(&|$)/.test((await srcs(owner))[0]), `the original plays: ${await srcs(owner)}`);
    assert((await shownFrame(owner)) === 52, `the transport moved to f${await shownFrame(owner)}`);
    await pictureIs(owner, v2, 52, 'the original again');
  });

  await check('a change of copy while a section plays on repeat: it plays on, inside the section, on the other copy', async () => {
    await owner.waitForFunction(() => [...document.querySelectorAll('.side-scroll .note')].some((n) => n.textContent.includes('Music too loud')), {
      timeout: 10_000,
    });
    await owner.evaluate(() => {
      const n = [...document.querySelectorAll('.side-scroll .note')].find((e) => e.textContent.includes('Music too loud'));
      if (!n.classList.contains('active')) n.querySelector('.nr')?.click();
    });
    await owner.waitForSelector('[data-testid=range-loop]');
    await owner.click('[data-testid=range-loop]');
    await owner.waitForFunction(() => !document.querySelector('.stage video').paused, { timeout: 10_000 });
    // watched from before the change (and once the section's own seek to its start has landed): what the picture shows
    // across it, not only once the new copy plays
    await owner.waitForFunction(
      (a, z) => {
        const v = document.querySelector('.stage video');
        const f = Number(document.querySelector('.transport .tc .sub b').textContent);
        return !v.paused && !v.seeking && v.readyState >= 3 && f > a && f < z;
      },
      { polling: 50, timeout: 20_000 },
      section.in,
      section.out,
    );
    await watchSeen(owner);
    await pick(owner, 'Light 900p');
    await playsKind(owner, 'hd');
    await owner.waitForFunction(() => /[?&]c=hd(&|$)/.test(document.querySelector('.stage video').currentSrc), { timeout: 10_000 });
    // it plays on: frames of the new copy come, and everything the picture showed on the way is inside the section — a
    // new source's first frame (frame 0) comes up before the seek to the section lands, and stays under the kept picture
    const { frames, marks } = await until(
      async () => {
        const x = await seen(owner);
        return x.frames.filter((y) => y.src === 'hd' && !y.covered).length > 30 ? x : null;
      },
      async () => `the copy to play on: ${JSON.stringify((await seen(owner)).frames.slice(-8))}`,
      20_000,
    );
    const inside = (f) => f >= section.in && f <= section.out + 1;
    const outside = frames.filter((x) => !x.covered && !inside(x.f));
    assert(!outside.length, `the picture showed frames outside f${section.in}–f${section.out}: ${JSON.stringify(outside)}`);
    const moved = marks.filter((x) => x.f !== undefined && !inside(x.f));
    assert(!moved.length, `the transport left the section: ${JSON.stringify(marks)}`);
    assert(await owner.$eval('[data-testid=range-loop]', (e) => e.getAttribute('aria-pressed') === 'true'), 'still on repeat');
    assert(await owner.$('.playbtn.playing'), 'the transport says it plays');
    // paused, the picture is the transport's frame of the render
    await owner.keyboard.press(' ');
    await owner.waitForFunction(() => document.querySelector('.stage video').paused, { timeout: 5000 });
    await videosReady(owner);
    const at = await shownFrame(owner);
    assert(at >= section.in && at <= section.out, `paused on f${at}`);
    await pictureIs(owner, v2, at, 'the hd copy, paused in the section');
  });

  await check('compare: each side plays its own copy of the chosen kind, on its own version’s frame', async () => {
    await owner.keyboard.press('Escape');
    await owner.evaluate(() => document.activeElement?.blur());
    await pick(owner, 'Light 720p');
    await playsKind(owner, 'light');
    await owner.keyboard.press('b');
    await owner.waitForSelector('[data-testid=compare-bar]');
    await until(
      async () => {
        const s = await srcs(owner);
        return s.length === 2 && s.every((u) => /[?&]p=1(&|$)/.test(u));
      },
      async () => `both sides on their light copy (${await srcs(owner)})`,
      60_000,
    );
    await videosReady(owner, 2);
    const s = await srcs(owner);
    assert(/\/v2\?/.test(s[0]) && /\/v1\?/.test(s[1]), `A is V2's copy, B is V1's: ${s}`);
    await seekTo(owner, 64);
    await videosReady(owner, 2);
    await pictureIs(owner, v2, 64, 'A (V2)', 0);
    await pictureIs(owner, v1, 64, 'B (V1)', 1);
    // rested there, each side shows its own version's frame from the original
    assert((await stillIs(owner, v2, 64, 'A’s frame from the original (V2)', 0)).onVideo, 'A’s still left its picture');
    assert((await stillIs(owner, v1, 64, 'B’s frame from the original (V1)', 1)).onVideo, 'B’s still left its picture');
    // a change of copy while both play: both play on, and paused they show the transport's frame, each its own version's
    await owner.keyboard.press('r');
    await owner.keyboard.press(' ');
    await owner.waitForFunction(() => [...document.querySelectorAll('.stage video')].every((v) => !v.paused), { timeout: 10_000 });
    await pick(owner, 'Light 900p');
    await until(
      async () => (await srcs(owner)).every((u) => /[?&]c=hd(&|$)/.test(u)),
      async () => `both sides on their hd copy (${await srcs(owner)})`,
      60_000,
    );
    await owner.evaluate(() => {
      for (const v of document.querySelectorAll('.stage video')) {
        v.__n = 0;
        const cb = () => {
          v.__n++;
          v.requestVideoFrameCallback(cb);
        };
        v.requestVideoFrameCallback(cb);
      }
    });
    await until(
      () => owner.$$eval('.stage video', (vs) => vs.every((v) => !v.paused && v.__n > 10)),
      async () =>
        `both to play on: ${JSON.stringify(await owner.$$eval('.stage video', (vs) => vs.map((v) => ({ paused: v.paused, frames: v.__n, ready: v.readyState }))))}`,
      20_000,
    );
    await owner.keyboard.press(' ');
    await owner.waitForFunction(() => [...document.querySelectorAll('.stage video')].every((v) => v.paused), { timeout: 10_000 });
    await videosReady(owner, 2);
    const at = await shownFrame(owner);
    await pictureIs(owner, v2, at, 'A (V2) after playing across the change', 0);
    await pictureIs(owner, v1, at, 'B (V1) after playing across the change', 1);
    await owner.keyboard.press('r');
    // and back to the originals together, paused: neither side shows anything but its frame on the way
    await watchSeen(owner);
    await pick(owner, 'Original');
    await until(async () => (await srcs(owner)).every((u) => !/[?&](p=1|c=hd)(&|$)/.test(u)), 'both sides on the original');
    await videosReady(owner, 2);
    await pictureIs(owner, v2, at, 'A (V2), original', 0);
    await pictureIs(owner, v1, at, 'B (V1), original', 1);
    await until(async () => !(await owner.$('.stage [data-testid=held-frame]')), 'the kept pictures to go once both sides are on the frame');
    const back = await seen(owner);
    const off = back.frames.filter((x) => !x.covered && x.f !== at);
    assert(!off.length, `a side showed another frame than f${at} while its copy changed: ${JSON.stringify(off)}`);
    assert(back.marks.every((x) => x.f === undefined || x.f === at) && !back.marks.some((x) => x.warn), `the transport: ${JSON.stringify(back.marks)}`);
    await owner.keyboard.press('Escape');
  });

  await check('a change of copy: at every step of the new copy’s load the picture is the frame that was up — never its first frame', async () => {
    const p = await fresh();
    await openPlayer(p);
    await seekTo(p, 90);
    await pictureIs(p, v2, 90, 'the original');
    // What the picture's box shows at each step of a load: its kept picture if one is up, else the video itself — unless
    // it is kept out of sight —, drawn small and grey (nothing to see: -1). A frame callback can't tell — it reports one frame per paint of the page, and
    // a new source's first frame comes and goes between two (it was up at `seeking` and reported by none). The player's
    // own handler is held back a quarter second at the metadata, as a busy machine holds it.
    const watchLoads = () =>
      p.evaluate(() => {
        window.__looks = [];
        const look = (v, when) => {
          const cover = v.parentElement.querySelector(':scope > [data-testid=held-frame]:not([hidden])');
          const unseen = !cover && getComputedStyle(v).visibility === 'hidden';
          const c = document.createElement('canvas');
          c.width = 96;
          c.height = 54;
          const g = c.getContext('2d');
          g.imageSmoothingQuality = 'high';
          const kept = cover?.matches('canvas') ? cover : cover?.querySelector('canvas');
          if (!unseen && (kept || !cover)) g.drawImage(kept ?? v, 0, 0, 96, 54);
          if (kept) window.__kept = kept;
          const d = g.getImageData(0, 0, 96, 54).data;
          const px = [];
          for (let k = 0; k < d.length; k += 4) px.push(d[k + 3] ? Math.round(0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2]) : -1);
          window.__looks.push({
            when,
            covered: !!cover,
            v1: /\/v1\?/.test(v.currentSrc),
            tc: Number(document.querySelector('.transport .tc .sub b').textContent),
            px,
          });
        };
        const watch = (v) => {
          if (v.__looked) return;
          v.__looked = true;
          for (const ev of ['emptied', 'loadedmetadata', 'loadeddata', 'seeking', 'seeked', 'canplay'])
            v.addEventListener(
              ev,
              () => {
                if (ev === 'loadedmetadata') for (const t = performance.now(); performance.now() - t < 250; );
                look(v, ev);
              },
              true,
            );
        };
        // another version is another element: watched from the moment it is there
        if (!window.__loadWatch) {
          window.__loadWatch = new MutationObserver(() => document.querySelectorAll('.stage video').forEach(watch));
          window.__loadWatch.observe(document.body, { subtree: true, childList: true });
        }
        document.querySelectorAll('.stage video').forEach(watch);
      });
    const looks = async () =>
      (await p.evaluate(() => window.__looks)).map((l) => ({ ...l, blank: l.px.every((x) => x === -1), px: l.px.map((x) => Math.max(0, x)) }));
    const first = ffFrame(v2, 0);
    await watchLoads();
    await watchSeen(p);
    await pick(p, 'Light 720p');
    await p.waitForFunction(
      () => {
        const v = document.querySelector('.stage video');
        return /[?&]p=1(&|$)/.test(v.currentSrc) && v.readyState >= 2 && !v.seeking && !document.querySelector('.stage [data-testid=held-frame]');
      },
      { polling: 100, timeout: 60_000 },
    );
    await pictureIs(p, v2, 90, 'the light copy');
    // the kept picture is a full-size frame in memory: emptied once it has left the page, not left to the collector
    await until(
      () =>
        p.evaluate(() => {
          const c = window.__kept;
          return !!c && !c.isConnected && c.width === 0 && c.height === 0;
        }),
      'the kept picture’s canvas to be emptied',
    );
    const paused = await looks();
    assert(paused.some((l) => l.when === 'seeking') && paused.some((l) => l.when === 'seeked'), `the copy's load was watched: ${paused.map((l) => l.when)}`);
    for (const l of paused.filter((x) => !x.blank)) {
      const c = closestFrame(v2, l.px, 90, N, 2);
      assert(
        c.k === 90 && mae(first, l.px) > c.e * 2,
        `at ${l.when} the picture was not f90 (kept picture ${l.covered ? 'up' : 'not up'}; f0 at ${mae(first, l.px).toFixed(1)}, around f90: ${c.line})`,
      );
    }
    // Between the old source's end and the new one's seek having ended: never an empty box. The kept picture is up from
    // the start, and goes only for the copy's own f90 (checked above) — which a busy page can see presented before it
    // hears of the seek at all: the copy seeks and paints while the page's events wait (CPU 4×, 1 run in 8).
    const during = paused.slice(
      0,
      paused.findIndex((l) => l.when === 'seeked'),
    );
    const firstBare = during.findIndex((l) => !l.covered);
    if (firstBare >= 0)
      console.log(`      (the copy's own frame was up before the page heard of its seek: ${JSON.stringify(during.map((l) => [l.when, l.covered, l.blank]))})`);
    assert(
      during.length > 0 && during[0].covered && during.every((l) => !l.blank) && (firstBare < 0 || during.slice(firstBare).every((l) => !l.covered)),
      `the picture was kept through the load: ${JSON.stringify(during.map((l) => [l.when, l.covered, l.blank]))}`,
    );
    const still = await seen(p);
    const wrong = still.frames.filter((x) => !x.covered && x.f !== 90);
    assert(!wrong.length, `the picture showed another frame than f90: ${JSON.stringify(wrong)}`);
    assert(
      still.marks.every((x) => x.f === undefined || x.f === 90) && !still.marks.some((x) => x.warn),
      `the transport stayed on f90 and warned of nothing: ${JSON.stringify(still.marks)}`,
    );
    // Another version is another picture: nothing of the one before is kept over it, and its own first frame isn't
    // shown either — the video stays out of sight until it is on the frame.
    await watchLoads();
    await p.click('[data-testid=version-picker]');
    await p.waitForSelector('.vpick-list');
    await p.evaluate(() => [...document.querySelectorAll('.vpick-row')].find((e) => e.textContent.trim().startsWith('V1')).click());
    await p.waitForFunction(
      () => {
        const v = document.querySelector('.stage video');
        return /\/v1\?/.test(v?.currentSrc ?? '') && v.readyState >= 2 && !v.seeking && getComputedStyle(v).visibility !== 'hidden';
      },
      { polling: 100, timeout: 60_000 },
    );
    const onV1 = await shownFrame(p);
    await pictureIs(p, v1, onV1, 'V1');
    // (V2's element is let go meanwhile, and may say a thing or two on its way: only V1's own load is looked at)
    const other = (await looks()).filter((l) => l.v1);
    assert(
      other.some((l) => l.when === 'seeking'),
      `V1's load was watched: ${other.map((l) => l.when)}`,
    );
    for (const l of other.filter((x) => !x.blank)) {
      const c = closestFrame(v1, l.px, onV1, N, 2);
      assert(
        c.k === onV1 && (onV1 === 0 || mae(ffFrame(v1, 0), l.px) > c.e * 2),
        `at ${l.when} V1's picture was not f${onV1} (f0 at ${mae(ffFrame(v1, 0), l.px).toFixed(1)}, around f${onV1}: ${c.line})`,
      );
    }
    assert(onV1 > 0, `the check needs a frame other than the first: f${onV1}`);
    // back on V2, on its light copy, for the section
    await p.click('[data-testid=version-picker]');
    await p.waitForSelector('.vpick-list');
    await p.evaluate(() => [...document.querySelectorAll('.vpick-row')].find((e) => e.textContent.trim().startsWith('V2')).click());
    await p.waitForFunction(() => /\/v2\?/.test(document.querySelector('.stage video')?.currentSrc ?? ''), { polling: 100, timeout: 60_000 });
    await videosReady(p);
    // playing a section on repeat across the next change: its first frame is never up either, and it plays on inside
    await p.waitForFunction(() => [...document.querySelectorAll('.side-scroll .note')].some((n) => n.textContent.includes('Music too loud')), {
      timeout: 10_000,
    });
    await p.evaluate(() => {
      const n = [...document.querySelectorAll('.side-scroll .note')].find((e) => e.textContent.includes('Music too loud'));
      if (!n.classList.contains('active')) n.querySelector('.nr')?.click();
    });
    await p.waitForSelector('[data-testid=range-loop]');
    await p.click('[data-testid=range-loop]');
    // under way inside the section (its own seek to the section's start has landed) before the change is watched
    await p.waitForFunction(
      (a, z) => {
        const v = document.querySelector('.stage video');
        const f = Number(document.querySelector('.transport .tc .sub b').textContent);
        return !v.paused && !v.seeking && v.readyState >= 3 && f > a && f < z;
      },
      { polling: 50, timeout: 60_000 },
      section.in,
      section.out,
    );
    await watchLoads();
    await watchSeen(p);
    await pick(p, 'Light 900p');
    const played = await until(
      async () => {
        const x = await seen(p);
        return x.frames.filter((y) => y.src === 'hd' && !y.covered).length > 10 ? x : null;
      },
      async () => `the hd copy to play on: ${JSON.stringify((await seen(p)).frames.slice(-8))}`,
      60_000,
    );
    const inside = (f) => f >= section.in && f <= section.out + 1;
    const out = played.frames.filter((x) => !x.covered && !inside(x.f));
    assert(!out.length, `the picture showed frames outside f${section.in}–f${section.out}: ${JSON.stringify(out)}`);
    assert(
      played.marks.every((x) => x.f === undefined || inside(x.f)),
      `the transport left the section: ${JSON.stringify(played.marks)}`,
    );
    // frame 0 is far from every frame of the section (the section's own frames lie 40 and more from it)
    for (const l of (await looks()).filter((x) => !x.blank && x.when !== 'canplay'))
      assert(
        mae(first, l.px) > 25,
        `at ${l.when}, playing, the picture was the copy's first frame (kept picture ${l.covered ? 'up' : 'not up'}; f0 at ${mae(first, l.px).toFixed(1)})`,
      );
    // Two changes in a row, the second before the first has landed (Auto's 1080p copy, then the 720p one a moment
    // later): the picture kept at the first is the one that stays — the element it would be taken from anew is empty.
    await p.keyboard.press(' ');
    await p.waitForFunction(() => document.querySelector('.stage video').paused, { timeout: 10_000 });
    await videosReady(p);
    await until(async () => !(await p.$('.stage [data-testid=held-frame]')), 'the picture to be the copy’s own');
    const twice = await shownFrame(p);
    await pictureIs(p, v2, twice, 'the hd copy, paused');
    await watchLoads();
    await p.evaluate(async () => {
      const choose = (choice) => {
        localStorage.setItem('vr.quality', JSON.stringify({ choice }));
        window.dispatchEvent(new CustomEvent('vr-prefs', { detail: 'vr.quality' }));
      };
      // the second change the moment the page has taken the first one in (the element got its new source): that
      // source is far from landed — its metadata hasn't come
      const v = document.querySelector('.stage video');
      const taken = new Promise((r) => {
        const o = new MutationObserver(() => {
          o.disconnect();
          r();
        });
        o.observe(v, { attributes: true, attributeFilter: ['src'] });
      });
      choose('original');
      await taken;
      choose('light');
    });
    await p.waitForFunction(
      () => {
        const v = document.querySelector('.stage video');
        return /[?&]p=1(&|$)/.test(v.currentSrc) && v.readyState >= 2 && !v.seeking && !document.querySelector('.stage [data-testid=held-frame]');
      },
      { polling: 100, timeout: 60_000 },
    );
    await pictureIs(p, v2, twice, 'the light copy after two changes');
    const both = await looks();
    // From the first change on (an event the copy before still owed can come first: its picture is its own, uncovered)
    // up to the last source's seek having ended: never an empty box, and the kept picture up at least until the last
    // source has its metadata — it has presented nothing before that. After it, as above, the copy's own frame may be
    // up before the page hears of the seek.
    const whens = both.map((l) => l.when);
    const from = whens.indexOf('emptied');
    const until2 = both.slice(from, whens.lastIndexOf('seeked'));
    const kept = both.slice(from, whens.lastIndexOf('loadedmetadata') + 1);
    assert(
      whens.filter((w) => w === 'emptied').length >= 2 && kept.length >= 3 && kept.every((l) => l.covered) && until2.every((l) => !l.blank),
      `the kept picture stayed up through both changes: ${JSON.stringify(both.map((l) => [l.when, l.covered, l.blank]))}`,
    );
    for (const l of until2) {
      const c = closestFrame(v2, l.px, twice, N, 2);
      assert(c.k === twice, `at ${l.when}, between two changes, the picture was not f${twice} (${c.line})`);
    }
    await p.browserContext().close();
  });

  await check('a change of copy while the timeline is dragged: the picture is back when the copy is there, not when the hand stops', async () => {
    // the copy is there before the page asks: this is about the picture, not the wait for an encode
    await api(`/api/review/${enc(slug)}/versions/2/copies`, 'POST', { id: 'light' });
    await until(async () => (await mediaOf(slug, 2)).copies.find((c) => c.id === 'light')?.url, 'the light copy', 60_000);
    const p = await fresh();
    await openPlayer(p);
    await seekTo(p, 15);
    await pictureIs(p, v2, 15, 'the original');
    // A drag along the timeline on a line that brings the copy slower than the hand moves: every seek waits for bytes,
    // the next ones queue behind it, and the frame the element shows is never the newest one asked for — it trails the
    // hand. Sampled at every paint: is the video kept out of sight with no kept picture over it?
    const net = await p.createCDPSession();
    await net.send('Network.enable');
    await net.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 250_000, uploadThroughput: 1e6 });
    await p.evaluate(() => {
      const v = document.querySelector('.stage video');
      const g = { going: true, changed: false, back: null, samples: [] };
      window.__gesture = g;
      // the new copy's first seek has ended: from here on what it shows is a frame the player asked for
      v.addEventListener(
        'seeked',
        () => {
          if (g.changed && g.back === null) g.back = performance.now();
        },
        true,
      );
      v.addEventListener(
        'emptied',
        () => {
          g.changed = true;
        },
        true,
      );
      const sample = () => {
        if (!g.going) return;
        const cover = v.parentElement.querySelector(':scope > [data-testid=held-frame]:not([hidden])');
        g.samples.push({
          t: performance.now(),
          dark: !cover && getComputedStyle(v).visibility === 'hidden',
          f: Number(document.querySelector('.transport .tc .sub b').textContent),
        });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    const tl = await p.$eval('.timeline canvas', (e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    const xOf = (f) => tl.x + ((f + 0.5) * tl.w) / N;
    const y = tl.y + tl.h / 2;
    await p.mouse.move(xOf(16), y);
    await p.mouse.down();
    let f = 16;
    const drag = async (to, done) => {
      for (; f < to && !(await done()); f += 0.5) {
        await p.mouse.move(xOf(f), y);
        await sleep(12);
      }
    };
    // a few frames along, the copy is chosen; the hand moves on
    await drag(22, async () => false);
    await p.evaluate(() => {
      localStorage.setItem('vr.quality', JSON.stringify({ choice: 'light' }));
      window.dispatchEvent(new CustomEvent('vr-prefs', { detail: 'vr.quality' }));
    });
    // on until the copy has been there for a good while (or the timeline ends: then the check says so)
    await drag(112, () =>
      p.evaluate(() => {
        const g = window.__gesture;
        return g.back !== null && g.samples.filter((x) => x.t > g.back + 250).length >= 20;
      }),
    );
    const g = await p.evaluate(() => {
      window.__gesture.going = false;
      return window.__gesture;
    });
    await p.mouse.up();
    await net.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    assert(g.back !== null, `the copy came while the hand moved (it reached f${Math.round(f)})`);
    assert(/[?&]p=1(&|$)/.test((await srcs(p))[0]), `the light copy took over under the drag: ${await srcs(p)}`);
    // two paints and a little more after the copy's first seek ended the picture is there, and stays while the hand moves
    const late = g.samples.filter((x) => x.t > g.back + 250);
    const dark = late.filter((x) => x.dark);
    assert(late.length >= 20 && late.at(-1).f > late[0].f, `the hand moved on after the copy came: ${late.length} paints, f${late[0]?.f}–f${late.at(-1)?.f}`);
    assert(
      !dark.length,
      `the picture stayed dark while the hand moved: ${dark.length} of ${late.length} paints, until ${Math.round((dark.at(-1)?.t ?? 0) - g.back)} ms after the copy was there (f${dark[0]?.f}–f${dark.at(-1)?.f})`,
    );
    // and when the hand stops, the picture is the transport's frame
    await videosReady(p);
    await pictureIs(p, v2, await shownFrame(p), 'where the drag stopped');
    await p.browserContext().close();
  });

  let slow;
  let cdp;
  /** The line's speed for `slow`, in megabits per second (null: as fast as it comes). */
  const line = (mbps) =>
    cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: mbps ? 20 : 0,
      downloadThroughput: mbps ? (mbps * 1e6) / 8 : -1,
      uploadThroughput: mbps ? 1e6 : -1,
    });
  const go = (p, s) =>
    p.evaluate(
      (hash) => {
        location.hash = hash;
      },
      `#/v/${enc(s)}`,
    );
  const copyAsks = (p, s) =>
    p.reqs
      .filter((r) => r.method === 'POST' && r.url.includes(`/api/review/${enc(s)}/`) && r.url.endsWith('/copies'))
      .map((r) => JSON.parse(r.body).id)
      .sort();
  const whole = (p) =>
    p.evaluate(() => {
      const v = document.querySelector('.stage video');
      const held = document.querySelector('.stage [data-testid=held-frame]');
      const a = held?.getBoundingClientRect();
      const b = v?.getBoundingClientRect();
      return {
        src: v?.getAttribute('src') ?? null,
        held: !!held?.dataset.held && !held.hidden,
        heldOnVideo:
          !!a &&
          !!b &&
          Math.abs(a.left - b.left) < 0.5 &&
          Math.abs(a.top - b.top) < 0.5 &&
          Math.abs(a.width - b.width) < 0.5 &&
          Math.abs(a.height - b.height) < 0.5,
        plays: !!document.querySelector('.playbtn.playing'),
      };
    });
  await check('Auto on a line slower than the lightest copy: it stalls, asks for every lighter copy at once, and loads the lightest whole', async () => {
    slow = await fresh();
    // the app first (its code is then in memory), the slow line after: only the video and small answers feel it
    await slow.goto(`${BASE}/#/`, { waitUntil: 'domcontentloaded' });
    await signedIn(slow);
    const weight = (await mediaOf(teaser, 1)).mbps;
    assert(weight > 0, 'the server says how heavy the version plays');
    cdp = await slow.createCDPSession();
    await cdp.send('Network.enable');
    // a sixth of what the version weighs: less than its lightest copy does
    await line(weight / 6);
    await go(slow, teaser);
    await slow.waitForSelector('.transport');
    await slow.waitForFunction(() => document.querySelector('.stage video')?.readyState >= 1, { timeout: 60_000 });
    assert((await button(slow))?.value === 'auto', 'Auto is the choice');
    assert((await label(slow)) === null, 'the original first: nothing is known of the line yet');
    await slow.keyboard.press(' ');
    const l = await playsKind(slow, 'whole');
    assert(/^Loading the whole video( · \d+ %|…)$/.test(l.text), `the label: ${l.text}`);
    // one stall, one round of asks: both copies, each once (not hd first and light after a second wait)
    assert(copyAsks(slow, teaser).join() === 'hd,light', `asked for: ${copyAsks(slow, teaser).join()}`);
    assert((await button(slow))?.name === 'Playback quality: Auto', 'the choice is still Auto');
    // while it loads: the frame it had stays up, the element holds no source, and it still means to play
    const w = await whole(slow);
    assert(w.src === null, `the element still has a source while the whole video loads: ${w.src}`);
    assert(w.held && w.heldOnVideo, `the frame it had stays up, where the picture is: ${JSON.stringify(w)}`);
    assert(w.plays, 'it was playing: the transport still says so');
    // one download: the whole-file fetch, and nothing of the element's begun after it
    const fetches = mediaAsks(slow, 'fetch');
    assert(fetches.length === 1 && /[?&]p=1(&|$)/.test(fetches[0].url), `one fetch, of the light copy: ${fetches.map((r) => r.url)}`);
    const after = slow.reqs.slice(slow.reqs.indexOf(fetches[0]) + 1).filter((r) => r.type === 'media');
    assert(!after.length, `the element asked for bytes beside the whole-file fetch: ${after.map((r) => r.url)}`);
    await until(
      async () => /· [1-9]\d* %$/.test((await label(slow))?.text ?? ''),
      async () => `the progress to move: ${(await label(slow))?.text}`,
      60_000,
    );
    await slow.hover('[data-testid=quality-label]');
    await shot(slow, 'whole-loading');
    await slow.mouse.move(700, 300);
    // there: it plays on, from memory, and says which copy that is
    await until(
      async () => (await srcs(slow))[0]?.startsWith('blob:'),
      async () => `the whole video to play from memory (${(await label(slow))?.text})`,
      120_000,
    );
    await slow.waitForFunction(() => !document.querySelector('.stage video').paused, { timeout: 10_000 });
    const playing = await label(slow);
    assert(playing?.kind === 'light' && playing.text === 'Light copy · 720p', `the label once it plays: ${JSON.stringify(playing)}`);
    // the kept frame goes once the whole video is on the frame (not before: its own first frame is under it till then)
    await until(async () => !(await slow.$('[data-testid=held-frame]')), 'the kept frame to go when the video is on the frame');
    const kept = await slow.evaluate(() => JSON.parse(localStorage.getItem('vr.line') || 'null'));
    assert(kept && kept.mbps > 0 && kept.mbps < weight, `the line was measured below the version's ${weight} Mbit/s: ${JSON.stringify(kept)}`);
  });

  await check('from memory: playing and seeking anywhere ask the line for nothing, and the picture is the asked frame', async () => {
    const before = mediaAsks(slow).length;
    await slow.evaluate(() => {
      const v = document.querySelector('.stage video');
      if (!v.paused) document.querySelector('.playbtn').click();
    });
    await slow.waitForFunction(() => document.querySelector('.stage video').paused, { timeout: 10_000 });
    for (const n of [104, 3, 61]) {
      await seekTo(slow, n);
      // teaser is V1's picture mirrored: compare with its own file
      await pictureIs(slow, tfile, n, `the whole video on f${n}`);
    }
    await slow.keyboard.press(' ');
    await slow.waitForFunction(() => !document.querySelector('.stage video').paused && document.querySelector('.stage video').currentTime > 2.9, {
      timeout: 10_000,
    });
    await slow.keyboard.press(' ');
    await slow.waitForFunction(() => document.querySelector('.stage video').paused, { timeout: 10_000 });
    await videosReady(slow);
    await pictureIs(slow, tfile, await shownFrame(slow), 'where it was paused');
    const asked = mediaAsks(slow).slice(before);
    assert(!asked.length, `the line was asked for video bytes after the whole video was there: ${asked.map((r) => `${r.type} ${r.url}`)}`);
  });

  await check('the next video starts that way without a stall; the load can be stopped, and it streams then', async () => {
    // slower still, so the load is under way for as long as this looks at it
    await line(0.15);
    await go(slow, other);
    const l = await playsKind(slow, 'whole');
    assert(/^Loading the whole video/.test(l.text), `the label: ${l.text}`);
    assert(copyAsks(slow, other).join() === 'hd,light', `both copies asked for at once, nothing played: ${copyAsks(slow, other).join()}`);
    assert((await button(slow))?.value === 'auto', 'by Auto');
    assert(!(await whole(slow)).plays, 'nothing played');
    await slow.click('[data-testid=quality-stop]');
    await until(async () => /[?&]p=1(&|$)/.test((await whole(slow)).src ?? ''), 'the light copy to stream after Stop');
    const streams = await label(slow);
    assert(streams?.kind === 'light' && !/Loading/.test(streams.text), `the label after Stop: ${JSON.stringify(streams)}`);
    await until(
      () => slow.stopped.some((r) => r.type === 'fetch' && r.url.includes(`/media/${enc(other)}/`) && /ABORTED/.test(r.why)),
      () => `Stop to end the fetch: ${JSON.stringify(slow.stopped)}`,
    );
  });

  await check('a change of version ends the load; leaving the player frees what was loaded', async () => {
    await go(slow, slug);
    await playsKind(slow, 'whole');
    const from = slow.reqs.findIndex((r) => r.type === 'fetch' && r.url.includes(`/media/${enc(slug)}/v2?`));
    assert(from >= 0, 'V2’s light copy is being fetched whole');
    assert(!slow.reqs.slice(from).some((r) => r.type === 'media'), 'the element streamed beside it');
    await slow.click('[data-testid=version-picker]');
    await slow.waitForSelector('.vpick-list');
    await slow.evaluate(() => [...document.querySelectorAll('.vpick-row')].find((e) => e.textContent.trim().startsWith('V1')).click());
    await until(
      () => slow.stopped.some((r) => r.type === 'fetch' && r.url.includes(`/media/${enc(slug)}/v2?`) && /ABORTED/.test(r.why)),
      () => `V2's fetch to end with the change of version: ${JSON.stringify(slow.stopped)}`,
    );
    // V1 loads in its place; with the line back, it is there and plays from memory
    await until(() => slow.reqs.some((r) => r.type === 'fetch' && r.url.includes(`/media/${enc(slug)}/v1?`)), 'V1’s light copy to be fetched');
    await line(null);
    const blob = await until(
      async () => {
        const u = (await srcs(slow))[0];
        return u?.startsWith('blob:') ? u : null;
      },
      'V1 to play from memory',
      60_000,
    );
    // whether an object URL still names its bytes: a video element can load it, or can't
    const loads = (u) =>
      slow.evaluate(
        (u) =>
          new Promise((done) => {
            const v = document.createElement('video');
            v.onloadedmetadata = () => done(true);
            v.onerror = () => done(false);
            v.src = u;
          }),
        u,
      );
    assert((await loads(blob)) === true, 'the loaded video is in memory');
    await slow.evaluate(() => {
      location.hash = '#/';
    });
    await slow.waitForSelector('.lib');
    await until(async () => !(await loads(blob)), 'its memory to be given back when the player is left');
  });

  await check('a whole-file fetch the other origin refuses: the copy streams as before, without a word', async () => {
    const p = await fresh();
    // a line known to be slower than any copy, and a media host that doesn't let the page read its bytes
    await p.evaluateOnNewDocument(() => localStorage.setItem('vr.line', JSON.stringify({ mbps: 0.3, at: Date.now(), starved: Date.now() })));
    await p.setRequestInterception(true);
    p.on('request', (r) => (r.resourceType() === 'fetch' && /\/media\//.test(r.url()) ? r.abort('accessdenied') : r.continue()));
    const errorsBefore = errors.length;
    await openPlayer(p);
    await until(
      async () => /[?&]p=1(&|$)/.test((await srcs(p))[0] ?? ''),
      async () => `the light copy to stream (${await srcs(p)})`,
    );
    assert(mediaAsks(p, 'fetch').length === 1, `tried once, not again: ${mediaAsks(p, 'fetch').length}`);
    const l = await label(p);
    assert(l?.kind === 'light' && !/Loading/.test(l.text), `the label: ${JSON.stringify(l)}`);
    assert(!(await p.$('.toast, [role=alert]')), 'it said something about it');
    await p.keyboard.press(' ');
    await p.waitForFunction(() => !document.querySelector('.stage video').paused && document.querySelector('.stage video').currentTime > 0.3, {
      timeout: 20_000,
    });
    assert(errors.length === errorsBefore, `page errors: ${errors.slice(errorsBefore).join(' | ')}`);
    await p.browserContext().close();
  });

  await check('a still the server refuses (its count used up): the copy’s picture stays, the label says so, and nothing more is asked', async () => {
    const p = await fresh();
    await p.evaluateOnNewDocument(() => localStorage.setItem('vr.quality', JSON.stringify({ choice: 'light' })));
    await p.setRequestInterception(true);
    p.on('request', (r) =>
      /\/frame\?.*size=still/.test(r.url())
        ? r.respond({ status: 429, headers: { 'retry-after': '600' }, contentType: 'application/json', body: '{"error":"too many new frames"}' })
        : r.continue(),
    );
    const errorsBefore = errors.length;
    await openPlayer(p);
    await playsKind(p, 'light');
    await until(() => stillAsks(p).length === 1, 'the first rest to ask for its frame');
    await seekTo(p, 12);
    await pictureIs(p, v2, 12, 'the copy’s own picture');
    // a rest's time and more: nothing is up, and nothing was asked again
    await p.evaluate(() => new Promise((r) => setTimeout(r, 1200)));
    assert(!(await p.$('.stage [data-testid=original-still]')), 'a still although the server refused');
    const l = await label(p);
    assert(l?.text === 'Light copy · 720p' && l.shows === null, `the label says what is on screen: ${JSON.stringify(l)}`);
    assert(stillAsks(p).length === 1, `asked again within the time the server named: ${stillAsks(p).length} asks`);
    assert(!(await p.$('.toast, [role=alert]')), 'it said something about it');
    assert(errors.length === errorsBefore, `page errors: ${errors.slice(errorsBefore).join(' | ')}`);
    await p.browserContext().close();
  });

  await check('in German', async () => {
    const de = await fresh(DESKTOP, 'de');
    await openPlayer(de);
    await until(
      async () => (await button(de))?.name === 'Wiedergabequalität: Auto',
      async () => `the button: ${(await button(de))?.name}`,
    );
    const words = await openMenu(de);
    assert(words.join(' | ') === 'Auto | Original | Light 900p | Light 720p', `the menu: ${words.join(' | ')}`);
    await de.keyboard.press('Escape');
    await pick(de, 'Light 720p');
    await playsKind(de, 'light');
    await videosReady(de);
    const l = await labelPlaying(de);
    assert(l?.text === 'Light-Kopie · 720p', `the label while it plays: ${l?.text}`);
    await until(
      async () => (await label(de))?.text === 'Originalbild',
      async () => `the rested frame's label: ${(await label(de))?.text}`,
    );
    await shot(de, 'german');
    await de.browserContext().close();
  });

  await check('at a phone’s width the choice is behind More; the label and the row fit', async () => {
    const ph = await fresh(PHONE);
    await openPlayer(ph);
    // a press lands only on what has come to rest: the popover and the list of choices slide in
    const inPlace = (sel) =>
      ph.waitForFunction(
        (sel) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const moving = document.getAnimations().some((a) => {
            const t = a.effect?.target;
            return (a.playState === 'running' || a.pending) && t instanceof Element && (t.contains(el) || el.contains(t));
          });
          return !moving && r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth;
        },
        { polling: 100, timeout: 15_000 },
        sel,
      );
    await inPlace('[data-testid=ptools-more]');
    await ph.click('[data-testid=ptools-more]');
    await ph.waitForSelector('.pt-more');
    await inPlace('.pt-more');
    const row = await ph.evaluateHandle(() => [...document.querySelectorAll('.pt-more .pt-row')].find((r) => r.textContent.includes('Playback quality')));
    assert(await row.evaluate((r) => !!r), 'no Playback quality row behind More');
    for (const wider of [false, true]) {
      // Linux sets letters a little wider than a Mac
      await ph.evaluate((w) => document.documentElement.style.setProperty('letter-spacing', w ? '0.04em' : ''), wider);
      const fit = await row.evaluate((r) => {
        const box = r.getBoundingClientRect();
        const kids = [...r.children].map((c) => c.getBoundingClientRect());
        return { in: box.left >= 0 && box.right <= innerWidth, apart: kids.length < 2 || kids[0].right <= kids[1].left + 0.5, w: innerWidth, right: box.right };
      });
      assert(fit.in && fit.apart, `the row doesn't fit${wider ? ' with wider letters' : ''}: ${JSON.stringify(fit)}`);
    }
    await ph.evaluate(() => document.documentElement.style.removeProperty('letter-spacing'));
    await (await row.$('.select')).click();
    await ph.waitForSelector('[role=option]');
    await inPlace('[role=listbox]');
    await shot(ph, 'phone-choice');
    const options = await ph.$$('[role=option]');
    const names = await Promise.all(options.map((o) => o.evaluate((e) => e.textContent.trim())));
    assert(names.includes('Light 720p'), `the choices: ${names.join(' | ')}`);
    await options[names.indexOf('Light 720p')].click();
    const l = await playsKind(ph, 'light');
    assert(/^(Light copy · 720p|Original frame)$/.test(l.text), `the label: ${l.text}`);
    await until(async () => {
      if (!(await ph.$('.pt-more'))) return true;
      await ph.keyboard.press('Escape');
      return false;
    }, 'More to close');
    await settle(ph);
    const where = await ph.evaluate(() => {
      const l = document.querySelector('[data-testid=quality-label]').getBoundingClientRect();
      const s = document.querySelector('.stage').getBoundingClientRect();
      return {
        inStage: l.left >= s.left && l.right <= s.right && l.top >= s.top && l.bottom <= s.bottom,
        scroll: document.documentElement.scrollWidth,
        w: innerWidth,
      };
    });
    assert(where.inStage, 'the label stands outside the stage');
    assert(where.scroll <= where.w, `the page scrolls sideways: ${where.scroll} of ${where.w}`);
    // rested on its frame, the original's lies over the phone's picture too, and the label that says so fits as well
    assert((await stillIs(ph, v2, await ph.$eval('.ptc .sub b', (e) => Number(e.textContent)), 'on a phone')).onVideo, 'the still left the picture');
    const said = await until(async () => {
      const x = await label(ph);
      return x?.shows === 'original-frame' ? x : null;
    }, 'the phone’s label to say Original frame');
    assert(said.text === 'Original frame', `the label: ${said.text}`);
    await shot(ph, 'phone-label');
    await ph.browserContext().close();
  });

  await check('a review link that doesn’t offer the original: Full quality or a light copy, under the link’s own path', async () => {
    const g = await fresh();
    await g.goto(`${BASE}/g/${link.token}`, { waitUntil: 'domcontentloaded' });
    await g.waitForSelector('[data-testid=g-player]');
    await videosReady(g);
    const words = await until(async () => ((await g.$('[data-testid=quality]')) ? openMenu(g) : null), 'the link’s quality menu', 30_000);
    assert(words.join(' | ') === 'Auto | Full quality | Light 900p | Light 720p', `the menu: ${words.join(' | ')}`);
    await g.keyboard.press('Escape');
    await until(async () => !(await g.$('[role=menu]')), 'the menu to close');
    await g.evaluate(() => document.activeElement?.blur());
    const tc = '.g-transport .tc .sub b';
    for (let i = 0; i < 9; i++) await g.keyboard.press('ArrowRight');
    await until(async () => (await shownFrame(g, tc)) === 9, 'the link’s transport on f9');
    await pick(g, 'Light 720p');
    const l = await playsKind(g, 'light');
    assert(l.text === 'Light copy · 720p', `the label: ${l.text}`);
    await videosReady(g);
    const src = (await srcs(g))[0];
    assert(src.includes(`/media/g/${link.token}/`) && /[?&]p=1(&|$)/.test(src), `the link's own light copy: ${src}`);
    assert((await shownFrame(g, tc)) === 9, `the transport moved to f${await shownFrame(g, tc)}`);
    await pictureIs(g, v2, 9, 'the link’s light copy');
    await shot(g, 'link');
    await g.browserContext().close();
  });

  await check('a review link on a line slower than its lightest copy loads it whole too, by its own path; a link shows no frame of the original', async () => {
    const g = await fresh();
    await g.evaluateOnNewDocument(() => localStorage.setItem('vr.line', JSON.stringify({ mbps: 0.3, at: Date.now(), starved: Date.now() })));
    await g.goto(`${BASE}/g/${link.token}`, { waitUntil: 'domcontentloaded' });
    await g.waitForSelector('[data-testid=g-player]');
    await until(
      async () => (await srcs(g))[0]?.startsWith('blob:'),
      async () => `the link's video to play from memory (${await srcs(g)})`,
      60_000,
    );
    const fetched = mediaAsks(g, 'fetch');
    assert(
      fetched.length === 1 && fetched[0].url.includes(`/media/g/${link.token}/`) && /[?&]p=1(&|$)/.test(fetched[0].url),
      `one fetch, by the link's own path: ${fetched.map((r) => r.url)}`,
    );
    assert(!mediaAsks(g, 'media').length, `the element streamed beside it: ${mediaAsks(g, 'media').map((r) => r.url)}`);
    await videosReady(g);
    await g.evaluate(() => document.activeElement?.blur());
    const tc = '.g-transport .tc .sub b';
    for (let i = 0; i < 7; i++) await g.keyboard.press('ArrowRight');
    await until(async () => (await shownFrame(g, tc)) === 7, 'the link’s transport on f7');
    await pictureIs(g, v2, 7, 'the link’s whole video');
    // rested there for a rest's time and more: a link has no frame route, so none is asked for and the label stays
    await g.evaluate(() => new Promise((r) => setTimeout(r, 1200)));
    assert(!stillAsks(g).length && !(await g.$('.stage [data-testid=original-still]')), 'a review link asked for a frame of the original');
    const l = await label(g);
    assert(l?.text === 'Light copy · 720p', `the label: ${JSON.stringify(l)}`);
    await g.browserContext().close();
  });

  await check('no page errors', async () => {
    assert(!errors.length, errors.join('\n'));
  });
} catch (e) {
  crashed(e, srv);
} finally {
  await finish(LABEL, { browser, servers: [srv] });
}
