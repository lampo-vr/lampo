// Frame-exact playback. Seeks go to the middle of a frame ((N+0.5)/fps) so rounding can never land on a neighbour;
// the frame on screen comes from requestVideoFrameCallback (mediaTime of the frame actually presented), not from
// currentTime. Seeks coalesce while the decoder is busy (lib/seek.ts); where playback starts or jumps to (a range, a
// loop) goes at once and drops a seek still waiting (seekNow). The optional B element follows A.
// The frame is also in `live` (frameStore.ts); with `quiet`, a playing video updates only that, and `frame` follows
// seeks and pauses — the owner's player doesn't render itself again 25–60 times a second.
import { useCallback, useEffect, useRef, useState } from 'react';
import { presentedFrame, timeToFrame } from '../../../lib/time.ts';
import type { FrameRange, Version } from '../api/types.ts';
import { clamp } from '../lib/format.ts';
import { reseekThroughNeighbour, seekNow, seekVideo } from '../lib/seek.ts';
import { createFrameStore } from './frameStore.ts';
import { recoverOnError } from './recover.ts';

export const RATES = [0.25, 0.5, 0.75, 1, 1.5, 2];

/**
 * The frame a <video> shows right now, as a picture of its own, or null when it has none. A new source's first frame
 * (frame 0) comes up before the seek to the frame the player is on has landed — a moment on a fast machine, seconds
 * on a slow line, where that frame's bytes are still on their way. So before an element's bytes change, what it
 * shows is kept and laid over it (Stage.tsx `cover`) until the new source is on the frame.
 */
function pictureOf(v: HTMLVideoElement | null): HTMLCanvasElement | null {
  if (!v?.videoWidth || v.readyState < 2) return null;
  try {
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d')?.drawImage(v, 0, 0);
    return c;
  } catch {
    return null;
  }
}

/** A picture kept over a video while its bytes change: what it showed, and the transport's frame it showed it on. */
export interface Cover {
  from: HTMLCanvasElement;
  frame: number;
}

// What the B side of an A/B comparison plays.
export interface BSource {
  /** Which video and version B is: other bytes of the same one (another copy) keep B's picture up while they load. */
  key?: string;
  src: string | null;
  W: number;
  H: number;
  fps: number;
  frames: number;
  label: string;
}

interface PlaybackOptions {
  ver: Version;
  url: string | null | undefined;
  startFrame: string | null;
  b: BSource | null;
  /** While playing, the frame goes to `live` only (its readers subscribe); `frame` changes on seeks and pauses. */
  quiet?: boolean;
  /**
   * Which copy of the version `url` is (quality.ts: 'original', 'hd', 'light'). Another kind is another choice of
   * what to play — the person's, or Auto's after a stall — so it takes over at once, also mid-play: the frame stays,
   * and what was playing (a range, a loop) plays on from it. The same kind under a new URL (the scrub copy arriving)
   * still waits for a pause.
   */
  kind?: string;
  /**
   * The source is being fetched whole (useQuality `hold`): until it is there the element has no source and asks the
   * line for nothing — one download, not two. The frame and whether it was playing are kept, and it carries on when
   * `url` is back (the whole video's object URL, or the stream again if the load was stopped).
   */
  hold?: boolean;
}

