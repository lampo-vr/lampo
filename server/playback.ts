// What the browser plays: a version's own bytes, or a proxy. Playback proxies are H.264 with a keyframe every
// 10 frames and no B-frames, so every seek and frame step decodes at most 9 frames (renders often have 100+ frames
// between keyframes: 100–170 ms per step). Frame-exact: every frame keeps its timestamp. Screenshots and analysis
// always use the original bytes.
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { heavy, jobRoom, PRIORITY, QueueFullError } from '../lib/jobs.ts';
import { cacheDir, slugify } from '../lib/paths.ts';
import { FFMPEG, FFPROBE, MEDIA_TIMEOUT_MS, run } from '../lib/probe.ts';
import { pruneDir } from '../lib/prune.ts';
import { renderKey } from '../lib/renderKey.ts';
import { boundToWorkspace, wsKey } from '../lib/scope.ts';
import { ensureSplice, spliceKey } from '../lib/splice.ts';
import { SIGNED_URL_SECONDS, storage } from '../lib/storage/index.ts';
import * as store from '../lib/store.ts';
import type { MediaCopy, MediaInfo, MediaMeta, Review, Version } from '../lib/types.ts';
import type { Broadcast } from './events.ts';
import { attachment, fail, GUEST_PATH, queryOr } from './http.ts';

/** How soon a copy the full job queue had no room for is asked for again, and how long the wait may grow (tests lower it). */
export const COPY_RETRY = { firstMs: 5000, maxMs: 60_000 };

const BROWSER_CODECS = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1']);
const SCRUB_GOP = 10;
const AUDIO_COPY = new Set(['aac', 'mp3', 'opus', 'alac', 'ac3', 'eac3']);

function proxyArgs(src: string, out: string, meta: MediaMeta = {}): string[] {
  const color = meta.color_space ? ['-colorspace', meta.color_space, ...(meta.color_range ? ['-color_range', meta.color_range] : [])] : [];
  const audio = meta.audio?.codec && AUDIO_COPY.has(meta.audio.codec) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '256k'];
  return [
    ...['-v', 'error', '-i', src, '-map', '0:v:0', '-map', '0:a:0?'],
    ...['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-g', String(SCRUB_GOP), '-keyint_min', String(SCRUB_GOP), '-sc_threshold', '0', '-bf', '0'],
    ...['-pix_fmt', 'yuv420p', ...color, '-fps_mode', 'passthrough', ...audio, '-movflags', '+faststart', '-y', out],
  ];
}

/**
 * The light copies (lib/types.ts MediaInfo `copies`, `phone`): the scrub copy is made for judging a picture on a big
 * screen — full size at CRF 14, a keyframe every 10 frames — which is 30 to 130 Mbit/s for a grainy 1080p render, and a
 * render's own bytes are often 20 to 40: more than a phone's connection carries, and more than a reviewer's line far
 * from the server does (their play stalled). A light copy is the version scaled to fit its rung's long side at CRF 23,
 * with the same keyframes, no B-frames and every frame at its own time, so stepping and seeking stay frame-exact; only
 * the picture is compressed, and everything made from a frame (screenshots, drawings, Auto-check, the diff) still reads
 * the version's own bytes. Heaviest first:
 * - `hd`: at most 1920 px on the long side (a version within that keeps its size), for versions bigger than the
 *   `light` rung shows;
 * - `light`: at most PHONE_SIDE — the phone's copy, in `phone/` as before any other rung existed (2–12 Mbit/s for the
 *   grainy render above), for versions of PHONE_FROM and more on the long side.
 * Never for a partial render (it plays as the whole it makes); smaller versions play as they are.
 */
