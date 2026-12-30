// The review player: frame-exact video, timeline, notes. State lives in hooks (usePlayback, useDiff, useQa,
// useVerify, useWalkie, useShortcuts); this file wires them to the pieces on screen.

import { useQueryClient } from '@tanstack/react-query';
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { projectOfFolder } from '../../../lib/archived.ts';
import { stretchOf } from '../../../lib/findings.ts';
import { isOwner } from '../../../lib/ownership.ts';
import { rangeOnGrid } from '../../../lib/range.ts';
import { renderKey } from '../../../lib/renderKey.ts';
import { SETUP_AGENT_LABELS } from '../../../lib/sampleLoop.ts';
import { approvalsOf, verdictOn } from '../../../lib/stage.ts';
import { isAgent, isQuestion, isRequired, timecode, timeToFrame } from '../../../lib/time.ts';
import type { CopiesResponse } from '../../../lib/types.ts';
import { ReadOnlyScope, useAuthStatus, useCan } from '../api/auth.ts';
import { api, enc } from '../api/client.ts';
import { useSSE } from '../api/events.ts';
import { type NewComment, useCommentActions, useRequest } from '../api/mutations.ts';
import { keys, useAnalysis, useAudience, useInfo, useLibrary, useReview, useTracks, useTranscript, useWaveform } from '../api/queries.ts';
import { useRunActions, useRunDetail, useRuns } from '../api/runs.ts';
import { spriteUrl, useSprite } from '../api/sprite.ts';
import type {
  ActivityWords,
  DraftsSent,
  FrameRange,
  LibraryResponse,
  MediaInfo,
  PlacedComment,
  QaItem,
  ReviewResponse,
  Shape,
  Tool,
  Version,
} from '../api/types.ts';
import { billingCode } from '../billing/code.ts';
import { t } from '../i18n/index.ts';
import { useLang } from '../i18n/T.tsx';
import { clamp, fileName } from '../lib/format.ts';
import { useHiddenNotes } from '../lib/hidden.ts';
import { useStableCallback } from '../lib/hooks.ts';
import { loader, useLoaded, usePainted } from '../lib/lazy.ts';
import { useReopen } from '../lib/leave.tsx';
import { usePhone } from '../lib/media.ts';
import { backToLibrary } from '../lib/nav.ts';
import { errorMessage, toast, toastError } from '../lib/toast.ts';
import { archivedCode, useHeldArchive } from '../library/archiving.ts';
import { inlineBody, sendRef } from '../refs/api.ts';
import { GOTO_FRAME, type GotoFrame } from '../refs/model.ts';
import { say } from '../sessions/activityWords.ts';
import { useListening, useListenNudge, waitingOnAgent, waitsForStart } from '../sessions/listening.tsx';
import { progressOf } from '../sessions/runState.ts';
import { isOpen, type RunLike, runShown } from '../sessions/runWords.ts';
import { useWakeChoice } from '../sessions/Wake.tsx';
import { ShareModal } from '../share/ShareModal.tsx';
import { I } from '../ui/icons.tsx';
import { Button, EmptyState } from '../ui/system.tsx';
import { asksWithPicks } from './AskCard.tsx';
import { AutoCheck, FINDING } from './AutoCheck.tsx';
import { type RangePlay, showSampleAgentAs } from './CommentCard.tsx';
import { CompareBar } from './CompareBar.tsx';
import { COMPOSER_TOOLS, Composer, type ComposerPayload, type SaveHow } from './Composer.tsx';
import { DockFoot } from './DockFoot.tsx';
import { DrawBar } from './DrawBar.tsx';
import type { DraftFocus } from './drafts/Unsent.tsx';
import { useUnsent } from './drafts/useUnsent.ts';
import { findingWords } from './findingWords.ts';
import { lastStillWrong } from './fixCheck.ts';
import { HelpModal } from './HelpModal.tsx';
import { MicButton } from './MicButton.tsx';
import { frameMarks } from './marks.ts';
import { type Filter, NotesPanel, type PanelView, type SheetState } from './NotesPanel.tsx';
import { grouped, groupOf } from './noteGroups.ts';
import { noteAt, stepNote, tagCounts, withTag } from './noteRows.ts';
import { PhoneTools, PhoneTransport } from './PhoneDock.tsx';
import { PlayerLoading } from './PlayerLoading.tsx';
import { PlayerTopbar } from './PlayerTopbar.tsx';
import { patchOf } from './partWords.ts';
import { deviceById } from './phone/devices.ts';
import type { PhoneView } from './phone/view.ts';
import { useKeyboard, useSideways, useStillPicture } from './phoneSheet.ts';
import { pendingPreview, previewSource, previewUrl } from './previews.ts';
import { QualityLabel } from './Quality.tsx';
import type { CopyId } from './quality.ts';
import { ReviewHud } from './ReviewHud.tsx';
import { RunStrip } from './RunStrip.tsx';
import { RecordButton } from './record/RecordButton.tsx';
import { recordUi, useRecordFeedback } from './record/useRecordFeedback.ts';
import { SidewaysBar, scrollToNotes, TapFlash, useBarAwake, usePictureTap } from './SidewaysBar.tsx';
import Stage, { type Pane } from './Stage.tsx';
import Timeline from './Timeline.tsx';
import { Transport } from './Transport.tsx';
import { useDiff } from './useDiff.ts';
import { useFullscreen } from './useFullscreen.ts';
import { useOriginalStill } from './useOriginalStill.ts';
import { type BSource, RATES, usePlayback } from './usePlayback.ts';
import { usePlayerPrefs } from './usePlayerPrefs.ts';
import { useQa } from './useQa.ts';
import { useQuality, useQualityWatch } from './useQuality.ts';
import { useShortcuts } from './useShortcuts.ts';
import { useTeamWatch } from './useTeamWatch.ts';
import { type AbState, type CompareMode, compareState, useVerify } from './useVerify.ts';
import { useWalkie } from './useWalkie.ts';
import { VerifyPanel } from './VerifyPanel.tsx';
import { WalkieHud } from './WalkieHud.tsx';
import { orientOf, presetById, presetsFor } from './zones.ts';

/** Under the check card (styles/check.css: --sp-4 to the stage's foot) and above it (--sp-3 to the pictures). */
const CARD_OFFSET = 16 + 12;

/** The side panel's Agent view: loaded when it is first opened (or the strip is pointed at). */
const agentViewCode = loader(() => import('./AgentView.tsx'));
/** A day: how long work that ended badly (failed, stopped) stays on the strip. */
const DAY_MS = 24 * 3600_000;
/** A phone's drawing tools have a strip of their own under the picture (mobile.css: --h-touch + --sp-1, and so in
 * --stage-min while a note is written), as on a review link. */
const PHONE_TOOLS = 48;
/** Full screen's bar (fullbar.css), kept clear of the picture while a note is written: it may be drawn on to its edge. */
const FULL_BAR = 64;
/** "Not sent yet" in the notes panel: loaded once there is something to show in it. */
const unsentUi = loader(() => import('./drafts/Unsent.tsx'));
/** The bar of theater mode and full screen: loaded when the player first needs it. */
const fullBarCode = loader(() => import('./FullBar.tsx'));
/** Publishing a final version (publish/Publishing.tsx): loaded when "Publish…" is chosen or the address asks for it. */
const publishUi = loader(() => import('../publish/Publishing.tsx'));

type Grid = Pick<Version, 'v' | 'fps' | 'frames'>;
/** Frame `f` of version `cv` on `target`'s grid: the same index at the same rate, else the frame on screen at that moment. */
function frameOnGrid(versions: Grid[], cv: number, f: number, target: Grid) {
  const own = versions.find((x) => x.v === cv);
  const at = !own || cv === target.v || own.fps === target.fps ? f : timeToFrame(f / own.fps, target.fps);
  return clamp(at, 0, target.frames - 1);
}

interface PlayerProps {
  slug: string;
  focus: string | null;
  startFrame: string | null;
  /** Open this version (?v=), e.g. from a frame reference. */
  startV?: string | null;
  /** Open verify mode at this note (?verify=<id>). */
  verifyAt?: string | null;
  /** Open with the Agent view (?agent=1: a board card's line about the agent's work). */
  atAgent?: boolean;
  /** Drawn before the server has said who you are (App's loading state): the player's loading layout, nothing asked. */
  pending?: boolean;
}

/** The sample's "That's the loop" (onboarding/LoopDone.tsx): loaded only while the sample is open. */
const loopDoneCode = loader(() => import('../onboarding/LoopDone.tsx'));

/** What a phone's notes show by default: what needs the person and what is open (noteGroups.ts). */
const phoneShows = (c: PlacedComment) => {
  const g = groupOf(c);
  return g === 'needs' || g === 'open';
};

export default function Player({ slug, focus, startFrame, startV = null, verifyAt = null, atAgent = false, pending = false }: PlayerProps) {
  const { data, error } = useReview(pending ? null : slug);
  const phone = usePhone();
  // The library already knows the video's shape: tablets size the stage by it while the review loads.
  const known = useQueryClient()
    .getQueryData<LibraryResponse>(keys.library)
    ?.videos.find((v) => v.slug === slug);
  if (error && !data)
    return (
      <div className="page">
        <div className="topbar">
          <button type="button" className="btn ghost sm" onClick={backToLibrary}>
            <I name="back" size={16} /> {t('Library')}
          </button>
        </div>
        <EmptyState
          art="error"
          titleAs="h2"
          title={t('This video can’t be opened')}
          action={
            <Button variant="primary" onClick={backToLibrary}>
              {t('Back to the library')}
            </Button>
          }
        >
          {error.message}
        </EmptyState>
      </div>
    );
  if (!data)
    return (
      <PlayerLoading
        slug={slug}
        phone={phone}
        ar={known?.width ? known.height / known.width : undefined}
        agent={!!known?.run && known.run.state !== 'done'}
        versions={known?.versions}
      />
    );
  return <PlayerView data={data} slug={slug} focus={focus} startFrame={startFrame} startV={startV} verifyAt={verifyAt} atAgent={atAgent} />;
}

/**
 * A post of this video changed (drafted, sending, out, failed: an upload tells every second or two): the composer's
 * posts and the stage line ("YouTube posted") follow, at once and then at most once a second. Here, not in api/live.ts:
 * only the player shows posts, and the first paint carries nothing of publishing.
 */
function usePostEvents(slug: string) {
  const qc = useQueryClient();
  const timer = useRef<{ t: ReturnType<typeof setTimeout>; again: boolean } | null>(null);
  useEffect(() => () => clearTimeout(timer.current?.t), []);
  useSSE('posts', (d) => {
    if (d.slug !== slug) return;
    if (timer.current) {
      timer.current.again = true;
      return;
    }
    const run = () => {
      qc.invalidateQueries({ queryKey: ['posts'] });
      qc.invalidateQueries({ queryKey: keys.review(slug), exact: true });
    };
    run();
    const t = setTimeout(() => {
      const again = timer.current?.again;
      timer.current = null;
      if (again) run();
    }, 1000);
    timer.current = { t, again: false };
  });
}

// The B side of an A/B comparison: another version of this video, or a sibling video from the same project. `b.src` is
// its original; which of its copies plays is the quality choice's (useQuality), from `media`.
interface BSide {
  b: BSource;
  slug: string;
  v: number;
  media: MediaInfo | undefined;
}
function useBSource(ab: AbState, data: ReviewResponse): BSide | null {
  const other = ab?.key.startsWith('s:') ? ab.key.slice(2) : null;
  const sibling = useReview(other).data;
  if (!ab?.key) return null;
  if (ab.key.startsWith('v:')) {
    const bv = data.review.versions.find((x) => x.v === Number(ab.key.slice(2)));
    const media = bv && data.media[bv.v];
    return bv && media?.url
      ? {
          b: { key: `${data.slug} v${bv.v}`, src: media.url, W: bv.width, H: bv.height, fps: bv.fps, frames: bv.frames, label: `V${bv.v}` },
          slug: data.slug,
          v: bv.v,
          media,
        }
      : null;
  }
  if (!sibling || !other) return null;
  const lv = sibling.review.versions[sibling.review.versions.length - 1];
  const media = sibling.media[lv.v];
  return {
    b: { key: `${other} v${lv.v}`, src: media?.url || null, W: lv.width, H: lv.height, fps: lv.fps, frames: lv.frames, label: sibling.summary.name },
    slug: other,
    v: lv.v,
    media,
  };
}