export function usePlayback({ ver, url, startFrame, b, quiet = false, kind, hold = false }: PlaybackOptions) {
  const { fps, frames: N } = ver;
  // Callback refs: the <video> elements remount when the layout changes (phone view, A/B), and the
  // listeners below must follow the element that is actually on screen.
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const bRef = useRef<HTMLVideoElement | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [bEl, setBEl] = useState<HTMLVideoElement | null>(null);
  const setVideo = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    setVideoEl(el);
  }, []);
  const setB = useCallback((el: HTMLVideoElement | null) => {
    bRef.current = el;
    setBEl(el);
  }, []);

  const [frame, setFrame] = useState(() => clamp(Number.parseInt(startFrame || '', 10) || 0, 0, N - 1));
  const frameRef = useRef(frame);
  const [live] = useState(() => createFrameStore(frame));
  const quietRef = useRef(quiet);
  quietRef.current = quiet;
  const [shown, setShown] = useState<number | null>(null);
  const [drift, setDriftState] = useState(false);
  // The drift check below runs on every frame while playing. Setting the unchanged value right after a render still
  // costs React a second commit (it can't skip an update that arrives while the previous one is being finished), so
  // only real changes go through.
  const driftRef = useRef(false);
  const setDrift = (d: boolean) => {
    if (driftRef.current === d) return;
    driftRef.current = d;
    setDriftState(d);
  };
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const [muted, setMuted] = useState(false);
  const [loop, setLoop] = useState(false);
  const [inPt, setIn] = useState<number | null>(null);
  const [outPt, setOut] = useState<number | null>(null);
  const loopRef = useRef({ loop, inPt, outPt });
  // In and out as a range, whichever was set first (the timeline and the transport read them so): a loop with in after
  // out would jump back on every frame and never play.
  const both = inPt != null && outPt != null;
  loopRef.current = { loop, inPt: both ? Math.min(inPt, outPt) : inPt, outPt: both ? Math.max(inPt, outPt) : outPt };
  const reverse = useRef<ReturnType<typeof setInterval> | null>(null);
  const [revSpeed, setRevSpeed] = useState(0);
  const segments = useRef<FrameRange[] | null>(null); // "play changes": segments still to play
  // A range note playing on repeat: the one segment starts over instead of ending (any pause ends it).
  const loopSegment = useRef(false);
  const [rangeLoop, setRangeLoop] = useState<FrameRange | null>(null);

  // Another version switches at once; the smooth-scrub copy of the same version only replaces the original while
  // paused, so playback never restarts under you.
  const shownSrc = useRef({ v: ver.v, url, kind });
  // Set while a source of another kind loads under a playing video: the element stops without a pause event (its
  // source was taken away), so nothing here ends the range or the loop, and its loadedmetadata plays on (onMeta).
  const carryOn = useRef(false);
  const otherKind = shownSrc.current.v === ver.v && shownSrc.current.kind !== kind && !!url;
  const holdRef = useRef(hold);
  holdRef.current = hold;
  const srcBefore = shownSrc.current;
  if (hold) {
    // let go of the stream at once, mid-play too: what played plays on when a source is back
    if (shownSrc.current.v === ver.v && shownSrc.current.url && playing) carryOn.current = true;
    if (shownSrc.current.url || shownSrc.current.v !== ver.v) shownSrc.current = { v: ver.v, url: undefined, kind };
  } else if (shownSrc.current.v !== ver.v || !shownSrc.current.url || (!playing && !revSpeed) || otherKind) {
    if (otherKind && playing && shownSrc.current.url !== url) carryOn.current = true;
    // another version is another video: what played on the old one doesn't start it
    else if (shownSrc.current.v !== ver.v) carryOn.current = false;
    if (shownSrc.current.v !== ver.v || shownSrc.current.url !== url || shownSrc.current.kind !== kind) shownSrc.current = { v: ver.v, url, kind };
  }
  const src = shownSrc.current.url;
  // The element's bytes change (another copy, the scrub copy, the whole video, or none for now): the picture it shows
  // is kept over it until the new source is on the frame (`landed`, below) — not across versions: that is another
  // picture. A source that comes back after a hold finds the picture kept when the hold began.
  const cover = useRef<Cover | null>(null);
  // Whether the source the element has is on the player's frame: false from the moment it gets its bytes (the first
  // ones too, another version's, another copy's) until the seek to that frame landed. Until then nothing it presents
  // is the player's frame (its first frame is frame 0): it counts for nothing, and it isn't shown — the kept picture
  // lies over it, or, where there is none to keep (another version, the page just opened), the video stays out of
  // sight for that moment (`veiled`).
  const landed = useRef(false);
  // Counts the element's loads: what was set going for one load (the fallback two paints after its `seeked`) is not
  // for the next.
  const loads = useRef(0);
  const [, setUncovered] = useState(0);
  // Kept pictures that are no longer needed: full-size canvases (a 4K frame is some 33 MB), emptied once they have
  // left the page rather than whenever the collector gets to them.
  const spent = useRef<HTMLCanvasElement[]>([]);
  const letGo = (c: Cover | null) => {
    if (c) spent.current.push(c.from);
  };
  useEffect(() => {
    spent.current = spent.current.filter((c) => {
      if (c.isConnected) return true;
      c.width = 0;
      c.height = 0;
      return false;
    });
  });
  if (shownSrc.current !== srcBefore && shownSrc.current.url !== srcBefore.url) {
    if (srcBefore.v !== ver.v) {
      letGo(cover.current);
      cover.current = null;
    } else if (srcBefore.url && landed.current) {
      // only from an element that is on the frame: a second change before the first one landed (Auto's 1080p copy,
      // then the 720p one a moment later) finds it empty, or on its first frame — the picture kept already is the one
      letGo(cover.current);
      const from = pictureOf(videoRef.current);
      cover.current = from ? { from, frame: frameRef.current } : null;
    }
    landed.current = false;
    loads.current++;
  }
  /** The new source is on the frame: what it presents counts again, and the kept picture goes. */
  const land = useCallback(() => {
    if (landed.current) return;
    landed.current = true;
    if (cover.current) spent.current.push(cover.current.from);
    cover.current = null;
    setUncovered((n) => n + 1);
  }, []);
  /** A pause, a seek or a jump while the new source loads: nothing plays on after it (no pause event will say so). */
  const dropCarry = useCallback(() => {
    if (!carryOn.current) return;
    carryOn.current = false;
    setPlaying(false);
    setFrame(frameRef.current);
  }, []);

  /** A's frame `f` on B's grid (B can be another version: its own frame rate, its own length). */
  const bFrame = useCallback((f: number) => (b ? Math.min(timeToFrame(f / fps, b.fps), (b.frames || 1e9) - 1) : f), [fps, b]);
  const bFrameRef = useRef(bFrame);
  bFrameRef.current = bFrame;
  const syncB = useCallback(
    (f: number) => {
      const el = bRef.current;
      if (!el || !b || el.readyState < 1) return;
      seekVideo(el, (bFrame(f) + 0.5) / b.fps);
    },
    [b, bFrame],
  );
  // The element's own listeners (below) are set up once per element and source, before a compare may open: they reach
  // B's sync through this ref, or a pause would leave B wherever playing left it (up to the drift check's 1.5 frames
  // off, more when B came late), with the B of when A's element arrived — none.
  const syncBRef = useRef(syncB);
  syncBRef.current = syncB;

  const stopReverse = useCallback(() => {
    if (reverse.current) clearInterval(reverse.current);
    reverse.current = null;
    setRevSpeed(0);
  }, []);

  const seek = useCallback(
    (to: number) => {
      const f = clamp(Math.round(to), 0, N - 1);
      segments.current = null;
      dropCarry();
      frameRef.current = f;
      setFrame(f);
      live.set(f);
      const vid = videoRef.current;
      if (vid && vid.readyState >= 1) {
        if (!vid.paused) vid.pause();
        seekVideo(vid, (f + 0.5) / fps);
      }
      syncB(f);
    },
    [N, fps, syncB, live, dropCarry],
  );

  // A jump to a frame of another version (a link, a frame reference, a note's timecode): `seek` clamps by this version's
  // frame count and seeks this version's source, so V1's 90 frames would hold V2's frame 250 at 89. The frame is taken on
  // the target's grid and put up once the target is the version rendered: by the source's loadedmetadata (onMeta reads
  // frameRef) or, when the source stays the same, by the effect below. The frame store hears of it then too, not
  // before: what follows it (a recording's log) must not take V2's frame for one of V1.
  const jumped = useRef<number | null>(null);
  const [jumps, setJumps] = useState(0);
  const jumpTo = useCallback(
    (to: number, frames: number) => {
      const f = clamp(Math.round(to), 0, Math.max(0, frames - 1));
      segments.current = null;
      loopSegment.current = false;
      setRangeLoop(null);
      dropCarry();
      jumped.current = f;
      frameRef.current = f;
      setFrame(f);
      setJumps((n) => n + 1);
      // nothing more from the outgoing source: playing on, its frames would take frameRef back
      videoRef.current?.pause();
      bRef.current?.pause();
    },
    [dropCarry],
  );

  const play = useCallback(() => {
    stopReverse();
    const vid = videoRef.current;
    if (!vid) return;
    // no source yet (it is being fetched whole): it plays as soon as there is one
    if (holdRef.current) {
      carryOn.current = true;
      setPlaying(true);
      return;
    }
    const { loop: lp, inPt: a, outPt: z } = loopRef.current;
    if (lp && a != null && z != null && (frameRef.current >= z || frameRef.current < a)) seekNow(vid, (a + 0.5) / fps);
    else if (frameRef.current >= N - 1) seekNow(vid, 0.5 / fps);
    vid.playbackRate = rate;
    vid.play().catch(() => {});
    const bv = bRef.current;
    if (bv) {
      bv.playbackRate = rate;
      bv.play().catch(() => {});
    }
  }, [fps, N, rate, stopReverse]);

  const pause = useCallback(() => {
    segments.current = null;
    loopSegment.current = false;
    setRangeLoop(null);
    stopReverse();
    dropCarry();
    videoRef.current?.pause();
    bRef.current?.pause();
  }, [stopReverse, dropCarry]);

  const startReverse = useCallback(
    (speed: number) => {
      videoRef.current?.pause();
      bRef.current?.pause();
      if (reverse.current) clearInterval(reverse.current);
      setRevSpeed(speed);
      reverse.current = setInterval(
        () => {
          const f = frameRef.current - 1;
          if (f < 0) return stopReverse();
          seek(f);
        },
        1000 / (fps * speed),
      );
    },
    [fps, seek, stopReverse],
  );

  // Plays only the given ranges, one after the other, then pauses on the last frame of the last one. `loop`: one range
  // over and over until something pauses it (a range note's "Play range ⟲").
  const playSegments = useCallback(
    (segs: FrameRange[], { loop = false }: { loop?: boolean } = {}) => {
      const vid = videoRef.current;
      if (!vid || !segs.length) return;
      stopReverse();
      seekNow(vid, (segs[0].in + 0.5) / fps);
      segments.current = [...segs];
      loopSegment.current = loop && segs.length === 1;
      setRangeLoop(loopSegment.current ? segs[0] : null);
      vid.playbackRate = rate;
      vid.play().catch(() => {});
      // Before and after play together (compare, verify): B starts at the same moment and is kept in step.
      const bv = bRef.current;
      if (bv) {
        seekNow(bv, vid.currentTime);
        bv.playbackRate = rate;
        bv.play().catch(() => {});
      }
    },
    [fps, rate, stopReverse],
  );

  // video element events + frame tracking via requestVideoFrameCallback (reports the frame actually presented)
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach per element/source; rate is read at event time on purpose, B's sync through its ref
  useEffect(() => {
    const vid = videoEl;
    if (!vid) return;
    const onMeta = () => {
      // a jump to this version: its frame goes up now (the frame store hears of it here when this comes first)
      if (jumped.current != null) live.set(jumped.current);
      jumped.current = null;
      vid.currentTime = (clamp(frameRef.current, 0, N - 1) + 0.5) / fps;
      vid.playbackRate = rate;
      syncBRef.current(frameRef.current);
      // another copy took over mid-play (the quality changed, the whole video arrived): on from the same frame, B with
      // it — not while the element is being held without a source (this runs once more for the one it is letting go)
      if (carryOn.current && !holdRef.current) {
        carryOn.current = false;
        vid.play().catch(() => {});
        const bv = bRef.current;
        if (bv) {
          bv.playbackRate = rate;
          bv.play().catch(() => {});
        }
      }
    };
    // A load began (a new source, a reload after an error): nothing it presents counts until its seek landed. The seek
    // has landed when a frame it presents is the player's frame (the callback below) or, failing that, two paints after
    // the load's first `seeked` — a paused video presents nothing more once the seek's frame is up, and that frame may
    // have come before the event did. The first `seeked` of a load is the seek onMeta asked for, or one that took its
    // place: before the metadata nothing seeks (`seek` waits for readyState 1), and a load drops the events the source
    // before it still owed. So whatever is up two paints later is a frame the player asked for — also while seeks
    // still follow each other (a drag, a held key, reverse): waiting for them to end kept the picture dark for the
    // whole gesture, where the frames trailing it used to show.
    // `missed`: the frame last presented and passed over meanwhile. If the fallback lands with that one still up (WebKit
    // can leave the old frame presented after the first seek of a load: lib/seek.ts), it is what is shown, and the
    // drift check heals it as before.
    let missed: number | null = null;
    const onEmptied = () => {
      landed.current = false;
      loads.current++;
      missed = null;
    };
    const onSeeked = () => {
      if (landed.current || holdRef.current) return;
      const load = loads.current;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!alive || landed.current || loads.current !== load) return;
          land();
          if (missed !== null && vid.paused) setShown(missed);
        }),
      );
    };
    // a source that can't be played keeps no picture of the old one over it
    const onError = () => land();
    const onPlay = () => setPlaying(true);
    const onPause = () => {
      // the outgoing source of a change of copy: playback isn't over (a browser that says "pause" for it)
      if (carryOn.current) return;
      setPlaying(false);
      // Quiet: where playback stopped is the player's frame again.
      setFrame(frameRef.current);
      // Whatever paused it (the end of a range, a key, the end of the file), a range on repeat stops too.
      segments.current = null;
      loopSegment.current = false;
      setRangeLoop(null);
      bRef.current?.pause();
      // a jump to another version pauses the outgoing source: the frame is the target's, put up with it
      if (jumped.current != null) return;
      seekVideo(vid, (frameRef.current + 0.5) / fps); // snap to the middle of the frame on screen
      syncBRef.current(frameRef.current);
    };
    const onEnded = () => {
      const { loop: lp, inPt: a } = loopRef.current;
      if (lp) {
        seekNow(vid, ((a ?? 0) + 0.5) / fps);
        vid.play().catch(() => {});
      }
    };
    vid.addEventListener('loadedmetadata', onMeta);
    vid.addEventListener('emptied', onEmptied);
    vid.addEventListener('seeked', onSeeked);
    vid.addEventListener('error', onError);
    vid.addEventListener('play', onPlay);
    vid.addEventListener('pause', onPause);
    vid.addEventListener('ended', onEnded);
    if (vid.readyState >= 1) onMeta();
    let id = 0;
    let alive = true;
    const cb: VideoFrameRequestCallback = (_now, meta) => {
      if (!alive) return;
      // a jump to another version waits for its source: a frame of this one isn't the frame on screen
      if (jumped.current != null) {
        id = vid.requestVideoFrameCallback(cb);
        return;
      }
      const f = clamp(presentedFrame(meta.mediaTime, fps), 0, N - 1);
      // a new source's frame from before its seek to the player's frame landed (its first frame, as a rule): not the
      // frame on screen — the kept picture covers it — and never the player's
      if (!landed.current) {
        if (f !== clamp(frameRef.current, 0, N - 1)) {
          missed = f;
          id = vid.requestVideoFrameCallback(cb);
          return;
        }
        land();
      }
      // What is shown only matters paused (the drift check); playing, a quiet player doesn't render per frame for it.
      if (vid.paused || !quietRef.current) setShown(f);
      // Playing, and the frame is the one playback reached — not one a seek still on its way put up: a seek superseded
      // by the range's own (End, then Play range at once) can present its frame after play() began, and taken as where
      // playback is, it ended the range before it played (its out was behind f119).
      if (!vid.paused && !vid.seeking) {
        const { loop: lp, inPt: a, outPt: z } = loopRef.current;
        if (lp && z != null && f >= z) seekNow(vid, ((a ?? 0) + 0.5) / fps);
        const segs = segments.current;
        let at = f;
        if (segs && f >= segs[0].out) {
          const done = segs[0];
          if (loopSegment.current) {
            seekNow(vid, (done.in + 0.5) / fps);
            at = Math.min(f, done.out);
          } else {
            segs.shift();
            if (segs.length) seekNow(vid, (segs[0].in + 0.5) / fps);
            else {
              // End exactly on the range's last frame (a frame presented late may already be past it): the pause
              // handler snaps the picture to frameRef.
              segments.current = null;
              at = Math.min(f, done.out);
              vid.pause();
            }
          }
        }
        if (at !== frameRef.current) {
          frameRef.current = at;
          live.set(at);
          if (!quietRef.current) setFrame(at);
        }
        const bv = bRef.current;
        if (bv && bv.readyState >= 2 && Math.abs(bv.currentTime - vid.currentTime) > 1.5 / fps) seekNow(bv, vid.currentTime);
      }
      id = vid.requestVideoFrameCallback(cb);
    };
    if (vid.requestVideoFrameCallback) id = vid.requestVideoFrameCallback(cb);
    // no frame callbacks (an old browser): the seek's end is all there is to go by
    else if (vid.readyState >= 2 && !vid.seeking) land();
    return () => {
      alive = false;
      if (id && vid.cancelVideoFrameCallback) vid.cancelVideoFrameCallback(id);
      vid.removeEventListener('loadedmetadata', onMeta);
      vid.removeEventListener('emptied', onEmptied);
      vid.removeEventListener('seeked', onSeeked);
      vid.removeEventListener('error', onError);
      vid.removeEventListener('play', onPlay);
      vid.removeEventListener('pause', onPause);
      vid.removeEventListener('ended', onEnded);
    };
  }, [videoEl, src, fps, N]);

  // A jump to another version, once that version is the one rendered: a source that changed puts the frame up when it
  // has loaded (onMeta); one that stayed (both versions play the same file) is seeked here, on the target's grid.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per jump; fps is the target's by now
  useEffect(() => {
    const f = jumped.current;
    if (f == null) return;
    live.set(f);
    const vid = videoRef.current;
    if (!vid || vid.readyState < 1) return;
    jumped.current = null;
    seekVideo(vid, (f + 0.5) / fps);
    syncBRef.current(f);
  }, [jumps]);

  // The kept picture shows while the transport is on the frame it was taken on: a kept picture of another frame than
  // the timecode's would lie (a seek or a step while the new bytes load hides it).
  const kept = cover.current;
  const coverA: (Cover & { shown: boolean }) | null = kept ? { ...kept, shown: live.get() === kept.frame } : null;
  const veiled = !!src && !landed.current && !coverA?.shown;

  // Held: the element drops what it was loading (React took its `src` away; only load() ends the fetch) and the frame
  // it last presented is nobody's any more (no drift to report against a picture that isn't the video's).
  useEffect(() => {
    if (!hold || !videoEl) return;
    videoEl.removeAttribute('src');
    videoEl.load();
    landed.current = false;
    loads.current++;
    setShown(null);
  }, [hold, videoEl]);

  // A source that stops working part-way (a review link's signed URL ran out) is loaded again and plays on (recover.ts).
  // biome-ignore lint/correctness/useExhaustiveDependencies: one watch per element and source
  useEffect(() => (videoEl ? recoverOnError(videoEl) : undefined), [videoEl, src]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: one watch per element and source
  useEffect(() => (bEl ? recoverOnError(bEl) : undefined), [bEl, b?.src]);

  // The B element seeks to A's frame once it can; one that comes while A plays (compare opened, or its view changed,
  // mid-play) starts where A is and plays along.
  useEffect(() => {
    if (!bEl) return;
    const f = () => {
      const a = videoRef.current;
      if (!a || a.paused) return syncB(frameRef.current);
      seekNow(bEl, a.currentTime);
      bEl.playbackRate = a.playbackRate;
      bEl.play().catch(() => {});
    };
    bEl.addEventListener('loadedmetadata', f);
    if (bEl.readyState >= 1) f();
    return () => bEl.removeEventListener('loadedmetadata', f);
  }, [bEl, syncB]);

  // B's picture, paused, is on A's frame or is put there, as A's is below (the drift check): the frame B presented last
  // (its own requestVideoFrameCallback) is the one on screen. On a busy machine B, a frame or so ahead of A, can present
  // a frame a moment after the pause, and the pause's seek back may present nothing new: B stayed a frame or two off the
  // transport and A (3 pauses in 400 at CPU 4×). Once per frame, a quarter second after B settled on another frame.
  const bFps = b?.fps;
  // B's bytes change under B's picture too (another copy of the same version, with A's): its picture is kept the same
  // way until its new source is on the frame — another version, or another video, is another picture and keeps none.
  const bWas = useRef<{ key: string | undefined; src: string | null }>({ key: b?.key, src: b?.src ?? null });
  const bCoverRef = useRef<Cover | null>(null);
  const bLanded = useRef(false);
  const bLoads = useRef(0);
  const bNow = { key: b?.key, src: b?.src ?? null };
  if (bWas.current.key !== bNow.key || bWas.current.src !== bNow.src) {
    if (!bNow.key || bWas.current.key !== bNow.key) {
      letGo(bCoverRef.current);
      bCoverRef.current = null;
    } else if (bWas.current.src && bNow.src && bLanded.current) {
      // as for A: never a picture of an element that isn't on the frame yet
      letGo(bCoverRef.current);
      const from = pictureOf(bRef.current);
      bCoverRef.current = from ? { from, frame: frameRef.current } : null;
    }
    if (bNow.src) bLanded.current = false;
    bLoads.current++;
    bWas.current = bNow;
  }
  const landB = useCallback(() => {
    if (bLanded.current) return;
    bLanded.current = true;
    if (bCoverRef.current) spent.current.push(bCoverRef.current.from);
    bCoverRef.current = null;
    setUncovered((n) => n + 1);
  }, []);
  const bKept = bCoverRef.current;
  // B follows A: while A plays on, B's kept picture stays until B is there (a frame behind is no lie; its frame 0 is)
  const bCover: (Cover & { shown: boolean }) | null = bKept ? { ...bKept, shown: playing || live.get() === bKept.frame } : null;
  const bVeiled = !!b?.src && !bLanded.current && !bCover?.shown;
  // biome-ignore lint/correctness/useExhaustiveDependencies: one watch per element and source; the frames are read at fire time
  useEffect(() => {
    const el = bEl;
    if (!el) return;
    let alive = true;
    // as A's: two paints after the first `seeked` of B's load, whatever seeks follow
    const onSeeked = () => {
      if (bLanded.current) return;
      const load = bLoads.current;
      requestAnimationFrame(() => requestAnimationFrame(() => alive && bLoads.current === load && landB()));
    };
    const onEmptied = () => {
      bLanded.current = false;
      bLoads.current++;
    };
    el.addEventListener('seeked', onSeeked);
    el.addEventListener('emptied', onEmptied);
    el.addEventListener('error', landB);
    return () => {
      alive = false;
      el.removeEventListener('seeked', onSeeked);
      el.removeEventListener('emptied', onEmptied);
      el.removeEventListener('error', landB);
    };
  }, [bEl, b?.src]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: one watch per element and source; the frames are read at fire time
  useEffect(() => {
    const el = bEl;
    if (!el?.requestVideoFrameCallback || !bFps) return;
    let shown: number | null = null;
    let healed = -1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let id = 0;
    let alive = true;
    const wanted = () => bFrameRef.current(frameRef.current);
    const check = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const a = videoRef.current;
        if (!alive || !a?.paused || reverse.current || !el.paused || el.seeking || el.readyState < 2 || shown === null) return;
        const f = wanted();
        if (shown === f || healed === f) return;
        healed = f;
        reseekThroughNeighbour(el, f, bFps, () => wanted() === f);
      }, 250);
    };
    const cb: VideoFrameRequestCallback = (_now, meta) => {
      if (!alive) return;
      shown = presentedFrame(meta.mediaTime, bFps);
      // B's new source is on A's frame (or beside it, playing along): its kept picture goes
      if (!bLanded.current && Math.abs(shown - wanted()) <= 1) landB();
      if (!el.paused || shown === wanted()) healed = -1;
      if (el.paused) check();
      id = el.requestVideoFrameCallback(cb);
    };
    id = el.requestVideoFrameCallback(cb);
    el.addEventListener('seeked', check);
    return () => {
      alive = false;
      clearTimeout(timer);
      if (id && el.cancelVideoFrameCallback) el.cancelVideoFrameCallback(id);
      el.removeEventListener('seeked', check);
    };
  }, [bEl, bFps, b?.src]);

  useEffect(() => {
    if (videoEl) videoEl.muted = muted;
  }, [muted, videoEl]);
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = rate;
    if (bRef.current) bRef.current.playbackRate = rate;
  }, [rate]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new source element needs the loop flag again
  useEffect(() => {
    if (videoRef.current) videoRef.current.loop = loop && inPt == null && outPt == null;
  }, [loop, inPt, outPt, src]);
  useEffect(
    () => () => {
      if (reverse.current) clearInterval(reverse.current);
      // the player is gone, and its kept pictures with it
      for (const c of [...spent.current, cover.current?.from, bCoverRef.current?.from]) {
        if (!c) continue;
        c.width = 0;
        c.height = 0;
      }
    },
    [],
  );
  // Warn only when the presented frame stays different from the requested one (a real mismatch, not a seek in flight).
  // WebKit can leave the old frame presented after the first seek (see reseekThroughNeighbour): heal once per
  // requested frame; the badge is for when that fails too.
  const healed = useRef(-1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: fps is fixed per source; the refs are read at fire time
  useEffect(() => {
    if (playing || shown == null || shown === frame) {
      healed.current = -1;
      return setDrift(false);
    }
    const t = setTimeout(() => setDrift(true), 600);
    if (healed.current === frame) return () => clearTimeout(t);
    const retry = setTimeout(() => {
      const vid = videoRef.current;
      if (!vid?.paused || vid.seeking || vid.readyState < 2 || frameRef.current !== frame) return;
      healed.current = frame;
      // not cleared with the effect: the next-door frame showing up re-runs it
      reseekThroughNeighbour(vid, frame, fps, () => frameRef.current === frame);
    }, 250);
    return () => {
      clearTimeout(retry);
      clearTimeout(t);
    };
  }, [shown, frame, playing]);
  // A shorter version: stay inside it.
  useEffect(() => {
    if (frameRef.current > N - 1) seek(N - 1);
  }, [N, seek]);

  return {
    setVideo,
    setB,
    videoRef,
    /** The A element on screen now (for what watches it: quality.ts's stalls and speed). */
    video: videoEl,
    /** For A's pane: the picture kept over the video while its bytes change (null: none), shown or hidden. */
    cover: coverA,
    /** For B's pane, the same. */
    bCover,
    /** A's (B's) source isn't on the player's frame yet and no kept picture covers it: its video stays out of sight. */
    veiled,
    bVeiled,
    frame,
    frameRef,
    /** The frame on screen, also while playing (frameStore.ts). */
    live,
    shown,
    drift,
    playing,
    rate,
    setRate,
    muted,
    setMuted,
    loop,
    setLoop,
    inPt,
    setIn,
    outPt,
    setOut,
    revSpeed,
    src,
    seek,
    jumpTo,
    play,
    pause,
    startReverse,
    playSegments,
    /** The range playing on repeat right now, or null. */
    rangeLoop,
  };
}

export type Playback = ReturnType<typeof usePlayback>;