export const PHONE_SIDE = 1280;
const PHONE_FROM = 1000;
export type CopyId = MediaCopy['id'];
interface Rung {
  id: CopyId;
  /** Where its bytes live in the storage: `<dir>/<renderKey>.mp4`. */
  dir: string;
  /** The most its long side has. */
  side: number;
  /** The long side a version needs to get this rung. */
  from: number;
  /** Its URL: the media URL with this query (one URL, one set of bytes). */
  query: string;
}
export const LIGHT_COPIES: readonly Rung[] = [
  { id: 'hd', dir: 'hd', side: 1920, from: PHONE_SIDE + 1, query: 'c=hd' },
  { id: 'light', dir: 'phone', side: PHONE_SIDE, from: PHONE_FROM, query: 'p=1' },
];
const rungOf = (id: CopyId): Rung => LIGHT_COPIES.find((r) => r.id === id) as Rung;
/**
 * A light copy is offered in the original's place only when it is clearly lighter than what would play instead: at
 * most this share of its bytes. Beside a scrub copy (the same recipe at CRF 14) every rung is; beside a render that
 * plays as it is (short keyframe gaps, already light) a copy at the same size can come out as heavy as the render.
 */
export const WORTH_SHARE = 0.7;
/** What a player sends to ask for a light copy (POST …/copies): which rung. */
export const CopyAsk = z.object({ id: z.enum(['hd', 'light']) });

/** A light copy's frame size: the version's, scaled to fit `side`, in even pixels (H.264's chroma). */
export function copySize(w: number, h: number, side: number): [number, number] {
  const k = Math.min(1, side / Math.max(w, h, 1));
  const even = (x: number) => Math.max(2, Math.round((x * k) / 2) * 2);
  return [even(w), even(h)];
}
/** A phone copy's frame size (the `light` rung's). */
export const phoneSize = (w: number, h: number): [number, number] => copySize(w, h, PHONE_SIDE);