/** Asks the server to make a light copy of a version (POST …/copies) and puts its answer where the player reads it:
 * the copy shows as on its way at once, and the review's announcement brings its URL when it is there. */
function useCopies() {
  const qc = useQueryClient();
  return useCallback(
    async (slug: string, v: number, id: CopyId) => {
      const { copies } = await api<CopiesResponse>(`/api/review/${enc(slug)}/versions/${v}/copies`, { method: 'POST', body: { id } });
      qc.setQueryData<ReviewResponse>(keys.review(slug), (d) => {
        const info = d?.media[v];
        return d && info ? { ...d, media: { ...d.media, [v]: { ...info, copies } } } : d;
      });
    },
    [qc],
  );
}

// Words and segments from the project's timeline.json / words.json, in this version's frames.
function useProjectTracks(slug: string, fps: number) {
  const tracks = useTracks(slug);
  return useMemo(() => {
    const tf = tracks?.fps || fps;
    const words =
      tracks?.words?.map((w) => (w.seconds ? { w: w.w, in: w.in * fps, out: w.out * fps } : { w: w.w, in: (w.in / tf) * fps, out: (w.out / tf) * fps })) ??
      null;
    const segments = tracks?.segments?.map((s) => ({ ...s, in: (s.in / tf) * fps, out: (s.out / tf) * fps })) ?? null;
    return { tracks, words, segments };
  }, [tracks, fps]);
}

interface ComposerState {
  shapes: Shape[];
  tool: Tool;
  /** Words picked in the transcript: the note asks for them to be said differently. */
  words?: string;
  /** About the whole video: nothing to draw on, the drawing tools leave the picture. */
  whole?: boolean;
  /** Counts the asks for the text to take the focus again (a section drawn on the timeline while it is open). */
  focus?: number;
}

