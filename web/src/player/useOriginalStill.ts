// The original's frame while a light copy rests on it (Stage.tsx `still`): a light copy's picture is compressed, and
// what a reviewer judges on a paused frame should be the version itself. Once the player has rested on a frame for a
// moment — paused, its seek landed, nothing scrubbing or stepping — that one frame is asked for from the version's own
// bytes (GET /api/review/:slug/frame?size=still: ffmpeg's decode of the exact frame, a high-quality JPEG, kept on the
// server and by the browser) and laid over the video. Only that frame: a held key or a scrub never rests, so asks for
// nothing; a step or a play ends the request in flight and takes the picture away in the same render. A refusal (the
// account's stills used up for now, the server's places for pictures taken) leaves the copy's picture as it is, with
// no word of it, and nothing more is asked until the server said to ask again.
import { useEffect, useState } from 'react';
import { enc } from '../api/client.ts';

/** How long the player rests on a frame before its original is asked for: longer than a key's repeat or a tap. */
export const REST_MS = 350;
/** How long nothing is asked after a refusal that names no time. */
const BACK_OFF_S = 30;

// Refused for now (429, 503): for every player on the page, until the timer that was set for it has run.
let refused = false;
function backOff(seconds: number): void {
  refused = true;
  setTimeout(
    () => {
      refused = false;
    },
    Math.min(Math.max(1, seconds), 600) * 1000,
  );
}

interface Options {
  /** A light copy rests on `frame` of this version (false: nothing is asked, nothing shows). */
  on: boolean;
  slug: string;
  v: number;
  frame: number;
}

/** The object URL of the original's picture of the frame the player rests on, or null (not resting, not there yet,
 * refused). */
export function useOriginalStill({ on, slug, v, frame }: Options): string | null {
  const key = on ? `${slug} ${v} ${frame}` : null;
  const [still, setStill] = useState<{ key: string; url: string } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names the version and the frame
  useEffect(() => {
    if (!key) return;
    const abort = new AbortController();
    let made: string | null = null;
    const rest = setTimeout(async () => {
      if (refused) return;
      try {
        const res = await fetch(`/api/review/${enc(slug)}/frame?v=${v}&frame=${frame}&size=still`, { signal: abort.signal });
        if (res.status === 429 || res.status === 503) return backOff(Number(res.headers.get('retry-after')) || BACK_OFF_S);
        if (!res.ok) return;
        const blob = await res.blob();
        if (abort.signal.aborted) return;
        made = URL.createObjectURL(blob);
        setStill({ key, url: made });
      } catch {
        // left the frame, or the line broke: the copy's picture stays
      }
    }, REST_MS);
    return () => {
      clearTimeout(rest);
      abort.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [key]);
  // only ever the picture of the frame on screen: one that came for another frame shows nothing
  return key && still?.key === key ? still.url : null;
}