function lightArgs(src: string, out: string, meta: MediaMeta = {}, size: [number, number] = [PHONE_SIDE, PHONE_SIDE]): string[] {
  const color = meta.color_space ? ['-colorspace', meta.color_space, ...(meta.color_range ? ['-color_range', meta.color_range] : [])] : [];
  return [
    ...['-v', 'error', '-i', src, '-map', '0:v:0', '-map', '0:a:0?', '-vf', `scale=${size[0]}:${size[1]}`],
    ...['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-g', String(SCRUB_GOP), '-keyint_min', String(SCRUB_GOP), '-sc_threshold', '0', '-bf', '0'],
    ...['-pix_fmt', 'yuv420p', ...color, '-fps_mode', 'passthrough', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-y', out],
  ];
}

/** How much each folder of playback copies on this disk may hold (tests lower it). */
export const COPY_CACHE = { bytes: 8e9 };
// Keep the proxy cache bounded: oldest first until under the cap — never the copy just made (`made`): one bigger than
// the cap deleted itself, and was encoded again on every ask.
const pruneProxies = (made: string) => pruneDir(path.dirname(made), COPY_CACHE.bytes, (f) => f.endsWith('.mp4') && f !== path.basename(made));

/** Bytes the player may be served: a storage key, and the local file when there is one on this disk. */
export interface Source {
  key: string;
  file: string | null;
}

/** Where a version plays from right now. `orig` is set when `main` is the scrub copy. */
export interface Playable {
  main: Source | null;
  orig?: Source;
  ready: boolean;
  preparing?: boolean;
  /** Its copy waits for room in the workspace's full job queue (lib/jobs.ts): asked for again by the server itself. */
  busy?: boolean;
  proxy?: boolean;
  scrub?: MediaInfo['scrub'];
  error?: string;
}

export interface Playback {
  playable(review: Review, ver: Version, opts?: { build?: boolean }): Playable;
  /**
   * A copy to hand out instead of the version's own bytes (review links that don't offer the original, "Preview"
   * downloads): the scrub copy, or the proxy of a codec browsers can't play. Made on demand whatever the render's
   * keyframe gaps; `preparing` until it exists. Never the original.
   */
  preview(review: Review, ver: Version): Playable;
  /** One URL, one set of bytes (the browser caches ranges per URL): the scrub proxy only behind ?s=1. */
  served(p: Playable, req: Request): Source;
  mediaQuery(ver: Version, p: Playable): string;
  /**
   * `phone`: the version's phone copy when a phone asked and it is there (its URL is the media URL with `p=1`).
   * `light`: what `light()` found, told as `mbps` and `copies`.
   */
  mediaInfo(slug: string, ver: Version, p: Playable, phone?: Source | null, light?: Light): MediaInfo;
  /**
   * A light copy of a version (LIGHT_COPIES): its bytes once they exist, else null — and with `build` (a phone asked
   * for the version, or a player said it needs the copy), made as the scrub copy is, once. Never for a partial render
   * (it plays as the whole it makes) or a version smaller than the rung is for.
   */
  copy(review: Review, ver: Version, id: CopyId, build: boolean): Source | null;
  /** The `light` rung, as a phone gets it. */
  phone(review: Review, ver: Version, build: boolean): Source | null;
  /**
   * What a player may play of a version and how heavy it is: the megabits per second of what `p` plays, and the light
   * copies that are there, being made or can be made — heaviest first, without the ones that failed or came out no
   * lighter than what they would stand in for (WORTH_SHARE). `phone`: a phone asks, which is told of its own copy
   * whatever its weight, as before. Reads only; nothing is made by it.
   */
  light(review: Review, ver: Version, p: Playable, opts?: { phone?: boolean }): Light;
  /** A copy's query: its own URL, so its bytes never mix with another copy's ranges in a browser's cache. */
  copyQuery(ver: Version, id: CopyId): string;
  /** The phone copy's query (`copyQuery` of the `light` rung). */
  phoneQuery(ver: Version): string;
  /** Which light copy a media request asks for (`p=1`: light, `c=hd`: hd), or null. */
  wantsCopy(req: Request): CopyId | null;
}

/** A version's light copies as `light()` found them: a route gives each one that is there its URL (`copiesAt`). */
export interface Light {
  /** Megabits per second of what plays now (bytes × 8 / duration); absent when the storage can't say its size. */
  mbps?: number;
  copies: { id: CopyId; width: number; height: number; ready: boolean; making: boolean; mbps?: number }[];
}

/** `Light.copies` for a client: each at `base` + its query once it is there (`base`: the version's media URL, no query). */
export const copiesAt = (playback: Playback, base: string, ver: Version, light: Light): MediaCopy[] =>
  light.copies.map((c) => ({
    id: c.id,
    url: c.ready ? `${base}${playback.copyQuery(ver, c.id)}` : null,
    ...(c.making ? { making: true } : {}),
    width: c.width,
    height: c.height,
    ...(c.mbps !== undefined ? { mbps: c.mbps } : {}),
  }));

// The longest keyframe gap is a property of the bytes, so it is kept on disk by hash: after a restart a render with
// short keyframe gaps plays natively right away, instead of being downloaded from remote storage to be probed again.
const gopFile = (hash: string) => path.join(cacheDir(), 'gop', `${hash}.json`);
// So is a rung found not worth keeping for a render (its copy came out no lighter than the render that plays as it
// is): kept by render, so the copy isn't encoded again on every ask only to be thrown away again.
const droppedFile = (render: string) => path.join(cacheDir(), 'copies', `${render}.json`);

export function createPlayback(broadcast: Broadcast): Playback {
  // Longest run of frames between keyframes, from packet flags only (no decoding).
  const gopMemo = new Map<string, number>();
  function knownGop(hash: string): number | undefined {
    const memo = gopMemo.get(wsKey(hash));
    if (memo !== undefined) return memo;
    try {
      const { gop } = JSON.parse(fs.readFileSync(gopFile(hash), 'utf8')) as { gop?: unknown };
      if (typeof gop === 'number' && Number.isInteger(gop) && gop > 0) {
        gopMemo.set(wsKey(hash), gop);
        return gop;
      }
    } catch {}
    return undefined;
  }
  async function maxGop(file: string, hash: string): Promise<number> {
    const memo = knownGop(hash);
    if (memo !== undefined) return memo;
    const { stdout } = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=flags', '-of', 'csv=p=0', file], {
      maxBuffer: 1 << 28,
    });
    let gap = 0;
    let worst = 0;
    for (const line of stdout.toString().split('\n')) {
      if (!line) continue;
      if (line.includes('K')) gap = 0;
      else worst = Math.max(worst, ++gap);
    }
    gopMemo.set(wsKey(hash), worst + 1);
    fs.mkdirSync(path.dirname(gopFile(hash)), { recursive: true });
    fs.writeFileSync(gopFile(hash), JSON.stringify({ gop: worst + 1 }));
    return worst + 1;
  }

  const proxyJobs = new Set<string>();
  const proxyFailed = new Set<string>();
  // Copies a full job queue had no room for, by key: asked for again by the server itself, after 5 s and then twice as
  // long each time up to a minute, and announced once when queued — never by every request that finds them missing
  // (each announcement made every open player ask again, and ask again: a refetch loop for as long as the queue was full).
  const waitingRoom = new Map<string, { delay: number; timer: NodeJS.Timeout }>();
  /** Whether there is room for the copy (a place kept for what a player waits on); if not, it waits for some. */
  function roomFor(key: string, build: () => void, slug: string): boolean {
    const k = wsKey(key);
    if (waitingRoom.has(k)) return false;
    if (jobRoom(undefined, { reserved: true })) return true;
    const later = (delay: number) => {
      const timer = setTimeout(
        boundToWorkspace(() => {
          if (!jobRoom(undefined, { reserved: true })) return later(Math.min(delay * 2, COPY_RETRY.maxMs));
          waitingRoom.delete(k);
          build();
          broadcast('review', { slug });
        }),
        delay,
      );
      timer.unref();
      waitingRoom.set(k, { delay, timer });
    };
    later(COPY_RETRY.firstMs);
    return false;
  }
  const waitsForRoom = (key: string): boolean => waitingRoom.has(wsKey(key));

  // Built on this disk, then handed to storage (remote stores upload it; locally it simply stays in cache/).
  function buildProxy(
    review: Review,
    ver: Version,
    key: string,
    {
      onlyIfLongGop,
      args = proxyArgs,
      keep,
    }: {
      onlyIfLongGop: boolean;
      args?: (src: string, out: string, meta?: MediaMeta) => string[];
      /** Asked once the copy is encoded, with the render's file and the copy's: false throws the copy away unstored. */
      keep?: (file: string, made: string) => Promise<boolean>;
    },
  ): boolean {
    if (proxyJobs.has(wsKey(key))) return true;
    if (proxyFailed.has(wsKey(key))) return false;
    if (!roomFor(key, () => buildProxy(review, ver, key, { onlyIfLongGop, args, keep }), slugify(review.video))) return false;
    proxyJobs.add(wsKey(key));
    const out = storage().localPath(key);
    heavy(
      async () => {
        const file = await store.ensureVersionFile(review, ver.v);
        if (!file) throw new Error(`the bytes of v${ver.v} are gone`);
        if (onlyIfLongGop && (await maxGop(file, renderKey(ver))) <= 15) return;
        fs.mkdirSync(path.dirname(out), { recursive: true });
        // A scrub copy of a long render legitimately takes a while: 3 s of wall clock per second of video at least.
        await run(FFMPEG, args(file, `${out}.tmp.mp4`, review.meta), { nice: 5, timeout: Math.max(MEDIA_TIMEOUT_MS, review.duration * 3000) });
        if (keep && !(await keep(file, `${out}.tmp.mp4`))) return fs.rmSync(`${out}.tmp.mp4`, { force: true });
        fs.renameSync(`${out}.tmp.mp4`, out);
        await storage().commit(key, 'video/mp4');
        // the video was deleted while its copy was made (what its deletion took from storage didn't have it yet): owed
        // like the rest, so a bucket that refuses now is asked again later (store.finishRemovals)
        if (!store.renderKept(renderKey(ver))) await store.removeOwed([key]);
        pruneProxies(out);
      },
      PRIORITY.scrub,
      { reserved: true },
    )
      .then(
        () => true,
        (e: Error) => {
          if (e instanceof QueueFullError) return false; // not reached: room was asked for first
          proxyFailed.add(wsKey(key));
          fs.rmSync(`${out}.tmp.mp4`, { force: true });
          // the video removed while its scrub copy waited or ran (the sample during its warm-up): nothing to say
          if (store.loadReview(slugify(review.video))) console.error('proxy failed', e.message);
          return true;
        },
      )
      .then((ended) => {
        proxyJobs.delete(wsKey(key));
        if (ended) broadcast('review', { slug: slugify(review.video) });
      });
    return true;
  }

  // A partial render plays as the whole video it makes (lib/splice.ts), put together in the scrub copy's place.
  function buildSplice(review: Review, ver: Version, key: string): boolean {
    if (proxyJobs.has(wsKey(key))) return true;
    if (proxyFailed.has(wsKey(key))) return false;
    if (!roomFor(key, () => buildSplice(review, ver, key), slugify(review.video))) return false;
    proxyJobs.add(wsKey(key));
    heavy(() => ensureSplice(review, ver), PRIORITY.scrub, { reserved: true })
      .then(
        () => true,
        (e: Error) => {
          if (e instanceof QueueFullError) return false; // not reached: room was asked for first
          proxyFailed.add(wsKey(key));
          console.error('splice failed', e.message);
          return true;
        },
      )
      .then((ended) => {
        proxyJobs.delete(wsKey(key));
        if (ended) broadcast('review', { slug: slugify(review.video) });
      });
    return true;
  }
  /** A copy a player needs and doesn't have yet: being made, or waiting for room in the job queue. */
  const notYet = (key: string): Playable => ({ main: null, ready: false, preparing: true, ...(waitsForRoom(key) ? { busy: true } : {}) });
  function partPlayable(review: Review, ver: Version): Playable {
    const key = spliceKey(ver);
    if (storage().has(key)) return { main: copy(key), ready: true, scrub: 'ready' };
    if (proxyFailed.has(wsKey(key))) return { main: null, ready: false, error: 'this part could not be put together with the version it patches' };
    buildSplice(review, ver, key);
    return notYet(key);
  }

  const copy = (key: string): Source => {
    const file = storage().localPath(key);
    return { key, file: fs.existsSync(file) ? file : null };
  };
  const GONE: Playable = { main: null, ready: false, error: 'the bytes of this version are gone' };

  // A scrub proxy when ready, the version's own bytes meanwhile; ProRes & co. only play through their proxy.
  // Scrub copies are made for the latest render, and for older ones once they're played.
  function playable(review: Review, ver: Version, { build = ver.v === review.versions.at(-1)?.v } = {}): Playable {
    if (!store.versionAvailable(review, ver.v)) return GONE;
    if (ver.part) return partPlayable(review, ver);
    const s = storage();
    const src = versionOriginal(review, ver);
    if (!BROWSER_CODECS.has(review.meta?.codec || 'h264')) {
      const key = `proxies/${renderKey(ver)}.mp4`;
      if (s.has(key)) return { main: copy(key), ready: true, proxy: true, scrub: 'ready' };
      buildProxy(review, ver, key, { onlyIfLongGop: false });
      return notYet(key);
    }
    const key = `scrub/${renderKey(ver)}.mp4`;
    if (s.has(key)) return { main: copy(key), orig: src, ready: true, scrub: 'ready' };
    const gop = knownGop(renderKey(ver));
    if (gop !== undefined && gop <= 15) return { main: src, ready: true, scrub: 'native' };
    if (!build || proxyFailed.has(wsKey(key))) return { main: src, ready: true, scrub: null };
    // the version's own bytes play meanwhile; only scrubbing waits for the copy
    if (!buildProxy(review, ver, key, { onlyIfLongGop: true })) return { main: src, ready: true, scrub: null, ...(waitsForRoom(key) ? { busy: true } : {}) };
    return { main: src, ready: true, scrub: 'building' };
  }

  // The scrub copy doubles as the preview: H.264 with every frame at its own time, so a client's player stays
  // frame-exact on it. A render with short keyframe gaps gets one too, just for handing out. Keyed like the player's
  // (renderKey: two renders can share a hash), so a render played and shared is transcoded and stored once.
  function preview(review: Review, ver: Version): Playable {
    if (ver.part || !BROWSER_CODECS.has(review.meta?.codec || 'h264')) return playable(review, ver, { build: true });
    if (!store.versionAvailable(review, ver.v)) return GONE;
    const key = `scrub/${renderKey(ver)}.mp4`;
    if (storage().has(key)) return { main: copy(key), ready: true, scrub: 'ready' };
    if (proxyFailed.has(wsKey(key))) return { main: null, ready: false, error: 'no preview of this version could be made' };
    buildProxy(review, ver, key, { onlyIfLongGop: false });
    return notYet(key);
  }

  // Rungs dropped for a render (droppedFile), by render.
  const droppedMemo = new Map<string, Set<CopyId>>();
  function dropped(render: string): Set<CopyId> {
    const memo = droppedMemo.get(wsKey(render));
    if (memo) return memo;
    const set = new Set<CopyId>();
    try {
      const { dropped: ids } = JSON.parse(fs.readFileSync(droppedFile(render), 'utf8')) as { dropped?: unknown };
      if (Array.isArray(ids)) for (const r of LIGHT_COPIES) if (ids.includes(r.id)) set.add(r.id);
    } catch {}
    droppedMemo.set(wsKey(render), set);
    return set;
  }
  function drop(render: string, id: CopyId): void {
    const set = dropped(render).add(id);
    fs.mkdirSync(path.dirname(droppedFile(render)), { recursive: true });
    fs.writeFileSync(droppedFile(render), JSON.stringify({ dropped: [...set] }));
  }

  const browserPlays = (review: Review): boolean => BROWSER_CODECS.has(review.meta?.codec || 'h264');
  const rungFits = (ver: Version, rung: Rung): boolean => !ver.part && Math.max(ver.width || 0, ver.height || 0) >= rung.from;
  const rungKey = (ver: Version, rung: Rung): string => `${rung.dir}/${renderKey(ver)}.mp4`;

  function lightCopy(review: Review, ver: Version, id: CopyId, build: boolean): Source | null {
    const rung = rungOf(id);
    if (!rungFits(ver, rung) || !store.versionAvailable(review, ver.v)) return null;
    const key = rungKey(ver, rung);
    if (storage().has(key)) return copy(key);
    if (!build || dropped(renderKey(ver)).has(id)) return null;
    const size = copySize(ver.width, ver.height, rung.side);
    buildProxy(review, ver, key, {
      onlyIfLongGop: false,
      args: (src, out, meta) => lightArgs(src, out, meta, size),
      // The phone's rung is kept whatever it weighs (a phone is told of it as ever). Any other must be worth its
      // place: beside a scrub copy or a proxy (this recipe at CRF 14, full size) it always is; a render that plays as
      // it is (short keyframe gaps) can be as light as its copy, which is then dropped and remembered.
      keep:
        id === 'light'
          ? undefined
          : async (file, made) => {
              if (!browserPlays(review) || (await maxGop(file, renderKey(ver))) > 15) return true;
              if (fs.statSync(made).size <= fs.statSync(file).size * WORTH_SHARE) return true;
              drop(renderKey(ver), id);
              return false;
            },
    });
    return null;
  }

  function light(review: Review, ver: Version, p: Playable, { phone = false } = {}): Light {
    if (!p.ready || !p.main) return { copies: [] };
    const s = storage();
    const seconds = ver.duration || (ver.fps ? ver.frames / ver.fps : 0);
    const mbps = (bytes: number | null): number | undefined => (bytes && seconds > 0 ? Math.round((bytes * 8) / seconds / 1e4) / 100 : undefined);
    const own = p.main.key === versionOriginal(review, ver).key;
    // what a copy stands in for, when that is the render itself for good (it plays as it is): its bytes
    const gop = browserPlays(review) && !s.has(`scrub/${renderKey(ver)}.mp4`) ? knownGop(renderKey(ver)) : undefined;
    const asItIs = gop !== undefined && gop <= 15 ? ver.size : null;
    const copies: Light['copies'] = [];
    for (const rung of LIGHT_COPIES) {
      if (!rungFits(ver, rung)) continue;
      const key = rungKey(ver, rung);
      const [width, height] = copySize(ver.width, ver.height, rung.side);
      if (s.has(key)) {
        const bytes = s.size(key);
        const told = phone && rung.id === 'light';
        if (!told && asItIs !== null && bytes !== null && bytes > asItIs * WORTH_SHARE) continue;
        const weight = mbps(bytes);
        copies.push({ id: rung.id, width, height, ready: true, making: false, ...(weight !== undefined ? { mbps: weight } : {}) });
      } else if (!proxyFailed.has(wsKey(key)) && !dropped(renderKey(ver)).has(rung.id)) {
        copies.push({ id: rung.id, width, height, ready: false, making: proxyJobs.has(wsKey(key)) || waitsForRoom(key) });
      }
    }
    const weight = mbps(own ? ver.size : s.size(p.main.key));
    return { ...(weight !== undefined ? { mbps: weight } : {}), copies };
  }

  // `?s=1`: the player asks for the scrub copy (mediaQuery below); anything else, the original when there is one
  // `?p=1` and `?c=hd`: a light copy (wantsCopy), each under its own URL
  const ScrubQuery = z.object({ s: z.string().max(4).optional(), p: z.string().max(4).optional(), c: z.string().max(8).optional() });
  const served = (p: Playable, req: Request): Source => (p.orig && queryOr(ScrubQuery, req)?.s !== '1' ? p.orig : (p.main as Source));
  const mediaQuery = (ver: Version, p: Playable): string => `?h=${renderKey(ver).slice(0, 10)}${p.scrub === 'ready' ? '&s=1' : ''}`;
  const copyQuery = (ver: Version, id: CopyId): string => `?h=${renderKey(ver).slice(0, 10)}&${rungOf(id).query}`;
  const phoneQuery = (ver: Version): string => copyQuery(ver, 'light');

  const playback: Playback = {
    playable,
    preview,
    served,
    mediaQuery,
    copy: lightCopy,
    phone: (review, ver, build) => lightCopy(review, ver, 'light', build),
    light,
    copyQuery,
    phoneQuery,
    wantsCopy: (req) => {
      const q = queryOr(ScrubQuery, req);
      return q?.p === '1' ? 'light' : q?.c === 'hd' ? 'hd' : null;
    },
    mediaInfo: (slug, ver, p, phoneCopy, found) => ({
      url: p.ready ? `/media/${encodeURIComponent(slug)}/v${ver.v}${mediaQuery(ver, p)}` : null,
      ready: p.ready,
      preparing: !!p.preparing,
      ...(p.busy ? { busy: true } : {}),
      proxy: !!p.proxy,
      scrub: p.scrub || null,
      error: p.error || null,
      ...(phoneCopy ? { phone: `/media/${encodeURIComponent(slug)}/v${ver.v}${phoneQuery(ver)}` } : {}),
      ...(found?.mbps !== undefined ? { mbps: found.mbps } : {}),
      ...(found?.copies.length ? { copies: copiesAt(playback, `/media/${encodeURIComponent(slug)}/v${ver.v}`, ver, found) } : {}),
    }),
  };
  return playback;
}