function PlayerView({
  data,
  slug,
  focus,
  startFrame,
  startV,
  verifyAt,
  atAgent,
}: {
  data: ReviewResponse;
  slug: string;
  focus: string | null;
  startFrame: string | null;
  startV: string | null;
  verifyAt: string | null;
  atAgent: boolean;
}) {
  const { review, media } = data;
  const info = useInfo();
  // A video in an archived project (lib/archived.ts) is read only here: watch, read, download — nothing new. Restored
  // (or archived) a moment ago in this tab, it is so at once (library/archiving.ts).
  const held = useHeldArchive(projectOfFolder(review.folder));
  const frozen = held === undefined ? !!data.summary.project_archived : !!held;
  const qc = useQueryClient();
  const allowed = useCan(frozen);
  const lang = useLang();
  // the first run's sample: its agent wears the name of the agent picked in the setup, and closing its loop says so
  const picked = useAuthStatus().data?.user?.prefs?.onboarding?.agent;
  const sampleAgent = data.summary.sample && picked ? SETUP_AGENT_LABELS[picked] : null;
  showSampleAgentAs(sampleAgent);
  const SampleEnd = useLoaded(loopDoneCode, !!data.summary.sample)?.default;
  // The first loop on a video of the workspace's own, while a trial runs (conversion/Value.tsx): never on the sample
  const Loop = useLoaded(billingCode, !!info?.billing && !data.summary.sample)?.LoopMoment;
  const latestV = review.versions[review.versions.length - 1].v;
  const [v, setV] = useState(() => review.versions.find((x) => String(x.v) === startV)?.v ?? latestV);
  const ver = review.versions.find((x) => x.v === v) || review.versions[review.versions.length - 1];
  const { fps, width: W, height: H, frames: N } = ver;
  const m = media[ver.v];

  const [prefs, setPref] = usePlayerPrefs();
  const orient = orientOf(W, H);
  const presetList = presetsFor(W, H);
  const presetKey = `preset.${orient}`;
  // Two choices, each drawing one thing (playerPrefs.ts): the safe zones over the picture (per orientation, G), and the
  // phone view (V) — Off, Full height or an app's interface around the picture — on the phone picked last.
  const preset = presetById(presetList.some((p) => p.id === prefs[presetKey]) ? prefs[presetKey] : 'none');
  const model = deviceById(prefs.device);
  const device = prefs.phone ? model : null;
  const apps = presetList.filter((p) => p.app);
  const phoneView: PhoneView = {
    device,
    model,
    app: apps.find((p) => p.id === prefs.phoneApp) ?? null,
    apps,
    onView: (choice) => {
      if (choice === 'off') return setPref('phone', false);
      // a landscape video has no app to show: its Full height leaves the app vertical videos are shown in alone
      if (apps.length) setPref('phoneApp', choice);
      if (!prefs.phone) setPref('phone', true);
    },
    onDevice: (id) => {
      setPref('device', id);
      if (!prefs.phone) setPref('phone', true);
    },
  };

  const [ab, setAb] = useState<AbState>(null);
  const verifyActive = useRef(false);
  // Verify mode on a fix preview: side by side or a wipe between the render and the preview, and the wipe's position.
  const [previewView, setPreviewView] = useState<{ mode: 'side' | 'wipe'; pos: number }>({ mode: 'side', pos: 0.5 });
  const clipRef = useRef<HTMLVideoElement | null>(null);
  const bSide = useBSource(ab, data);
  // What plays of the version: the original or a light copy, by the quality choice (Auto unless the person picked one:
  // quality.ts). A phone — the server names its copy to a phone alone (MediaInfo `phone`) — starts on that copy, as
  // before; the other side of a compare plays its own copy of the same kind.
  const askCopies = useCopies();
  const smallScreen = usePhone();
  const quality = useQuality({
    a: { key: `${slug} v${ver.v}`, sources: m, ask: (id) => askCopies(slug, ver.v, id) },
    b: bSide ? { key: `${bSide.slug} v${bSide.v}`, sources: bSide.media, ask: (id) => askCopies(bSide.slug, bSide.v, id) } : null,
    phone: !!m?.phone,
    seconds: ver.duration,
    small: smallScreen,
  });
  const bUrl = quality.bUrl;
  const b = useMemo<BSource | null>(() => (bSide ? { ...bSide.b, src: bUrl ?? null } : null), [bSide, bUrl]);
  // Quiet: while playing, only what shows the frame renders per frame (frameStore.ts), not the whole player.
  const pb = usePlayback({ ver, url: quality.url, kind: quality.kind, hold: quality.hold, startFrame, b, quiet: true });
  useQualityWatch(quality, pb.video);
  const { frame, frameRef, seek } = pb;
  // While a light copy rests on a frame — paused, the seek landed (the picture is that frame: `shown`), nothing held
  // back — that frame from the original lies over it (useOriginalStill.ts); in a compare each side its own version's,
  // B's on its own grid.
  const rests = !!m?.ready && !pb.playing && !pb.revSpeed && !quality.hold && pb.shown === frame;
  const stillA = useOriginalStill({ on: rests && !!quality.playing && quality.playing.id !== 'original', slug, v: ver.v, frame });
  const stillB = useOriginalStill({
    on: rests && !!bSide && !!quality.bKind && quality.bKind !== 'original',
    slug: bSide?.slug ?? '',
    v: bSide?.v ?? 0,
    frame: bSide ? Math.min(timeToFrame(frame / fps, bSide.b.fps), Math.max(0, (bSide.b.frames || 1) - 1)) : 0,
  });
  // what the person watching plays, for Insights and the viewers chip (lib/views.ts); who watched, for the chip
  useTeamWatch(slug, ver.v, pb.videoRef, pb.playing);
  const audience = useAudience(slug, ver.v).data ?? null;
  const band = prefs.views === true && !!audience && audience.v === ver.v && audience.retention.length > 0;

  const [composer, setComposer] = useState<ComposerState | null>(null);
  // Check mode's Still wrong, its reason being given: what is drawn on the version being checked, on the frame of its
  // first mark (it goes with the reason: the agent gets that picture), and the tool in hand. Null: not giving one.
  const [wrongDraw, setWrongDraw] = useState<{ tool: Tool; shapes: Shape[]; frame: number | null } | null>(null);
  const [selected, setSelected] = useState<string | null>(focus || null);
  const [filter, setFilter] = useState<Filter>('active');
  // a tag picked in the filter row narrows the list, with the filter beside it; it belongs to its video
  const [tag, setTag] = useState<string | null>(null);
  // the done notes, folded at the end of the list until asked for (or a filter that is about them)
  const [doneOpen, setDoneOpen] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a picked tag belongs to the video it was picked on
  useEffect(() => setTag(null), [slug]);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  // back from a page the Share dialog was left for (Settings → Review links): open again, scrolled as it was
  const [shareTop, setShareTop] = useState<number | undefined>(undefined);
  useReopen('share', (r) => {
    if (r.slug !== slug) return;
    setShareTop(typeof r.top === 'number' ? r.top : undefined);
    setSharing(true);
  });
  // the publishing composer: open on a post (its id) or the first ("1"); the address can ask for it (?publish=, read here
  // rather than by the app's router: nothing of publishing in the first paint)
  const publishAt = new URLSearchParams(location.hash.split('?')[1] ?? '').get('publish');
  const [publishing, setPublishing] = useState<string | null>(publishAt);
  const [publishAsked, setPublishAsked] = useState(publishAt);
  if (publishAt !== publishAsked) {
    setPublishAsked(publishAt);
    if (publishAt) setPublishing(publishAt);
  }
  const Publishing = useLoaded(publishUi, !!publishing)?.default;
  usePostEvents(slug);
  const [help, setHelp] = useState(false);
  // Review mode: the open notes at the moment it started, in timeline order, and where we are.
  const [walk, setWalk] = useState<{ ids: string[]; i: number } | null>(null);
  const comments = useCommentActions(slug);
  const queryClient = useQueryClient();
  // Phones: notes in a bottom sheet, A/B and before/after stacked with a swipe between them.
  const phone = usePhone();
  // opened for the agent's work (a board card's line): the Agent view, in a sheet that shows it
  const [sheet, setSheet] = useState<SheetState>(atAgent && phone ? 'half' : 'peek');
  // …and the on-screen keyboard: while it is up the player fits the room above it (phoneSheet.ts; held sideways the
  // player is a page that scrolls, which the browser scrolls to the field itself)
  const sideways = useSideways();
  const upright = phone && !sideways;
  const keyboard = useKeyboard(upright);
  // a note on the picture being written: its drawing tools (on a phone in their strip under the picture)
  const drawing = composer && composer.words == null && !composer.whole;
  const drawStrip = phone && !!drawing && !keyboard;
  // A tap on a phone's picture plays or pauses, unless a drawing tool is in hand (below: Stage's onTap). Held sideways
  // the picture fills the screen and its bar comes with the tap, fading while it plays (SidewaysBar.tsx).
  const watching = phone && sideways;
  const bar = useBarAwake(watching, pb.playing || !!pb.revSpeed);
  // A desk's theater mode (F): the picture alone in the window, under a bar that fades (FullBar.tsx). Full screen (⇧F)
  // is the same on the whole screen, and goes back to the view it came from.
  const full = useFullscreen();
  const [theater, setTheater] = useState(false);
  const alone = (theater || full.on) && !phone;
  const toggleTheater = () => {
    if (full.on) full.toggle();
    setTheater(!alone);
  };
  const FullUI = useLoaded(fullBarCode, alone);
  // the usual controls go once the bar that stands in for them is here
  const cinema = alone && !!FullUI;
  const [flash, setFlash] = useState<{ n: number; playing: boolean } | null>(null);
  const tapPicture = usePictureTap(() => {
    const play = !(pb.playing || pb.revSpeed);
    if (play) pb.play();
    else pb.pause();
    setFlash((x) => ({ n: (x?.n ?? 0) + 1, playing: play }));
    bar.wake();
  });
  const mainRef = useRef<HTMLElement>(null);
  useStillPicture(mainRef, `${sheet} ${composer ? 'composing' : ''} ${keyboard ? 'kb' : ''}`, upright, drawStrip ? PHONE_TOOLS : 0);
  // where the timeline's zoom goes: the transport row's slot (a phone: the row of tools under the timeline)
  const [zoomSlot, setZoomSlot] = useState<HTMLDivElement | null>(null);
  const [showB, setShowB] = useState(false);
  // Notes or the transcript. The transcript comes back only on the video it was open on, only while speech-to-text
  // runs, and never over open notes: a remembered tab must not hide another video's notes behind an empty panel.
  const speech = info ? (info.stt ? info.stt.backend !== 'off' && info.stt.available : info.whisper) : false;
  // The Transcript's tab: where the version has speech, or its transcript is on its way or there. What was heard is
  // read only if the Transcript asked for it already (never heard just to decide): heard and silent, or speech-to-text
  // off, it stays away; not heard yet, a version with sound on a server that hears offers it.
  const heard = useTranscript(slug, ver.v, false).data;
  const transcriptTab = heard ? heard.state !== 'off' && !(heard.state === 'ready' && !heard.transcript.words.length) : speech && review.meta?.audio !== null;
  const [view, setViewState] = useState<PanelView>(() =>
    atAgent ? 'agent' : prefs.panel === slug && speech && !review.comments.some((c) => c.status === 'open' || c.status === 'fixed') ? 'transcript' : 'notes',
  );
  const setView = useCallback(
    (x: PanelView) => {
      setViewState(x);
      setPref('panel', x === 'transcript' ? slug : undefined);
    },
    [setPref, slug],
  );

  // new render arrived: the player follows it from the newest, unless a note is being written or feedback recorded about
  // the one on screen (a recording ends on the version it was made on: useRecordFeedback)
  const prevLatest = useRef(latestV);
  const recording = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: react to a new newest version only
  useEffect(() => {
    if (latestV === prevLatest.current) return;
    if (v === prevLatest.current && !composer && !recording.current) {
      setV(latestV);
      toast(t('New version: now showing V{latestV}', { latestV }), 'ok');
    } else toast(t('V{latestV} is available', { latestV }));
    prevLatest.current = latestV;
  }, [latestV]);

  // ---------------------------------------------------------------- derived data
  const wave = useWaveform(slug, ver.v).data;
  const analysis = useAnalysis(slug, ver.v).data;
  const { tracks, words, segments } = useProjectTracks(slug, fps);
  const { diff, pending: diffPending, changes } = useDiff(slug, ver.v);
  const qa = useQa({ slug, v: ver.v, fps, review, onAccepted: setSelected });
  // Auto-check is in the panel's head only once it found something on this version; a Run again it started keeps it
  // there while it runs (its popover stays on it)
  const acFound = !qa.pending && (!!qa.failed || (qa.suggestions?.length ?? 0) > 0);
  const [acHad, setAcHad] = useState<{ v: number; found: boolean }>({ v: ver.v, found: false });
  if (!qa.pending && (acHad.v !== ver.v || acHad.found !== acFound)) setAcHad({ v: ver.v, found: acFound });
  const autoCheckFound = acFound || (!!qa.pending && acHad.v === ver.v && acHad.found);
  // a diamond picked on the timeline opens Auto-check's findings, the same one again too (a new number each time)
  const [findingAsked, setFindingAsked] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the findings' labels are words
  const findings = useMemo(
    () =>
      qa.suggestions?.map((x) => ({
        key: x.key,
        frame: x.frame,
        severity: x.severity,
        label: `${FINDING()[x.kind as keyof ReturnType<typeof FINDING>]?.label ?? x.kind}: ${findingWords(x, fps).what}`,
      })),
    [qa.suggestions, fps, lang],
  );
  const sprite = useSprite(ver.v === latestV && !phone && ver.hash ? spriteUrl(slug, renderKey(ver)) : null, slug, true);

  const toHere = useCallback((cv: number, f: number) => frameOnGrid(review.versions, cv, f, { v: ver.v, fps, frames: N }), [review.versions, ver.v, fps, N]);
  // Notes deleted a moment ago are gone from the screen while their Undo toast is up.
  const hidden = useHiddenNotes();
  const placed = useMemo(
    (): PlacedComment[] =>
      review.comments
        .filter((c) => !hidden.has(c.id))
        .map((c) => {
          const fh = toHere(c.v, c.frame);
          const own = review.versions.find((x) => x.v === c.v);
          return {
            ...c,
            frameHere: fh,
            timecodeHere: timecode(fh, fps),
            // through the end of its last frame, which at another frame rate may be more than that frame's start
            rangeHere: c.range ? rangeOnGrid(c.range, own?.fps || fps, fps, N) : null,
            ...(own?.width && own.height ? { shotSize: { width: own.width, height: own.height } } : {}),
            ...(own?.fps && own.frames ? { ownGrid: { fps: own.fps, frames: own.frames } } : {}),
          };
        }),
    [review.comments, review.versions, hidden, toHere, fps, N],
  );
  // "Mine": your own notes still in play; without accounts (local mode) that is everything the team wrote itself.
  const me = useAuthStatus().data?.user ?? null;
  const byStatus = useMemo(() => {
    const active = placed.filter((c) => c.status === 'open' || c.status === 'fixed');
    const closed = placed.filter((c) => c.status === 'verified' || c.status === 'wontfix');
    const questions = placed.filter((c) => c.status === 'open' && isQuestion(c));
    const mine = active.filter((c) => (me ? isOwner(c.author, c.author_id, me) : !isAgent(c.author) && !c.author.startsWith('guest:')));
    const check = placed.filter((c) => groupOf(c) === 'check');
    const current = placed.filter(phoneShows);
    return { active, questions, mine, closed, check, current, all: placed };
  }, [placed, me]);
  // What the list holds: every note in its group by default (the done ones folded at the end), or one of the filter's
  // lists. A phone's default is what needs the person and what is open: the fixes waiting for a check and the done
  // notes come when picked in its selector (NotesPanel.tsx). A note opened from elsewhere (the timeline, a link) shows in
  // its group, and stays while that view does: the playhead moving on, or another note picked, never takes a card that
  // is being answered away with its words.
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: a view picked, or another video, starts from what it shows
  useEffect(() => setKept(new Set()), [filter, slug]);
  useEffect(() => {
    if (selected) setKept((k) => (k.has(selected) ? k : new Set(k).add(selected)));
  }, [selected]);
  const shownBase = useMemo(
    () => (filter !== 'active' ? byStatus[filter] : phone ? placed.filter((c) => c.id === selected || kept.has(c.id) || phoneShows(c)) : placed),
    [filter, phone, placed, selected, kept, byStatus],
  );
  // Its tags with their counts; the picked one stays offered even where none has it, so it can be put down again.
  const tags = useMemo(() => {
    const counted = tagCounts(shownBase);
    return tag && !counted.some(([x]) => x === tag) ? [...counted, [tag, 0] as [string, number]] : counted;
  }, [shownBase, tag]);
  // In their groups (noteGroups.ts); within each, notes about the whole video first (they have no moment), then in
  // timeline order. ↑ / ↓ and the panel go by this order.
  const groups = useMemo(
    () =>
      grouped(
        withTag(shownBase, tag).sort((a, b) => Number(b.scope === 'video') - Number(a.scope === 'video') || a.frameHere - b.frameHere),
        doneOpen || filter === 'all' || filter === 'closed',
      ),
    [shownBase, tag, doneOpen, filter],
  );
  const list = groups.rows;
  // more than one person wrote the notes: the rows say whose each is
  const authors = useMemo(() => new Set(placed.filter((c) => !isAgent(c.author)).map((c) => c.author)).size, [placed]);
  // Open notes from an earlier version where the version on screen changed (its diff against the one before): a quiet
  // "V3 changed here" on their rows — a hint, never a fix to check (only what an agent marks fixed is one).
  const changedHere = useMemo(() => {
    const at = new Set<string>();
    if (!changes.length) return at;
    for (const c of placed) {
      if (c.status !== 'open' || c.fix_pending || c.check_again || c.v >= ver.v || c.scope === 'video' || !isRequired(c)) continue;
      const from = c.rangeHere ? c.rangeHere.in : c.frameHere;
      const to = c.rangeHere ? c.rangeHere.out : c.frameHere;
      if (changes.some((r) => r.in <= to && r.out >= from)) at.add(c.id);
    }
    return at;
  }, [placed, changes, ver.v]);
  const counts = useMemo(
    () => ({
      open: placed.filter((c) => c.status === 'open' && !c.fix_pending && isRequired(c)).length,
      fixed: placed.filter((c) => c.status === 'fixed').length,
      active: byStatus.active.length,
      mine: byStatus.mine.length,
      closed: byStatus.closed.length,
      all: placed.length,
      questions: byStatus.questions.length,
      check: byStatus.check.length,
      current: byStatus.current.length,
    }),
    [placed, byStatus],
  );
  // The last question answered: back to the open notes (the Questions tab only exists while there are some). The fixes
  // to check as a list of their own are a phone's (its selector); a desk shows them in their group.
  useEffect(() => {
    if ((filter === 'questions' && !counts.questions) || (filter === 'check' && !phone)) setFilter('active');
  }, [filter, counts.questions, phone]);
  const seg = segments?.find((x) => frame >= x.in && frame < x.out);
  const srcMap =
    seg && Number.isFinite(seg.src)
      ? `${seg.id} @ ${((seg.src ?? 0) + ((frame - seg.in) / fps) * seg.speed).toFixed(2)}s${seg.speed !== 1 ? ` ×${seg.speed}` : ''}`
      : null;
  const freezes = analysis?.freezes?.ranges || [];
  // The timeline marks every hold; only those Auto-check lists as looking like a problem in the must colour — an end
  // card, a title or a pause stays quiet (and so does everything until the check has said).
  const flagged = useMemo(
    () =>
      (qa.suggestions || [])
        .filter((x) => x.kind === 'freeze' && (x.likely ? x.likely === 'problem' : x.severity !== 'nice'))
        .flatMap((x) => x.holds ?? (x.range ? [x.range] : [])),
    [qa.suggestions],
  );
  const freezeMarks = useMemo(() => freezes.map((r) => ({ ...r, quiet: !flagged.some((s) => s.in <= r.out && r.in <= s.out) })), [freezes, flagged]);

  // drawings visible on the current frame (paused)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the marks' labels are words
  const marks = useMemo(
    () => (pb.playing ? '' : frameMarks({ placed, frame, selected, W, H, diff, qaPick: qa.pick })),
    [placed, frame, pb.playing, selected, W, H, diff, qa.pick, lang],
  );

  // ---------------------------------------------------------------- A/B
  const siblings = (useLibrary(!!ab).data?.videos ?? []).filter((x) => x.slug !== slug && x.project === review.project);
  // Versions someone approved (team or client): the natural thing to compare a new render against.
  const approved = useMemo(() => {
    const history = approvalsOf(review);
    return new Set(
      review.versions
        .filter((x) => verdictOn(history, 'team', x.v)?.status === 'approved' || verdictOn(history, 'client', x.v)?.status === 'approved')
        .map((x) => x.v),
    );
  }, [review]);
  const toggleAb = useStableCallback(() => {
    if (ab) return setAb(null);
    const others = review.versions.filter((x) => x.v !== ver.v);
    const b = others.filter((x) => approved.has(x.v)).at(-1) || others.at(-1);
    setAb(compareState(b ? `v:${b.v}` : '', (prefs.compare as CompareMode) || 'side'));
  });
  // The mode you last compared in comes back next time (verify mode's side by side doesn't count).
  // biome-ignore lint/correctness/useExhaustiveDependencies: remember the mode when it changes
  useEffect(() => {
    if (ab && !verifyActive.current && ab.mode !== prefs.compare) setPref('compare', ab.mode);
  }, [ab?.mode]);
  const compareWith = useStableCallback((bv: number) => setAb(compareState(`v:${bv}`, (prefs.compare as CompareMode) || 'side')));
  const swapAb = ab?.key.startsWith('v:')
    ? () => {
        const bv = Number(ab.key.slice(2));
        setAb({ ...ab, key: `v:${ver.v}` });
        setV(bv);
      }
    : undefined;

  // ---------------------------------------------------------------- comments
  const openComposer = () => {
    if (frozen) return;
    pb.pause();
    setComposer((c) => c || { shapes: [], tool: 'box' });
    if (view === 'agent') setView('notes');
    if (phone) setSheet((x) => (x === 'peek' ? 'half' : x));
  };
  const range = pb.inPt != null && pb.outPt != null ? { in: Math.min(pb.inPt, pb.outPt), out: Math.max(pb.inPt, pb.outPt) } : null;
  // The range a note is being written about (the timeline's in/out). Drawn for the note, it goes with it: saved or
  // cancelled, the timeline's in/out are cleared again; in/out set with I/O before writing stay for looping.
  const rangeForNote = useRef(false);
  const setRange = (r: FrameRange | null, forNote = true) => {
    pb.setIn(r ? r.in : null);
    pb.setOut(r ? r.out : null);
    if (r && forNote) rangeForNote.current = true;
  };
  const dropNoteRange = () => {
    if (rangeForNote.current) setRange(null, false);
    rangeForNote.current = false;
  };
  // Drawn on the timeline: the note starts at the range's first frame, the composer opens for it (already open: its text
  // takes the focus again), ready to type — no C, no trip up to the composer.
  const onTimelineRange = (r: FrameRange) => {
    setRange(r);
    seek(r.in);
    if (composer) setComposer((c) => (c ? { ...c, focus: (c.focus ?? 0) + 1 } : c));
    else openComposer();
  };
  // I and O mark a section while playing or scrubbing, nothing opens: an in after the out (or an out before the in)
  // starts a new one, as in an editor. C or ↵ writes a note on it, Esc (or X) clears it.
  const markIn = (f: number) => {
    if (pb.outPt != null && f > pb.outPt) pb.setOut(null);
    pb.setIn(f);
  };
  const markOut = (f: number) => {
    if (pb.inPt != null && f < pb.inPt) pb.setIn(null);
    pb.setOut(f);
  };
  const clearMarks = () => {
    pb.setIn(null);
    pb.setOut(null);
  };
  // The zoom is remembered per video (vr.player `zoom`: the dozen videos looked at last).
  const zoomMemory = useMemo(() => {
    let saved: Record<string, unknown> = {};
    try {
      saved = JSON.parse(String(prefs.zoom || '{}'));
    } catch {}
    return {
      initial: saved[slug] ?? null,
      onChange: (view: readonly [number, number] | null) => {
        const was = JSON.stringify(saved[slug] ?? null);
        if (was === JSON.stringify(view)) return;
        const rest = Object.entries(saved).filter(([k]) => k !== slug);
        const next = Object.fromEntries(view ? [...rest.slice(-11), [slug, view]] : rest);
        setPref('zoom', Object.keys(next).length ? JSON.stringify(next) : undefined);
      },
    };
  }, [prefs.zoom, slug, setPref]);
  // Words picked in the transcript: a note about the frames they are heard on, asking for other words.
  const changeWords = useStableCallback((w: { text: string; range: FrameRange }) => {
    pb.pause();
    setRange(w.range);
    seek(w.range.in);
    setComposer({ shapes: [], tool: 'none', words: w.text });
    if (phone) setSheet((x) => (x === 'peek' ? 'half' : x));
  });
  // Hear it again: detected, or in a language picked because detection got it wrong.
  const rerunTranscript = useStableCallback(async (language?: string) => {
    try {
      await api(`/api/review/${enc(slug)}/transcript/rerun?v=${ver.v}${language ? `&language=${encodeURIComponent(language)}` : ''}`, { method: 'POST' });
      await queryClient.invalidateQueries({ queryKey: keys.transcript(slug, ver.v) });
    } catch (e) {
      toastError(e);
    }
  });
  const playWords = useStableCallback((r: FrameRange) => pb.playSegments([r]));
  // The transcript compares with the version in the compare bar, else with the one before.
  const compareV = ab?.key.startsWith('v:') ? Number(ab.key.slice(2)) : null;
  const trBase = compareV !== null && compareV !== ver.v ? compareV : (review.versions.filter((x) => x.v < ver.v).at(-1)?.v ?? null);
  const textEdits = useMemo(() => placed.filter((c) => c.text_edit), [placed]);
  // A partial render on screen: the stretch it patches on the timeline, and where its seam jumps (lib/part.ts).
  // biome-ignore lint/correctness/useExhaustiveDependencies: its label is words
  const patch = useMemo(() => {
    const p = patchOf(ver);
    return p && ver.part ? { ...p, label: t('patched in V{v}, the rest is V{w}', { v: ver.v, w: ver.part.of }) } : null;
  }, [ver, lang]);
  // Save keeps the note as a draft; Send sends it with every draft here (drafts/useUnsent.ts). A Send with nothing else
  // waiting and nothing to ask or start goes straight to the review, as notes always did: on screen at once.
  const saveComment = async ({ refs: picked, overall, onProgress, ...payload }: ComposerPayload, how: SaveHow) => {
    // whether the agent waited as this was sent (once it has the note, it works on it)
    const toAgent = waiting;
    const inline = picked.map(inlineBody).filter((x): x is Record<string, unknown> => !!x);
    const body: NewComment = {
      v: ver.v,
      // A range note without a drawing sits on its first frame; one drawn on sits where it was drawn (inside its range).
      frame: overall ? 0 : range && !composer?.shapes.length ? range.in : frame,
      range: overall ? null : range,
      drawing: overall ? [] : composer?.shapes || [],
      ...payload,
      ...(inline.length ? { refs: inline } : {}),
      ...(overall ? { scope: 'video' as const } : {}),
    };
    const alone = how === 'send' && !unsent.count && unsent.way() === 'send';
    const c = alone ? await comments.add.mutateAsync(body) : await unsent.save(body);
    // The range is the note's now.
    if (body.range) {
      rangeForNote.current = true;
      dropNoteRange();
    }
    // Files go up once the note exists (one-time upload URLs); a file that fails leaves the note as it is.
    const files = picked.filter((p) => p.kind === 'file');
    for (const p of files)
      try {
        await sendRef(alone ? { kind: 'owner', comment: c.id } : { kind: 'draft', slug, comment: c.id }, p, {
          onProgress: (share) => onProgress(p.key, share),
        });
      } catch (e) {
        toast(t('{name}: {error}', { name: p.kind === 'file' ? p.file.name : '', error: errorMessage(e) }), 'error');
      }
    if (files.length) await (alone ? queryClient.invalidateQueries({ queryKey: keys.review(slug) }) : unsent.refresh());
    setComposer(null);
    if (!alone) {
      if (how === 'send') await unsent.send();
      else toast(t('Saved as a draft: only you see it until you send it'), 'ok');
      return;
    }
    setSelected(c.id);
    setFilter((f) => (f === 'active' || f === 'mine' || f === 'all' ? f : 'active'));
    toast(
      toAgent ? t('{name} got your note|{name} got your {n} notes', { n: 1, name: toAgent }) : t('Sent {id} at {timecode}', { id: c.id, timecode: c.timecode }),
      'ok',
    );
  };
  // A note picked on purpose (in the list, on the timeline, by N or a link), not reached by the playhead: a phone's
  // sheet brings its card into view whole (NotesPanel.tsx)
  const [pickedNote, setPickedNote] = useState<{ id: string; n: number } | null>(null);
  const selectComment = useCallback(
    (c: PlacedComment) => {
      setSelected(c.id);
      setPickedNote((x) => ({ id: c.id, n: (x?.n ?? 0) + 1 }));
      seek(c.frameHere);
    },
    [seek],
  );
  // A frame reference to this video, opened from a note: its version, at its frame.
  useEffect(() => {
    const go = (e: Event) => {
      const to = (e as CustomEvent<GotoFrame>).detail;
      if (to.slug !== slug) return;
      const target = review.versions.find((x) => x.v === to.v);
      // another version: its frame on its own grid (pb.jumpTo), never clamped by the one being left
      if (target && target.v !== ver.v) {
        setV(target.v);
        pb.jumpTo(to.frame, target.frames);
      } else seek(to.frame);
    };
    window.addEventListener(GOTO_FRAME, go);
    return () => window.removeEventListener(GOTO_FRAME, go);
  }, [slug, review.versions, ver.v, seek, pb.jumpTo]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the note in the URL, once
  useEffect(() => {
    if (!focus) return;
    const c = placed.find((x) => x.id === focus);
    if (c) {
      if (c.status === 'verified' || c.status === 'wontfix') setFilter('all');
      // With a frame in the URL too (the inbox preview's "Open in player"), the note opens and the frame stays.
      if (startFrame != null) setSelected(c.id);
      else selectComment(c);
    }
  }, []);
  const jumpComment = (dir: 1 | -1) => {
    // the notes as the list shows them (filter and tag), in timeline order
    const sorted = list.filter((c) => c.scope !== 'video');
    const at = frameRef.current;
    const c = dir > 0 ? sorted.find((x) => x.frameHere > at) : [...sorted].reverse().find((x) => x.frameHere < at);
    if (c) selectComment(c);
  };
  const walkTo = (ids: string[], i: number) => {
    const c = placed.find((x) => x.id === ids[i]);
    if (!c) return;
    pb.pause();
    setWalk({ ids, i });
    selectComment(c);
  };
  const stepReview = (dir: 1 | -1) => {
    if (verify.active) return;
    if (!walk) {
      const ids = byStatus.active
        .filter((c) => c.scope !== 'video')
        .sort((a, z) => a.frameHere - z.frameHere)
        .map((c) => c.id);
      if (!ids.length) return toast(t('No open notes to go through'));
      if (filter !== 'active' && filter !== 'all') setFilter('active');
      return walkTo(ids, dir > 0 ? 0 : ids.length - 1);
    }
    const i = walk.i + dir;
    if (i < 0) return;
    if (i >= walk.ids.length) {
      setWalk(null);
      return toast(t('Went through all {count} notes', { count: walk.ids.length }), 'ok');
    }
    walkTo(walk.ids, i);
  };
  const walkNote = walk ? placed.find((c) => c.id === walk.ids[walk.i]) : null;
  // ↑ / ↓: the note above or below the selected one in the list, opened there with the playhead on its frame — while the
  // list is what the panel shows (the transcript keeps its own keys)
  const stepList = (dir: 1 | -1) => {
    if (view !== 'notes') return false;
    const c = stepNote(list, selected, dir);
    if (c) selectComment(c);
    return true;
  };
  // A range note plays its range; a note on one frame, a moment around it.
  const playAround = (c: PlacedComment) =>
    pb.playSegments([c.rangeHere ?? { in: Math.max(0, c.frameHere - Math.round(fps)), out: Math.min(N - 1, c.frameHere + Math.round(fps * 2)) }]);
  // A range note's own buttons: play its range once, on repeat, or stop the repeat.
  const playRange = useStableCallback((c: PlacedComment, how: RangePlay) => {
    if (!c.rangeHere) return;
    if (how === 'stop') return pb.pause();
    setSelected(c.id);
    pb.playSegments([c.rangeHere], { loop: how === 'loop' });
  });

  // A finding shows itself: what moves (a freeze, a flash, black, the sound) plays from a moment before to a moment
  // after, so the stop and the start are seen; text is a spot on a still frame (its box shows on the paused frame).
  const showFinding = (x: QaItem, stretch?: FrameRange) => {
    qa.setPick(x);
    const s = stretch ?? stretchOf(x);
    if (!s) return;
    if (x.kind === 'typo' || x.kind === 'safe-zone') return seek(x.frame);
    pb.playSegments([{ in: Math.max(0, s.in - Math.round(fps * 0.75)), out: Math.min(N - 1, s.out + Math.round(fps * 0.5)) }]);
  };

  const nextFreeze = () => {
    const r = freezes.find((x) => x.in > frameRef.current) || freezes[0];
    if (r) {
      seek(r.in);
      pb.setIn(r.in);
      pb.setOut(r.out);
    }
  };

  // ---------------------------------------------------------------- what changed
  const jumpChange = (dir: 1 | -1) => {
    if (!changes.length)
      return toast(
        ver.v < 2 ? t('This is the first version') : diffPending ? t('Still comparing with the previous version…') : t('No changes since the previous version'),
      );
    const at = frameRef.current;
    const c = dir > 0 ? changes.find((r) => r.in > at) || changes[0] : [...changes].reverse().find((r) => r.in < at) || changes[changes.length - 1];
    seek(c.in);
  };
  const playChanges = () => {
    const pad = Math.round(fps * 0.6);
    const segs: { in: number; out: number }[] = [];
    for (const r of changes) {
      const a = Math.max(0, r.in - pad);
      const z = Math.min(N - 1, r.out + pad);
      const last = segs[segs.length - 1];
      if (last && a <= last.out) last.out = Math.max(last.out, z);
      else segs.push({ in: a, out: z });
    }
    pb.playSegments(segs);
  };

  // ---------------------------------------------------------------- verify mode
  const verify = useVerify({
    slug,
    review,
    placed,
    latestV,
    showLatest: () => setV(latestV),
    onStart: () => {
      setComposer(null);
      setFilter('active');
      // verify mode steps through notes: they show
      setView('notes');
      if (phone) {
        setSheet('half');
        setShowB(false);
      }
    },
    focus: selectComment,
    setAb,
  });
  verifyActive.current = verify.active;
  // The playhead reaching a note while paused — a step, a seek, playback stopping on it — opens it in the list, unless
  // the selected note is there too (two notes on one frame keep the one picked). Never while writing or checking.
  const listNow = useRef(list);
  listNow.current = list;
  // the frame the player opened on is where it starts, not a note it reached
  const openedOn = useRef<number | null>(frame);
  // biome-ignore lint/correctness/useExhaustiveDependencies: where the playhead stops decides, not every change of the list
  useEffect(() => {
    if (openedOn.current === frame) return;
    openedOn.current = null;
    if (pb.playing || composer || verify.active) return;
    const at = noteAt(listNow.current, frame);
    if (!at || at === selected) return;
    const current = listNow.current.find((c) => c.id === selected);
    if (current && noteAt([current], frame)) return;
    setSelected(at);
  }, [frame, pb.playing]);
  // A fix made in the project and shown as a still or clip before any render has it: verify mode checks it against
  // the render on screen at the frame it was made for.
  const fixPreview = verify.active && verify.item ? pendingPreview(verify.item, latestV) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: land on the preview's frame when verify mode reaches it
  useEffect(() => {
    if (fixPreview) seek(fixPreview.frame);
  }, [fixPreview?.id]);
  // A clip plays along with the render from its first frame; paused, it shows the frame under the playhead.
  useEffect(() => {
    const el = clipRef.current;
    if (fixPreview?.kind !== 'clip' || !el) return;
    const cfps = fixPreview.fps || fps;
    const t = Math.max(0, (frame - fixPreview.frame) / fps + 0.5 / cfps);
    if (pb.playing) {
      if (el.paused) {
        el.currentTime = t;
        el.play().catch(() => {});
      }
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - t) > 0.5 / cfps) el.currentTime = t;
    }
  }, [frame, pb.playing, fixPreview, fps]);
  const verifyOnPreview = async () => {
    const c = verify.item;
    if (!c || !fixPreview) return;
    try {
      // checked, it leaves the queue and check mode moves on by itself (useVerify reads the notes)
      await comments.patch.mutateAsync({ id: c.id, status: 'verified', preview: fixPreview.id });
      toast(t('Checked on the preview: the next version is compared with it'), 'ok');
    } catch (e) {
      toastError(e);
    }
  };
  // The note in the URL, once. A review cached from an earlier look (the inbox's preview, an earlier visit) shows first
  // and may not know the fix yet: the fresh one it is refetched into gets a second try.
  const verifyTries = useRef(verifyAt ? 2 : 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: tried when the queue changes (the review on screen, then the refetched one)
  useEffect(() => {
    if (!verifyAt || !verifyTries.current) return;
    verifyTries.current -= 1;
    if (!verify.queue.includes(verifyAt)) return;
    verifyTries.current = 0;
    verify.startAt(verifyAt);
  }, [verify.queue]);
  // Verify mode goes to its note's frame; a frame in the URL as well (the inbox preview's "Open in player", scrubbed
  // elsewhere) wins, once, right after it. This runs after useVerify's own effect in the same commit.
  const verifyFrame = useRef(verifyAt && startFrame != null ? Number.parseInt(startFrame, 10) : null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when verify mode has opened at the note
  useEffect(() => {
    if (!verify.active || verifyFrame.current == null || Number.isNaN(verifyFrame.current)) return;
    const f = verifyFrame.current;
    verifyFrame.current = null;
    seek(f);
  }, [verify.active]);

  // A link to this video while it is open (⌘K, the inbox's "Open in player", a notification) keeps the player and does
  // what the link says, as it does when a link opens the player: the version, the frame, the note, verify mode.
  const linked = useRef({ focus, startFrame, startV, verifyAt, atAgent });
  // biome-ignore lint/correctness/useExhaustiveDependencies: when the link changes, not when the review does
  useEffect(() => {
    const was = linked.current;
    if (was.focus === focus && was.startFrame === startFrame && was.startV === startV && was.verifyAt === verifyAt && was.atAgent === atAgent) return;
    linked.current = { focus, startFrame, startV, verifyAt, atAgent };
    // what it opens stands beside the picture
    setTheater(false);
    if (atAgent && !was.atAgent) {
      setView('agent');
      if (phone) setSheet((x) => (x === 'peek' ? 'half' : x));
    }
    const to = review.versions.find((x) => String(x.v) === startV);
    if (to) setV(to.v);
    // another version: the frame is on its grid and goes up with it (pb.jumpTo), never clamped by the one being left
    const other = to && to.v !== ver.v ? to : null;
    const c = focus ? placed.find((x) => x.id === focus) : null;
    if (c && (c.status === 'verified' || c.status === 'wontfix')) setFilter('all');
    const at = startFrame != null ? Number.parseInt(startFrame, 10) : null;
    if (verifyAt && verify.queue.includes(verifyAt)) {
      verifyFrame.current = at;
      verify.startAt(verifyAt);
    } else if (at != null && !Number.isNaN(at)) {
      if (other) pb.jumpTo(at, other.frames);
      else seek(at);
      if (c) setSelected(c.id);
    } else if (c && other) {
      setSelected(c.id);
      pb.jumpTo(frameOnGrid(review.versions, c.v, c.frame, other), other.frames);
    } else if (c) selectComment(c);
  }, [focus, startFrame, startV, verifyAt, atAgent]);

  // ---------------------------------------------------------------- walkie-talkie (hold T)
  const walkieContext = useCallback(
    () => ({ frame: frameRef.current, v: ver.v, playing: !!pb.videoRef.current && !pb.videoRef.current.paused }),
    [ver.v, frameRef, pb.videoRef],
  );
  const walkieSaved = useCallback(
    (c: { id: string; timecode: string }, audioOnly: boolean) => {
      setSelected(c.id);
      toast(
        audioOnly
          ? t('Pinned {id} at {timecode} (audio only)', { id: c.id, timecode: c.timecode })
          : t('Pinned {id} at {timecode}', { id: c.id, timecode: c.timecode }),
        'ok',
        {
          label: t('Undo'),
          onClick: () => comments.remove.mutate(c.id, { onError: toastError }),
        },
      );
    },
    [comments.remove],
  );
  const walkie = useWalkie({ slug, getContext: walkieContext, onSaved: walkieSaved });

  // ---------------------------------------------------------------- recorded feedback (⇧R)
  const recorder = useRecordFeedback({ slug, v: ver.v, fps, frames: pb.live, video: () => pb.videoRef.current, enabled: speech });
  recording.current = recorder.phase !== 'idle';
  const pendingRecordings = recorder.pending;
  const RecordUI = useLoaded(recordUi, recorder.phase !== 'idle' || pendingRecordings.length > 0);
  const [draftFocus, setDraftFocus] = useState<DraftFocus>(null);
  // Drafts to review: the notes show (not the transcript), and a peeking sheet opens.
  const hasDrafts = pendingRecordings.length > 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: when drafts appear, not on every change of the view
  useEffect(() => {
    if (!hasDrafts) return;
    if (view === 'transcript') setView('notes');
    if (phone) setSheet((x) => (x === 'peek' ? 'half' : x));
  }, [hasDrafts]);

  // ---------------------------------------------------------------- not sent yet (drafts/)
  // Notes saved as drafts and what recordings said go out together (Send, Send all); starting the agent for them
  // follows the person's choice, asked in the panel when they chose to be asked.
  const wake = useWakeChoice(review.session, data.summary.sessionActive, info?.home);
  // Notes for an agent that isn't listening wait until someone starts it: the first new one here says how, once.
  const listen = useListening(review.session, { active: data.summary.sessionActive, listening: data.summary.sessionListening });
  // The agent stopped listening while something waits on it (an answer to its question, notes sent since it handed
  // over): the run strip says to tell it "go on", calmly — once: it is in view wherever the notes are (the panel's head,
  // above the phone's dock), so the note doesn't repeat it — and goes by itself once it waits again (the agents' state
  // comes live). Then the toast below has nothing to add.
  const owedNote = useMemo(() => (review.session && waitsForStart(listen) ? waitingOnAgent(review) : null), [review, listen]);
  useListenNudge(slug, review.session, listen, data.summary.counts.open, allowed('agents') && data.summary.stage.stage !== 'final' && !owedNote);
  // A video with an agent: notes are kept and go to it together (the agent starts on the first note it gets). The
  // composer's main action keeps a note, "Not sent yet" sends them all; replies and answers still go at once.
  const batch = !!review.session && data.summary.stage.stage !== 'final';
  // The agent waits for notes right now (wait_for_feedback): one quiet line says it gets them when they're sent.
  const waiting = batch && listen === 'listening' ? (review.session?.name ?? null) : null;

  // ---------------------------------------------------------------- the agent's work (runs)
  // The review's summary carries the brief the strip starts from (undefined: an older server, no runs there); the
  // whole runs — the plan for the note rows, the version picker's who-made-it — come after the first paint, at once
  // while work goes on (the rows' plan lines). SSE `run` keeps them current (api/live.ts).
  const brief = data.summary.run;
  // biome-ignore lint/correctness/useExhaustiveDependencies: when the review's answer came (the brief is as of then)
  const briefAt = useMemo(() => Date.now(), [data]);
  const painted = usePainted();
  const runsQ = useRuns(slug, brief !== undefined && (painted || (!!brief && isOpen(brief))));
  const runs = runsQ.runs;
  // the run the card speaks of, picked the same way (lib/runCard.ts runToShow): the open one, else the last that ended
  // in the past day — so the strip and the agent button never speak of another run than the library's card
  const shownRun = useMemo(() => (runs ? runShown(runs) : null), [runs]);
  const newest: RunLike | null = runs ? shownRun : (brief ?? null);
  const asOf = runs ? runsQ.at : briefAt;
  // what the strip speaks of: work going on, or work that ended in the past day — badly (failed, stopped), waiting for
  // the person (a permission it lacks, a question: its process ended asking), or done while its fixes wait to be
  // checked (as the card does, sessions/runState.ts cardRun)
  const recent = !!newest && Date.now() - Date.parse(newest.ended ?? newest.started) < DAY_MS;
  const stripRun =
    newest &&
    (isOpen(newest) ||
      (recent && (newest.state === 'failed' || newest.state === 'stopped' || newest.state === 'needs_you')) ||
      (recent && newest.state === 'done' && verify.queue.length > 0))
      ? newest
      : null;
  // a video with an agent (assigned, or at work on it) has the agent's line, there while its work goes on or needs you
  const hasAgent = !!review.session || !!brief;
  const reachable = listen === 'listening' || listen === 'working' || (listen === null && !!data.summary.sessionActive);
  const noteAtId = useCallback((id: string) => review.comments.find((c) => c.id === id)?.timecode ?? null, [review.comments]);
  const sayRun = useCallback((w: ActivityWords) => say(w, noteAtId), [noteAtId]);
  // the plan's lines on the note rows while the strip speaks of the work (going on, or done with fixes to check: the
  // lines stay, so no row moves when it ends); before the runs arrive, the notes it likely holds keep their room
  const planRun = shownRun && stripRun === shownRun ? shownRun : null;
  const plans = useMemo(() => new Map((planRun?.plan ?? []).map((x) => [x.id, x])), [planRun]);
  const planPending = !runs && !!stripRun;
  const inHand = planRun && isOpen(planRun) ? (planRun.plan.find((x) => x.state === 'doing')?.id ?? null) : null;
  // the Agent view: its code when it is first opened, or as soon as the strip is pointed at
  const [warm, setWarm] = useState(false);
  const AgentUI = useLoaded(agentViewCode, view === 'agent' || warm);
  const [pickRun, setPickRun] = useState<string | null>(null);
  // new work on the video: the Agent view shows it, not the earlier work picked before
  const stripId = stripRun?.id ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: when the strip's work changes, not on every render
  useEffect(() => setPickRun(null), [stripId]);
  const draftsSent = useStableCallback((out: DraftsSent) => {
    setDraftFocus(null);
    setFilter((f) => (f === 'active' || f === 'mine' || f === 'all' ? f : 'active'));
    if (out.notes[0]) setSelected(out.notes[0].id);
  });
  const unsent = useUnsent({
    slug,
    enabled: allowed('comment'),
    recordings: pendingRecordings,
    wake,
    agent: review.session?.name ?? null,
    waiting: !!waiting,
    onSent: draftsSent,
  });
  const UnsentUI = useLoaded(unsentUi, unsent.drafts.length > 0 || !!unsent.asking || hasDrafts);
  // "Not sent yet" is on screen: its Send is the raised action (the composer's while a note is written).
  const unsentShown = !!UnsentUI && (unsent.drafts.length > 0 || !!unsent.asking || (unsent.recordings.length > 0 && !!RecordUI));
  // A recording's draft sent on its own (its card's Send): the same send with its id, as a typed draft's.
  const sendOneDraft = (id: string) => {
    if (unsent.sending || unsent.asking) return false;
    unsent.send(undefined, id);
    return true;
  };
  const showUnsent = () => {
    setTheater(false);
    setView('notes');
    if (phone) setSheet((x) => (x === 'peek' ? 'half' : x));
    requestAnimationFrame(() => document.querySelector('[data-testid=unsent]')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  };
  // Opening a video with notes you didn't send: said once, quietly; they wait at the top of the notes.
  const reminded = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the first answer is here
  useEffect(() => {
    if (reminded.current || !unsent.loaded) return;
    reminded.current = true;
    if (unsent.count > 0)
      toast(
        t('{n} note on this video is not sent yet|{n} notes on this video are not sent yet', { n: unsent.count }),
        'info',
        { label: t('Show'), onClick: showUnsent },
        { duration: 8000 },
      );
  }, [unsent.loaded]);

  // ---------------------------------------------------------------- keyboard
  useShortcuts({
    escape: (typing, t) => {
      if (lightbox) return setLightbox(null);
      if (verify.active && !typing) return verify.exit();
      // before the note below: leaving the mode must not cancel what is written
      if (theater && !typing && (composer || (!walk && !ab))) return setTheater(false);
      if (composer && !typing) {
        setComposer(null);
        return dropNoteRange();
      }
      if (typing) return t.blur();
      if (walk) return setWalk(null);
      if (ab) return setAb(null);
      // a section marked with I / O (or left from a cancelled note) goes
      if (pb.inPt != null || pb.outPt != null) return clearMarks();
      setSelected(null);
    },
    // ↵ on a marked section writes a note on it (like C)
    enter: () => range && !composer && !recorder.active && m?.ready && openComposer(),
    step: (n) => seek(frameRef.current + n),
    first: () => seek(0),
    last: () => seek(N - 1),
    togglePlay: () => (pb.playing || pb.revSpeed ? pb.pause() : pb.play()),
    pause: pb.pause,
    forward: () => {
      if (!pb.playing) return pb.play();
      const next = RATES[Math.min(RATES.length - 1, RATES.indexOf(pb.rate) + 1)] || 1;
      pb.setRate(pb.rate < 1 ? 1 : next);
    },
    reverse: () => pb.startReverse(pb.revSpeed ? Math.min(4, pb.revSpeed * 2) : 1),
    markIn: (jump) => (jump ? pb.inPt != null && seek(pb.inPt) : markIn(frameRef.current)),
    markOut: (jump) => (jump ? pb.outPt != null && seek(pb.outPt) : markOut(frameRef.current)),
    clearRange: clearMarks,
    toggleLoop: () => pb.setLoop((x) => !x),
    toggleMute: () => pb.setMuted((x) => !x),
    compose: () => !recorder.active && openComposer(),
    verify: frozen ? () => {} : verify.start,
    togglePhone: () => setPref('phone', !prefs.phone),
    theater: () => !phone && toggleTheater(),
    fullscreen: () => !phone && full.can && full.toggle(),
    change: jumpChange,
    talk: () => !frozen && !recorder.active && walkie.start(),
    record: () => (!frozen && speech && m?.ready && !composer ? recorder.toggle() : undefined),
    stopTalking: walkie.stop,
    cyclePreset: () => {
      const i = presetList.findIndex((p) => p.id === preset.id);
      setPref(presetKey, presetList[(i + 1) % presetList.length].id);
    },
    toggleAb,
    comment: jumpComment,
    note: stepList,
    review: stepReview,
    zoom: (to) => window.dispatchEvent(new CustomEvent('vr-zoom', { detail: to })),
    help: () => setHelp((x) => !x),
  });

  // ---------------------------------------------------------------- render
  const message = !m?.ready
    ? m?.busy
      ? t('The server is busy: this version can be played in a few minutes.')
      : m?.preparing
        ? t('Preparing a browser-playable copy of this version…')
        : m?.error || t('This version cannot be played.')
    : null;
  const verifying = verify.active && !!verify.item;
  // Still wrong drawn on the version being checked: its marks show on the frame they were made on (or, none yet, wherever
  // the playhead is: the first mark pins the frame)
  const wrongHere = verifying && wrongDraw && !fixPreview && (wrongDraw.frame === null || wrongDraw.frame === frame) ? wrongDraw : null;
  // what was found still wrong last time, drawn on the version now shown before: on its frame, as it was drawn
  const lastWrong = verifying && verify.item && verify.before ? lastStillWrong(verify.item) : null;
  const wrongBefore = lastWrong?.v === verify.before && lastWrong.reply.drawing?.length && lastWrong.reply.on_frame === frame ? lastWrong.reply.drawing : null;
  const paneA: Pane = {
    key: `a-${ver.v}`,
    src: pb.src,
    W,
    H,
    videoRef: pb.setVideo,
    muted: pb.muted,
    still: stillA,
    cover: pb.cover,
    keep: quality.hold,
    veiled: pb.veiled,
    marks,
    // The compare bar names both sides (A left, B right); verify mode and the phone's stacked panes label their own.
    label: ab && b ? (verifying ? t('After · V{v}', { v: ver.v }) : phone ? `V${ver.v}` : null) : null,
    draw:
      wrongDraw && verifying && !fixPreview
        ? // Still wrong, its reason being given: drawn on the version being checked, on one frame.
          {
            tool: wrongHere ? wrongDraw.tool : 'none',
            shapes: wrongHere ? wrongDraw.shapes : [],
            onAdd: (s) => {
              if (pb.playing) pb.pause();
              setWrongDraw((w) => (w ? { ...w, shapes: [...w.shapes, s], frame: w.frame ?? frameRef.current } : w));
            },
          }
        : composer
          ? {
              tool: composer.tool,
              shapes: composer.shapes,
              onAdd: (s) => setComposer((c) => (c ? { ...c, shapes: [...c.shapes, s] } : c)),
            }
          : recorder.active
            ? // Recording: draw with its tools; what was drawn shows on its frame while paused there.
              { tool: recorder.tool, shapes: pb.playing ? [] : recorder.strokes.filter((x) => x.f === frame).map((x) => x.shape), onAdd: recorder.addStroke }
            : draftFocus && !pb.playing && frame === draftFocus.frame && draftFocus.drawing.length
              ? // A draft looked at: its drawing (or the ring of its spot) on its frame.
                { tool: 'none', shapes: draftFocus.drawing, onAdd: () => {} }
              : null,
  };
  if (ab && b && ab.mode !== 'side')
    paneA.wipe = {
      src: b.src,
      label: phone ? b.label : '',
      videoRef: pb.setB,
      still: stillB,
      cover: pb.bCover,
      veiled: pb.bVeiled,
      mode: ab.mode,
      pos: ab.pos,
      setPos: (pos) => setAb((x) => (x ? { ...x, pos } : x)),
      blend: ab.blend,
      opacity: ab.opacity,
    };
  const panes: Pane[] = [paneA];
  if (ab && b && ab.mode === 'side') {
    const paneB: Pane = {
      key: `b-${ab.key}`,
      src: b.src,
      W: b.W,
      H: b.H,
      videoRef: pb.setB,
      muted: true,
      still: stillB,
      cover: pb.bCover,
      veiled: pb.bVeiled,
      label: verifying ? t('Before · {label}', { label: b.label }) : phone ? b.label : null,
    };
    if (verifying) {
      paneB.marks = marks;
      // compared with the version it was found still wrong on: what was drawn on it then, on its frame
      if (wrongBefore) paneB.draw = { tool: 'none', shapes: wrongBefore, onAdd: () => {} };
      panes.unshift(paneB); // before on the left, after on the right
    } else panes.push(paneB);
  }
  if (fixPreview) {
    // Before: the render at the preview's frame; after: the preview (stills stand, clips play along).
    const url = previewUrl(slug, fixPreview);
    const still = fixPreview.kind === 'still';
    const label = previewSource(fixPreview) ? `${t('Fix preview')} · ${previewSource(fixPreview)}` : t('Fix preview');
    panes.length = 0;
    paneA.label = t('Now · V{v}', { v: ver.v });
    paneA.wipe = undefined;
    panes.push(paneA);
    if (previewView.mode === 'wipe')
      paneA.wipe = {
        src: still ? null : url,
        image: still ? url : undefined,
        label,
        videoRef: clipRef,
        mode: 'wipe',
        pos: previewView.pos,
        setPos: (pos) => setPreviewView((x) => ({ ...x, pos })),
        blend: 'difference',
        opacity: 1,
      };
    else
      panes.push({
        key: `p-${fixPreview.id}`,
        src: still ? null : url,
        image: still ? url : undefined,
        W: fixPreview.width,
        H: fixPreview.height,
        videoRef: clipRef,
        muted: true,
        label,
      });
  }
  // Stacked on phones: after (the newest render, or the fix preview) shows by default; a swipe or the verify panel's
  // toggle shows before.
  const aIndex = fixPreview ? panes.length - 1 : panes.indexOf(paneA);
  const stack = phone && panes.length > 1 ? { show: showB ? 1 - aIndex : aIndex, onSwipe: () => setShowB((x) => !x) } : null;
  const onLightbox = useCallback((src: string) => setLightbox(src), []);
  const compareBar = ab && (
    <CompareBar
      ab={ab}
      setAb={setAb}
      versions={review.versions}
      v={ver.v}
      latestV={latestV}
      siblings={siblings}
      approved={approved}
      onSwap={swapAb}
      onClose={() => setAb(null)}
      inline={phone}
    />
  );
  const onShare = useCallback(() => setSharing(true), []);
  const onPublish = useCallback(() => setPublishing('1'), []);
  const closePublish = useCallback(() => {
    setPublishing(null);
    // the address no longer asks for it (a reload or Back won't open it again), and App's route forgets it too,
    // so the same ?publish= link opens it again
    if (/[?&]publish=/.test(location.hash)) {
      history.replaceState(history.state, '', location.hash.replace(/([?&])publish=[^&]*&?/, '$1').replace(/[?&]$/, ''));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  }, []);

  // ---------------------------------------------------------------- the strip and the Agent view
  const canSteer = allowed('agents');
  const canCheck = allowed('verify');
  const openAgent = useStableCallback(() => {
    if (phone) {
      setView('agent');
      setSheet((x) => (x === 'peek' ? 'half' : x));
      return;
    }
    setView(view === 'agent' ? 'notes' : 'agent');
  });
  // Answer: the question's note, open on its frame (its choices, or Compare and pick, one click away)
  const answer = useStableCallback((note: string | null) => {
    const c = note ? placed.find((x) => x.id === note) : null;
    setView('notes');
    if (c) {
      setFilter((f) => (c.status !== 'open' ? 'all' : f === 'questions' || f === 'active' || f === 'all' ? f : 'active'));
      selectComment(c);
    } else setFilter(counts.questions ? 'questions' : 'active');
    if (phone) setSheet((x) => (x === 'peek' ? 'half' : x));
  });
  // a plan's note: there on the timeline, picked in the list, the Agent view stays
  const showNote = useStableCallback((id: string) => {
    const c = placed.find((x) => x.id === id);
    if (c) selectComment(c);
  });
  // the Agent view, open (the agent menu's way to all its steps)
  const openAgentView = useStableCallback(() => {
    setView('agent');
    if (phone) setSheet((x) => (x === 'peek' ? 'half' : x));
  });
  const warmAgent = useCallback(() => setWarm(true), []);
  // the Agent view's writes, here so its own chunk carries none of their code
  const runActs = useRunActions(slug);
  const tellRequest = useRequest(slug);
  // Try again (Send again) of work Lampo started on this machine starts it again here, unless the person only sends
  const again = (id: string) =>
    runActs.retry.mutateAsync({ id, start: wake.here && wake.pref !== 'send' && runs?.find((r) => r.id === id)?.delivery === 'machine' });
  const stripActs = {
    stop: (id: string) => runActs.stop.mutateAsync(id),
    retry: again,
    nudge: (id: string) => runActs.nudge.mutateAsync(id),
    busy: runActs.stop.isPending || runActs.retry.isPending || runActs.nudge.isPending,
  };
  // the Agent view's run (one picked in the version picker, else the strip's, else the newest) and its kept steps
  const shownId = (pickRun && runs?.some((r) => r.id === pickRun) ? pickRun : null) ?? stripRun?.id ?? runs?.[0]?.id ?? null;
  const detail = useRunDetail(shownId, view === 'agent');
  const agentActs = {
    stop: (id: string) => runActs.stop.mutateAsync(id),
    retry: again,
    tell: async (text: string) => {
      await tellRequest.mutateAsync(text);
      toast(t('Sent to {name}', { name: stripRun?.agent.name ?? review.session?.name ?? t('the agent') }), 'ok');
    },
    busy: runActs.stop.isPending || runActs.retry.isPending,
    telling: tellRequest.isPending,
  };
  // a final video ships: its agent's idle line goes with the agent button (work still going on stays)
  const final = data.summary.stage.stage === 'final';
  const showStrip = hasAgent && (!final || !!stripRun);
  // "go on" is for whoever steers the agent, and not while a render or an upload it started says how far it is
  const goOn = !!owedNote && !!review.session && canSteer && !final && !(stripRun && progressOf(stripRun));
  // The top bar offers "Check N fixes" (status/StageControl.tsx; a phone's "Check" in the row under its bar) while
  // checking is the stage's next step: not with notes still open (it waits on the agent then), not on an archived
  // project's video (its banner stands there), not while a phone's row is the compare bar.
  const topChecks = !frozen && data.summary.stage.next.kind === 'verify' && !(phone && ab && !verifying);
  // + Note steps down while the view's raised door is another: the agent line's Answer, or checking the fixes (the top
  // bar's Check N fixes, the "To check" header's Check, the card's Looks right in check mode)
  const stripPrimary = !goOn && !!stripRun && stripRun.state === 'needs_you' && stripRun.needs?.kind !== 'permission' && stripRun.needs?.kind !== 'sign_in';
  // The panel's door to check mode is the "To check" header's Check: raised once the agent handed its work over (its
  // run done) where the top bar doesn't offer it — one raised door per view —, quiet while it still works or waits on
  // the person (+ Note is the view's one then), never while check mode runs (the card's Looks right is).
  const checkPrimary = !goOn && !topChecks && !frozen && canCheck && verify.queue.length > 0 && !verify.active && !stripPrimary && stripRun?.state === 'done';
  // A question with answers or options to pick stands open as its card in the list (AskCard.tsx): the card is the view's
  // door, nothing in it raised, so + Note steps down while it waits, an agent at work or not
  const askDoor = !frozen && allowed('comment') && list.some((c) => isQuestion(c) && asksWithPicks(c));
  // the question the agent asks offers answers or options to pick: they stand open on its card in the notes (AskCard.tsx)
  const askedNote = stripRun?.state === 'needs_you' && stripRun.needs?.note ? placed.find((c) => c.id === stripRun.needs?.note) : null;
  const askPicks = askedNote && asksWithPicks(askedNote) ? (askedNote.options?.length ? 'options' : 'one') : null;
  const strip = showStrip ? (
    <RunStrip
      slug={slug}
      run={stripRun}
      asOf={asOf}
      session={review.session}
      stalled={goOn}
      // a finished run's line stays while its fixes wait to be checked (the doors to checking are the top bar's and the
      // notes' "To check" header's)
      toCheck={verify.queue.length}
      askPicks={askPicks}
      nextV={latestV + 1}
      canSteer={canSteer}
      say={sayRun}
      onOpen={openAgent}
      onAnswer={answer}
      phone={phone}
      open={view === 'agent'}
      onWarm={warmAgent}
      act={stripActs}
    />
  ) : null;
  const agentView =
    view === 'agent' && AgentUI ? (
      <AgentUI.AgentView
        slug={slug}
        runs={runs}
        current={stripRun}
        pick={pickRun}
        onPick={setPickRun}
        asOf={asOf}
        session={review.session}
        me={me?.name ?? null}
        notes={placed}
        latestV={latestV}
        canSteer={canSteer}
        reachable={reachable || (!!stripRun && isOpen(stripRun) && stripRun.state !== 'lost')}
        say={sayRun}
        onNote={showNote}
        onAnswer={answer}
        act={agentActs}
        detail={detail}
      />
    ) : null;

  // the room the check card takes at the stage's foot (its height as it rests, its offset and a gap above it), so it
  // covers neither picture; 190 until it has been measured
  const [verifyRoom, setVerifyRoom] = useState(190);
  const roomForCard = useCallback((h: number) => setVerifyRoom(h + CARD_OFFSET), []);
  const verifyPanel = verify.active && verify.item && (
    <VerifyPanel
      item={verify.item}
      index={verify.index}
      total={verify.total}
      before={verify.before}
      after={latestV}
      busy={verify.busy}
      onVerify={() => verify.decide(true)}
      onReopen={(note) =>
        verify.decide(false, note, wrongDraw?.shapes.length && wrongDraw.frame !== null ? { frame: wrongDraw.frame, drawing: wrongDraw.shapes } : null)
      }
      onReopening={(on) => {
        // the reason is being given: the version being checked takes a drawing (a box to start with), paused
        if (on && !phone && !fixPreview) {
          if (pb.playing) pb.pause();
          setWrongDraw((w) => w ?? { tool: 'box', shapes: [], frame: null });
        } else setWrongDraw(null);
      }}
      drawOn={phone || fixPreview ? null : latestV}
      drawn={wrongDraw?.shapes.length ?? 0}
      onSkip={verify.advance}
      onExit={verify.exit}
      preview={fixPreview ? { p: fixPreview, url: previewUrl(slug, fixPreview) } : null}
      onVerifyPreview={verifyOnPreview}
      previewMode={previewView.mode}
      onPreviewMode={phone ? undefined : (mode) => setPreviewView((x) => ({ ...x, mode }))}
      side={phone && stack ? (showB ? 'before' : 'after') : undefined}
      onSide={phone && stack ? (x) => setShowB(x === 'before') : undefined}
      fps={fps}
      onPlayRange={verify.item.rangeHere ? () => verify.item?.rangeHere && pb.playSegments([verify.item.rangeHere]) : undefined}
      onRoom={phone ? undefined : roomForCard}
    />
  );
  return (
    // everything inside reads it: an archived project's video takes nothing new (api/auth.ts useCan)
    <ReadOnlyScope value={frozen}>
      <main
        ref={mainRef}
        className={
          phone
            ? `player phone-player ps-${sheet}${composer ? ' composing' : ''}${keyboard ? ' kb' : ''}`
            : `player${cinema ? ` full${composer || unsent.asking ? ' writing' : ''}` : ''}`
        }
        style={{ '--ar': H / W } as CSSProperties}
      >
        <PlayerTopbar
          phone={phone}
          data={data}
          v={ver.v}
          latestV={latestV}
          abOn={!!ab}
          approved={approved}
          home={info?.home}
          onVersion={setV}
          onToggleAb={toggleAb}
          onCompareWith={compareWith}
          strip={phone && ab && !verifying ? compareBar : null}
          onShare={onShare}
          onVerify={verify.active ? undefined : verify.start}
          onPublish={allowed('post') ? onPublish : undefined}
          frameNow={pb.live.get}
          runs={runs}
          run={stripRun}
          onAnswer={answer}
          onShowNote={showNote}
          onAgentView={openAgentView}
          archived={
            frozen
              ? {
                  onRestore: allowed('archive')
                    ? () => void archivedCode.load().then((x) => x.restoreProject(qc, projectOfFolder(review.folder) as string), toastError)
                    : undefined,
                }
              : null
          }
        />

        <Stage
          panes={panes}
          preset={preset.id === 'none' ? null : preset}
          phone={device}
          app={phoneView.app?.app ?? null}
          message={message}
          reserveBottom={verify.active && !phone ? verifyRoom : drawStrip ? PHONE_TOOLS : cinema && composer ? FULL_BAR : 0}
          reserveTop={ab && !verifying && !phone ? 52 : 0}
          pad={phone ? (watching ? 0 : 10) : cinema ? 0 : undefined}
          stack={stack}
          onTap={(phone || cinema) && !(paneA.draw && paneA.draw.tool !== 'none') ? tapPicture : undefined}
        >
          {/* which copy plays, whenever it isn't the original: above what the stage's foot holds */}
          <QualityLabel q={quality} still={!!stillA} lift={verify.active && !phone ? verifyRoom : drawStrip ? PHONE_TOOLS : cinema ? FULL_BAR : 0} />
          {(phone || cinema) && flash && <TapFlash key={flash.n} playing={flash.playing} />}
          {/* check mode and the walk through the notes have their own controls at the picture's foot */}
          {cinema && FullUI && !verify.active && !walk && (
            <FullUI.FullBar
              key={ver.v}
              pb={pb}
              fps={fps}
              N={N}
              sprite={sprite}
              aspect={W / H}
              onNote={!composer && m?.ready && !recorder.active && !frozen ? openComposer : undefined}
              fullscreen={full}
              onExit={toggleTheater}
            />
          )}
          {/* writing a note, its drawing tools' strip holds the picture's foot: the bar comes back after */}
          {watching && !drawStrip && (
            <SidewaysBar
              pb={pb}
              fps={fps}
              N={N}
              shown={bar.shown}
              onWake={bar.wake}
              notes={{
                word: t('Notes'),
                n: counts.current || null,
                label: counts.current ? `${t('Show notes')} · ${t('{n} open', { n: counts.current })}` : t('Show notes'),
              }}
              onNotes={() => scrollToNotes(mainRef.current?.querySelector(':scope > .side'))}
            />
          )}
        </Stage>
        <div className="stage-overlay">
          <WalkieHud state={walkie.state} level={walkie.level} timecodeOf={(f) => timecode(f, fps)} />
          {/* the drawing tools sit on the picture while a note is written (not for the transcript's words, not about the
            whole video, not while it plays: a note's marks are on the paused frame). A phone's picture is too small to
            carry them: there they lie flat in a strip of their own under it, there while the note is written (a tool
            picked while it plays pauses it), and away while the keyboard is up, when nothing is drawn. */}
          {drawing && (phone ? drawStrip : !pb.playing) && !walkie.state && (
            <DrawBar
              tools={COMPOSER_TOOLS()}
              tool={composer.tool}
              onTool={(tool) => {
                if (pb.playing) pb.pause();
                setComposer((c) => (c ? { ...c, tool } : c));
              }}
              onUndo={() => setComposer((c) => (c ? { ...c, shapes: c.shapes.slice(0, -1) } : c))}
              canUndo={composer.shapes.length > 0}
              label={t('Drawing tool')}
              undoLabel={t('Undo last shape')}
              under={!!ab && !verifying && !phone}
              flat={phone}
            />
          )}
          {/* Still wrong in check mode: the same tools, for the version being checked (its marks go with the reason) */}
          {wrongDraw && verifying && !fixPreview && !phone && (
            <DrawBar
              tools={COMPOSER_TOOLS().filter((x) => x.id !== 'none')}
              tool={wrongDraw.tool}
              onTool={(tool) => {
                if (pb.playing) pb.pause();
                setWrongDraw((w) => (w ? { ...w, tool } : w));
              }}
              onUndo={() => setWrongDraw((w) => (w ? { ...w, shapes: w.shapes.slice(0, -1), frame: w.shapes.length > 1 ? w.frame : null } : w))}
              canUndo={wrongDraw.shapes.length > 0}
              label={t('Drawing tool')}
              undoLabel={t('Undo last shape')}
              after={panes.length === 2}
            />
          )}
          {(recorder.active || recorder.phase === 'saving') && RecordUI && <RecordUI.RecordBar rec={recorder} />}
          {!phone && verifyPanel}
          {walk && walkNote && !verify.active && (
            <ReviewHud
              note={walkNote}
              index={walk.i}
              total={walk.ids.length}
              onPrev={() => stepReview(-1)}
              onNext={() => stepReview(1)}
              onPlay={() => playAround(walkNote)}
              onExit={() => setWalk(null)}
            />
          )}
          {ab && !verifying && !phone && compareBar}
          {Loop && !verify.active && <Loop slug={slug} toCheck={verify.queue.length} />}
          {stack && (
            <div className="stack-label badge">
              {panes[stack.show]?.label || ''} {t('· swipe')}
            </div>
          )}
        </div>

        {/* a phone: the strip above the dock, in a slot of its own (the sheet stays the notes' and the Agent view's) */}
        {phone && strip && <div className="run-slot">{strip}</div>}
        <div className="dock grain">
          {phone ? (
            <PhoneTransport pb={pb} fps={fps} N={N} />
          ) : (
            <Transport
              pb={pb}
              fps={fps}
              N={N}
              srcMap={srcMap}
              srcFile={tracks?.timeline ?? null}
              presets={presetList}
              preset={preset}
              onPreset={(id) => setPref(presetKey, id)}
              phone={phoneView}
              quality={quality}
              onTheater={toggleTheater}
              onIn={markIn}
              onOut={markOut}
              zoomSlot={setZoomSlot}
            />
          )}
          <Timeline
            zoomAt={zoomSlot}
            zoomTipWaits={verify.active || !!walk || recorder.active}
            frames={N}
            fps={fps}
            frame={frame}
            live={pb.live}
            onSeek={seek}
            inPt={pb.inPt}
            outPt={pb.outPt}
            peaks={wave?.peaks}
            rms={wave?.rms}
            comments={byStatus.all.filter((c) => c.scope !== 'video')}
            inHand={inHand}
            freezes={freezeMarks}
            words={phone ? null : words}
            segments={phone ? null : segments}
            selected={selected}
            changes={diff?.ranges}
            retimes={diff?.retimes}
            findings={findings}
            onPickFinding={(key) => {
              const x = qa.suggestions?.find((q) => q.key === key);
              if (x) {
                qa.setPick(x);
                seek(x.frame);
                setFindingAsked((n) => n + 1);
              }
            }}
            sprite={sprite}
            aspect={W / H}
            onRange={m?.ready && !frozen ? onTimelineRange : undefined}
            onRangeEdge={(edge, f) => (edge === 'in' ? pb.setIn(f) : pb.setOut(f))}
            writing={!!composer && !composer.whole}
            onMarkNote={m?.ready && !recorder.active && !frozen ? openComposer : undefined}
            onMarkClear={() => {
              clearMarks();
              rangeForNote.current = false;
            }}
            zoomMemory={zoomMemory}
            views={band && audience ? audience : null}
            patch={patch}
            onSelect={(id) => {
              // A range note's bar plays its range (from in, stopping on out); a point note is a place to go to.
              const c = placed.find((x) => x.id === id);
              if (c?.rangeHere) playRange(c, 'once');
              else if (c) selectComment(c);
            }}
          />
          {phone && (
            <PhoneTools
              pb={pb}
              fps={fps}
              presets={presetList}
              preset={preset}
              onPreset={(id) => setPref(presetKey, id)}
              phone={phoneView}
              quality={quality}
              zoomSlot={setZoomSlot}
            />
          )}
          <DockFoot
            analysis={analysis}
            wave={wave}
            freezes={freezes}
            flaggedFreezes={qa.suggestions && !qa.pending ? freezeMarks.filter((r) => !r.quiet).length : null}
            v={ver.v}
            diff={diff}
            diffPending={diffPending}
            onNextFreeze={nextFreeze}
            onNextChange={() => jumpChange(1)}
            onPlayChanges={playChanges}
            onHelp={() => setHelp(true)}
            audience={audience}
            band={prefs.views === true}
            onBand={() => setPref('views', prefs.views !== true)}
            readOnly={frozen}
            phone={phone}
          />
        </div>

        <NotesPanel
          slug={slug}
          videoName={fileName(review.video)}
          v={ver.v}
          latestV={latestV}
          frame={frame}
          live={pb.live}
          filter={filter}
          setFilter={setFilter}
          counts={counts}
          list={list}
          selected={selected}
          picked={pickedNote}
          onSelect={selectComment}
          playing={pb.playing}
          tags={tags}
          tag={tag}
          setTag={setTag}
          onLightbox={onLightbox}
          fps={fps}
          onPlayRange={playRange}
          rangeLoop={pb.rangeLoop}
          canCompose={!composer && !!m?.ready && !recorder.active}
          readOnly={frozen}
          quietNew={
            (unsentShown && unsent.count > 0) || stripPrimary || askDoor || checkPrimary || (topChecks && canCheck && verify.queue.length > 0) || verify.active
          }
          strip={phone ? null : strip}
          agentTab={showStrip || runs?.length ? { live: !!stripRun && isOpen(stripRun) && stripRun.state !== 'needs_you' && stripRun.state !== 'lost' } : null}
          agentView={agentView}
          plans={plans}
          planName={planRun?.agent.name ?? brief?.agent.name ?? review.session?.name ?? ''}
          planPending={planPending}
          firsts={groups.firsts}
          groupCounts={groups.counts}
          doneOpen={doneOpen || filter === 'all' || filter === 'closed'}
          setDoneOpen={setDoneOpen}
          // a phone's open sheet hides the row under the bar, its Check with it: the sheet's door is the raised one then
          checkPrimary={checkPrimary || (phone && topChecks && canCheck)}
          showAuthor={authors > 1}
          transcriptTab={transcriptTab}
          autoCheckFound={autoCheckFound}
          onCompose={openComposer}
          verifyCount={frozen ? 0 : verify.queue.length}
          changedHere={changedHere}
          verifying={verify.active}
          onVerify={verify.start}
          onReview={() => (walk ? setWalk(null) : stepReview(1))}
          reviewing={!!walk}
          sheet={
            phone
              ? {
                  state: sheet,
                  setState: setSheet,
                  mic: frozen ? null : <MicButton state={walkie.state} level={walkie.level} start={walkie.start} stop={walkie.stop} />,
                }
              : undefined
          }
          top={phone ? verifyPanel : undefined}
          view={view}
          setView={setView}
          transcript={{
            base: trBase,
            onSeek: seek,
            onPlay: playWords,
            onChangeWords: m?.ready && !frozen ? changeWords : undefined,
            onRerun: allowed('qa') ? rerunTranscript : undefined,
            edits: textEdits,
          }}
          autoCheck={
            <AutoCheck
              slug={slug}
              v={ver.v}
              fps={fps}
              aspect={W / H}
              items={qa.suggestions}
              pending={qa.pending}
              failed={qa.failed}
              progress={qa.progress}
              language={qa.language}
              spelling={qa.spelling}
              timecodeOf={(f) => timecode(f, fps)}
              active={qa.pick?.key}
              asked={findingAsked}
              onPlay={showFinding}
              onAccept={frozen ? undefined : qa.accept}
              onIntended={allowed('qa') ? qa.intended : undefined}
              onRerun={allowed('qa') ? qa.rerun : undefined}
            />
          }
          // a phone without speech-to-text can't record feedback: no grey dot that does nothing in the sheet's head
          record={frozen || (phone && !speech) ? null : <RecordButton rec={recorder} speech={speech} ready={!!m?.ready && !composer} compact />}
          recording={
            UnsentUI && unsentShown ? (
              <UnsentUI.Unsent
                slug={slug}
                fps={fps}
                v={ver.v}
                unsent={unsent}
                agent={review.session?.name ?? null}
                folder={wake.folder}
                onSeek={seek}
                onFocus={setDraftFocus}
                composing={!!composer}
                batch={batch}
                waiting={!!waiting}
                recordings={
                  RecordUI
                    ? unsent.recordings.map((rec) => (
                        <RecordUI.Drafts
                          key={rec.id}
                          slug={slug}
                          rec={rec}
                          fps={fps}
                          onSeek={seek}
                          onFocus={setDraftFocus}
                          register={unsent.register}
                          sending={unsent.sending}
                          going={unsent.going}
                          onSend={sendOneDraft}
                        />
                      ))
                    : null
                }
              />
            ) : null
          }
          composer={
            composer && (
              <Composer
                // other words picked: a composer for them
                key={composer.words ?? ''}
                words={composer.words ?? null}
                frame={frame}
                fps={fps}
                frames={N}
                range={range}
                onRange={(r) => setRange(r)}
                live={pb.live}
                onSeek={seek}
                shapeCount={composer.shapes.length}
                onClear={() => setComposer((c) => (c ? { ...c, shapes: [] } : c))}
                onWhole={(whole) => setComposer((c) => (c ? { ...c, whole } : c))}
                onCancel={() => {
                  setComposer(null);
                  dropNoteRange();
                }}
                onSave={saveComment}
                unsent={unsent.count}
                batch={batch}
                waiting={waiting}
                whisper={info?.whisper}
                video={{ slug, name: fileName(review.video) }}
                v={ver.v}
                focusKey={composer.focus ?? 0}
              />
            )
          }
        />

        {sharing && (
          <ShareModal
            slug={slug}
            name={fileName(review.video)}
            top={shareTop}
            onClose={() => {
              setSharing(false);
              setShareTop(undefined);
            }}
          />
        )}
        {publishing && Publishing && <Publishing data={data} focus={publishing} live={pb.live} onClose={closePublish} />}
        {lightbox && (
          // biome-ignore lint/a11y/useKeyWithClickEvents: click anywhere to close; Esc closes it too (useShortcuts)
          // biome-ignore lint/a11y/noStaticElementInteractions: see above
          <div className="backdrop" onClick={() => setLightbox(null)}>
            <img className="lightbox" src={lightbox} alt="" />
          </div>
        )}
        {help && <HelpModal onClose={() => setHelp(false)} />}
        {SampleEnd && <SampleEnd review={review} me={me?.name ?? ''} agent={sampleAgent} />}
      </main>
    </ReadOnlyScope>
  );
}
