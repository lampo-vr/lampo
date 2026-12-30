// The bar over the picture's foot in theater mode and full screen (useFullscreen.ts): the timeline as a thin track (an embed's:
// embed/Scrubber.tsx), play, the timecode, the sound, a note, and the way out. It comes with the pointer or a key and
// goes 2.5 s later, also while the video rests: a paused frame is there to be looked at whole.
import { type ComponentProps, useEffect, useState } from 'react';
import { timecode } from '../../../lib/time.ts';
import { Scrubber } from '../embed/Scrubber.tsx';
import { t } from '../i18n/index.ts';
import { I } from '../ui/icons.tsx';
import { IconButton, Tip } from '../ui/primitives.tsx';
import { type FrameStore, useFrame } from './frameStore.ts';
import { useBarAwake } from './SidewaysBar.tsx';
import type { useFullscreen } from './useFullscreen.ts';
import type { Playback } from './usePlayback.ts';
import '../styles/embed.css';
import '../styles/fullbar.css';

/** The timecode: the one part of the row that follows playback frame by frame. */
function Clock({ live, fps, N }: { live: FrameStore; fps: number; N: number }) {
  return (
    <span className="em-time full-tc">
      {timecode(useFrame(live), fps)}
      <span className="em-total"> / {timecode(N - 1, fps)}</span>
    </span>
  );
}

interface Props extends Pick<ComponentProps<typeof Scrubber>, 'sprite' | 'aspect'> {
  pb: Playback;
  fps: number;
  N: number;
  /** A note on this frame; none for whoever can't write one now. */
  onNote?: () => void;
  fullscreen: ReturnType<typeof useFullscreen>;
  /** Leaves theater mode. */
  onExit: () => void;
}

export function FullBar({ pb, fps, N, sprite, aspect, onNote, fullscreen, onExit }: Props) {
  const running = pb.playing || !!pb.revSpeed;
  // a drag on the track holds the bar up, the pointer resting or not
  const [scrubbing, setScrubbing] = useState(false);
  const { shown, wake } = useBarAwake(true, true);
  // …and so does the keyboard's focus in it: an inert bar would lose it
  const [within, setWithin] = useState(false);
  const up = shown || scrubbing || within;
  // toasts stand above the bar (toasts.css): a note's "sent" would lie on the track
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty('--toast-lift', 'var(--h-xl)');
    return () => void root.removeProperty('--toast-lift');
  }, []);
  useEffect(() => {
    wake();
    // (a finger's tap makes no pointermove)
    window.addEventListener('pointerdown', wake);
    window.addEventListener('pointermove', wake);
    window.addEventListener('keydown', wake);
    return () => {
      window.removeEventListener('pointerdown', wake);
      window.removeEventListener('pointermove', wake);
      window.removeEventListener('keydown', wake);
    };
  }, [wake]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: focus inside it holds it up; its controls are the controls
    <div
      className="full-bar"
      data-bar={up ? 'shown' : 'hidden'}
      data-testid="full-bar"
      inert={!up}
      onFocus={(e) => setWithin(e.target.matches(':focus-visible'))}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setWithin(false)}
    >
      <Scrubber
        frames={N}
        fps={fps}
        live={pb.live}
        chapters={[]}
        sprite={sprite}
        aspect={aspect}
        video={pb.videoRef.current}
        onSeek={(f) => pb.seek(f)}
        onScrub={(on) => {
          // playing backwards (J) would run on under a held drag
          if (on) pb.pause();
          setScrubbing(on);
        }}
        label={t('Timeline')}
      />
      <div className="em-row">
        <IconButton
          className="playbtn em-play"
          label={running ? t('Pause') : t('Play')}
          shortcut="Space"
          icon={running ? 'pause' : 'play'}
          size={14}
          onClick={() => (running ? pb.pause() : pb.play())}
          data-testid="full-play"
        />
        <Clock live={pb.live} fps={fps} N={N} />
        {pb.drift && (
          <Tip content={t('The browser reports a different presented frame than requested')}>
            <span className="badge warn">{t('shown f{shown}', { shown: pb.shown })}</span>
          </Tip>
        )}
        <IconButton
          className="btn ghost icon-only em-btn"
          label={pb.muted ? t('Unmute') : t('Mute')}
          shortcut="M"
          icon={pb.muted ? 'mute' : 'volume'}
          onClick={() => pb.setMuted((x) => !x)}
          aria-pressed={pb.muted}
        />
        <span className="grow" />
        {onNote && (
          <button type="button" className="btn ghost em-btn" onClick={onNote} data-testid="full-note">
            <I name="plus" size={14} /> {t('Note')}
          </button>
        )}
        {fullscreen.can && (
          <IconButton
            className="btn ghost icon-only em-btn"
            label={fullscreen.on ? t('Exit full screen') : t('Full screen')}
            shortcut="⇧F"
            icon={fullscreen.on ? 'fullscreenExit' : 'fullscreen'}
            onClick={fullscreen.toggle}
            data-testid="full-screen"
          />
        )}
        {!fullscreen.on && (
          <IconButton
            className="btn ghost icon-only em-btn"
            label={t('Exit theater mode')}
            shortcut="F"
            icon="shrink"
            onClick={onExit}
            data-testid="full-exit"
          />
        )}
      </div>
    </div>
  );
}