/**
 * How long a signed URL handed out for this request lives: minutes on a review link's paths (renders, preview copies,
 * reference clips — whatever answers there), hours for the team (SIGNED_URL_SECONDS).
 */
const signedSeconds = (req: Request): number => (GUEST_PATH.test(req.baseUrl + req.path) ? SIGNED_URL_SECONDS.guest : SIGNED_URL_SECONDS.team);

/**
 * Answers a media request: a redirect to a signed storage/CDN URL when the store offers one (the video bytes then
 * never pass through this server), else the local file, fetched into the working copies first when needed.
 */
export async function sendMedia(req: Request, res: Response, src: Source, { immutable = false } = {}): Promise<void> {
  const url = storage().url(src.key, signedSeconds(req));
  if (url) {
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, url);
  }
  const file = src.file || (await storage().ensureLocal(src.key));
  if (!file) {
    res.status(410).json({ error: 'the bytes of this version are gone' });
    return;
  }
  streamFile(req, res, file, { immutable });
}

/** A version's own bytes, as they were uploaded or linked: what an original's download hands out, whatever the player plays. */
export const versionOriginal = (review: Review, ver: Version): Source => ({
  key: store.versionKey(slugify(review.video), ver.v, path.extname(review.video)),
  file: store.versionFile(review, ver.v),
});

