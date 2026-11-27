// A video loaded whole and played from memory (quality.ts `wantsWhole`): on a line slower than the lightest copy, a
// stream stalls however small it is, so the copy is fetched once, start to end, and handed to the <video> as an object
// URL — after which playing and scrubbing ask the line for nothing. One download: the player's element has let go of
// its own stream before this starts (usePlayback `hold`).
//
// The fetch goes to the URL the element would play. Where that redirects to another origin, the bytes come only if
// that origin lets this page read them (the app's own media host does; a bucket's CDN may not): a refusal, a failure,
// or more bytes than `cap` end the load with null, and the player streams as before, without a word.
import { createMeter, type Reading } from './quality.ts';

/** How many whole videos stay in memory: the one on screen and the one before it (a switch back is instant). */
const KEEP = 2;
/** By the URL they were fetched from, oldest first. */
const kept = new Map<string, string>();

/** The object URL of a video already loaded whole, or undefined. */
export const keptWhole = (url: string): string | undefined => kept.get(url);

function keep(url: string, blob: string): void {
  // loaded a second time (two players, a race): the first one's bytes aren't left without a name to free them by
  const had = kept.get(url);
  if (had && had !== blob) URL.revokeObjectURL(had);
  kept.delete(url);
  kept.set(url, blob);
  for (const [from, old] of kept) {
    if (kept.size <= KEEP) break;
    kept.delete(from);
    URL.revokeObjectURL(old);
  }
}

/** The player is gone: nothing plays these any more, and their memory is the page's again. */
export function forgetWhole(): void {
  for (const blob of kept.values()) URL.revokeObjectURL(blob);
  kept.clear();
}

export interface WholeProgress {
  loaded: number;
  /** The whole's bytes, when the answer said them. */
  total: number | null;
}

interface Options {
  /** More bytes than this (said up front, or arrived): the load ends, null. */
  cap: number;
  onProgress: (p: WholeProgress) => void;
  /** The line's speed, measured from the bytes as they come: firmer than anything a <video>'s buffer tells. */
  onReading?: (r: Reading) => void;
}

/** Loads `url` whole. `done`: its object URL (also kept, for `keptWhole`), or null when it wasn't to be had. `stop`
 * ends the fetch (the version changed, the choice changed, the player went). */
export function loadWhole(url: string, { cap, onProgress, onReading }: Options): { done: Promise<string | null>; stop: () => void } {
  const abort = new AbortController();
  const done = (async (): Promise<string | null> => {
    try {
      const res = await fetch(url, { signal: abort.signal });
      if (!res.ok || !res.body) return null;
      const said = Number(res.headers.get('content-length'));
      const total = Number.isFinite(said) && said > 0 ? said : null;
      if (total !== null && total > cap) {
        abort.abort();
        return null;
      }
      const reader = res.body.getReader();
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      const meter = createMeter();
      let loaded = 0;
      let looked = 0;
      onProgress({ loaded, total });
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        chunks.push(value);
        loaded += value.byteLength;
        if (loaded > cap) {
          abort.abort();
          return null;
        }
        const t = performance.now();
        if (t - looked < 250) continue;
        looked = t;
        onProgress({ loaded, total });
        // megabits received over time: nothing paces a fetch but the line
        const reading = meter.push({ t, buffered: (loaded * 8) / 1e6, starved: true }, 1);
        if (reading) onReading?.(reading);
      }
      // cut short: never a video that ends early
      if (total !== null && loaded < total) return null;
      onProgress({ loaded, total: loaded });
      const blob = URL.createObjectURL(new Blob(chunks, { type: res.headers.get('content-type') || 'video/mp4' }));
      keep(url, blob);
      return blob;
    } catch {
      // stopped, refused by the other origin, or the line broke
      return null;
    }
  })();
  return { done, stop: () => abort.abort() };
}

/** A load's progress, for the one small thing that shows it (useSyncExternalStore): the player doesn't render per chunk. */
export function createProgressStore(): {
  get: () => WholeProgress | null;
  set: (p: WholeProgress | null) => void;
  subscribe: (l: () => void) => () => void;
} {
  let now: WholeProgress | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => now,
    set(p) {
      // a listener hears of a new whole percent, not of every chunk
      const pct = (x: WholeProgress | null) => (x ? (x.total ? Math.floor((x.loaded / x.total) * 100) : -1) : -2);
      const changed = pct(p) !== pct(now);
      now = p;
      if (changed) for (const l of listeners) l();
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}