/**
 * A download named `filename`: a redirect to a signed storage URL when the store has one (the app's own media host
 * names the file there; a bucket's URL keeps its key's name), else the local file with ranges, so it can resume. The
 * URL lives `seconds` — minutes: the store checks it when a download starts, so one in progress runs on, and asking
 * again goes through the app, which checks who asks again.
 */
export async function sendDownload(req: Request, res: Response, src: Source, filename: string, seconds: number): Promise<void> {
  const url = storage().url(src.key, seconds, filename);
  if (url) {
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, url);
  }
  const file = src.file || (await storage().ensureLocal(src.key));
  if (!file) throw fail(410, 'the bytes of this version are gone');
  res.setHeader('Content-Disposition', attachment(filename));
  streamFile(req, res, file, { cache: 'private, no-cache', whole: true });
}

// HTTP range streaming with bounded chunks: the browser asks for the rest when it needs it, so a paused video never
// pins one of the 6 HTTP/1.1 connections per host (the SSE stream already takes one per tab).
// `cache`: the Cache-Control to send instead (a signed URL is good until it ends). `whole`: a download, which gets
// every byte a range asks for (one that picks up where it broke off wants the rest, not a player's next chunk).
// `type`: the Content-Type to send (a project file's), else a render's by its extension.
// A HEAD gets the headers only: Express answers it with the GET route, and Node drops the body but would still read
// every byte of the file to throw them away.
export function streamFile(
  req: Request,
  res: Response,
  file: string,
  { immutable = false, cache, whole = false, type }: { immutable?: boolean; cache?: string; whole?: boolean; type?: string } = {},
): void {
  const st = fs.statSync(file);
  const ext = path.extname(file).toLowerCase();
  // `type`: what the caller knows the bytes are (a project file: lib/files.ts), else a render's by its extension
  res.setHeader('Content-Type', type ?? (ext === '.webm' ? 'video/webm' : ext === '.mkv' ? 'video/x-matroska' : ext === '.m4a' ? 'audio/mp4' : 'video/mp4'));
  res.setHeader('Accept-Ranges', 'bytes');
  // a version's bytes never change under the same name: the date lets a browser resume a download it broke off
  res.setHeader('Last-Modified', st.mtime.toUTCString());
  res.setHeader('Cache-Control', cache ?? (immutable ? 'private, max-age=31536000, immutable' : 'no-cache'));
  const headersOnly = req.method === 'HEAD';
  const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  if (!range) {
    res.setHeader('Content-Length', st.size);
    if (headersOnly) {
      res.end();
      return;
    }
    // pipeline, not pipe: a viewer who aborts (a seek, a closed tab) closes the file too; pipe left it open for good
    pipeline(fs.createReadStream(file), res, () => {});
    return;
  }
  let start = range[1] === '' ? st.size - Number(range[2]) : Number(range[1]);
  let end = range[1] !== '' && range[2] !== '' ? Number(range[2]) : st.size - 1;
  start = Math.max(0, start);
  end = Math.min(end, st.size - 1, whole ? Number.POSITIVE_INFINITY : start + 8 * 1024 * 1024 - 1);
  if (start > end || start >= st.size) {
    res.status(416).setHeader('Content-Range', `bytes */${st.size}`);
    res.end();
    return;
  }
  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
  res.setHeader('Content-Length', end - start + 1);
  if (headersOnly) {
    res.end();
    return;
  }
  pipeline(fs.createReadStream(file, { start, end }), res, () => {});
}
