// The playback quality as the player shows it (quality.ts, useQuality.ts): the transport's menu — Auto, the original,
// one entry per light copy the version has or can have —, a phone's row of the same choice, and the label on the
// stage that says which copy plays whenever it isn't the original: nobody should judge sharpness on a light copy by
// mistake. The label also says when the original's own frame lies over a rested copy, and how far a whole-file load is. `client`: a review link's page (its own words, "Sie"); `originals`: false on a link that plays its own
// copy and never the original, whose heaviest rung is then "Full quality".
import '../styles/quality.css';
import { type CSSProperties, useSyncExternalStore } from 'react';
import { t } from '../i18n/index.ts';
import { I } from '../ui/icons.tsx';
import { IconButton, Menu, type MenuEntry, Tip } from '../ui/primitives.tsx';
import { Select } from '../ui/select.tsx';
import { type QualityChoice, type Rung, rungLines } from './quality.ts';
import { Stack } from './Stack.tsx';
import type { Quality } from './useQuality.ts';

interface Props {
  q: Quality;
  client?: boolean;
  originals?: boolean;
}

const title = (client: boolean) => (client ? t('client::Playback quality') : t('Playback quality'));
const auto = (client: boolean) => (client ? t('client::Auto') : t('Auto'));
function rungName(r: Rung, client: boolean, originals: boolean): string {
  if (r.id === 'original') return client ? (originals ? t('client::Original') : t('client::Full quality')) : t('Original');
  return client ? t('client::Light {n}p', { n: rungLines(r) }) : t('Light {n}p', { n: rungLines(r) });
}

/** The choice as the menu and the phone's row show it: Auto, then the ladder; the rung a kept choice means here is the
 * one ticked (a version without that copy plays the nearest it has). */
function choices(q: Quality, client: boolean, originals: boolean): { value: QualityChoice; label: string }[] {
  return [{ value: 'auto', label: auto(client) }, ...q.ladder.map((r) => ({ value: r.id, label: rungName(r, client, originals) }))];
}
const chosen = (q: Quality): QualityChoice => (q.choice === 'auto' ? 'auto' : (q.wanted?.id ?? 'original'));

/** The transport's menu. Nothing where the version has no copies: there is nothing to choose. */
export function QualityMenu({ q, client = false, originals = true }: Props) {
  if (q.ladder.length < 2) return null;
  const options = choices(q, client, originals);
  const value = chosen(q);
  const word = options.find((o) => o.value === value)?.label ?? auto(client);
  const name = client ? t('client::Playback quality: {quality}', { quality: word }) : t('Playback quality: {quality}', { quality: word });
  const items: MenuEntry[] = [
    { heading: title(client) },
    ...options.map((o) => ({ label: o.label, checked: o.value === value, onClick: () => q.setChoice(o.value) })),
  ];
  return (
    <Menu
      align="end"
      trigger={
        <Tip content={name}>
          <button type="button" className={`btn sm ghost tr-safe ${value === 'auto' ? '' : 'on'}`} aria-label={name} data-testid="quality" data-quality={value}>
            <I name="display" size={15} />
            <Stack words={options.map((o) => o.label)} word={word} />
            <I name="down" size={12} className="tr-chev" />
          </button>
        </Tip>
      }
      items={items}
    />
  );
}

/** The same choice as a row behind a phone's More. */
export function QualityRow({ q, client = false, originals = true }: Props) {
  if (q.ladder.length < 2) return null;
  return (
    <div className="pt-row">
      <span>{title(client)}</span>
      <Select label={title(client)} value={chosen(q)} onChange={(v) => q.setChoice(v as QualityChoice)} options={choices(q, client, originals)} />
    </div>
  );
}

/** How far a whole-file load is, in whole percent; null before the server said how much there is. */
function useWholePercent(q: Quality): number | null {
  const store = q.whole?.progress;
  const p = useSyncExternalStore(store?.subscribe ?? noStore, () => store?.get() ?? null);
  return p?.total ? Math.min(99, Math.floor((p.loaded / p.total) * 100)) : null;
}
const noStore = () => () => {};

/**
 * On the stage, at its foot: what is on screen whenever it isn't simply the original playing — the light copy that
 * plays; the original's frame laid over it while the player rests on a frame (`still`); a copy that was asked for and
 * is being made; the lightest copy being loaded whole, with how far it is and a way to stop. Always in the same place,
 * so nothing moves when one takes the other's turn. `lift`: px the stage keeps free at its foot (check mode's card, a
 * phone's drawing tools), which the label stands above.
 */
export function QualityLabel({ q, client = false, originals = true, lift = 0, still = false }: Props & { lift?: number; still?: boolean }) {
  const percent = useWholePercent(q);
  const playing = q.playing;
  const wanted = q.wanted;
  const loading = q.whole?.state === 'loading';
  const light = playing && playing.id !== 'original' ? playing : null;
  const coming = !light && wanted && wanted.id !== 'original' && wanted !== playing ? wanted : null;
  if (!loading && !light && !coming) return null;
  const style = lift ? ({ '--q-lift': `${lift}px` } as CSSProperties) : undefined;
  if (loading) {
    const words =
      percent === null
        ? client
          ? t('client::Loading the whole video…')
          : t('Loading the whole video…')
        : client
          ? t('client::Loading the whole video · {n} %', { n: percent })
          : t('Loading the whole video · {n} %', { n: percent });
    const tip = client
      ? t('client::This connection is slower than the lightest copy plays. Loaded whole, the video plays and scrubs without waiting.')
      : t('This connection is slower than the lightest copy plays. Loaded whole, the video plays and scrubs without waiting.');
    return (
      <span className="badge q-label loading" style={style} data-testid="quality-label" data-kind="whole">
        <Tip content={tip}>
          <span role="status">{words}</span>
        </Tip>
        <IconButton
          className="q-stop"
          label={client ? t('client::Stop loading the whole video') : t('Stop loading the whole video')}
          icon="x"
          size={12}
          onClick={() => q.whole?.stop()}
          data-testid="quality-stop"
        />
      </span>
    );
  }
  const n = rungLines(light ?? (coming as Rung));
  const words =
    light && still
      ? t('Original frame')
      : light
        ? client
          ? t('client::Light copy · {n}p', { n })
          : t('Light copy · {n}p', { n })
        : client
          ? t('client::Getting {quality} ready…', { quality: rungName(coming as Rung, client, originals) })
          : t('Getting {quality} ready…', { quality: rungName(coming as Rung, client, originals) });
  const tip =
    light && still
      ? t('This frame is from the original, as a high-quality still: judge the picture here. It plays from the light copy ({n}p).', { n })
      : client
        ? t('client::Frames and timecodes are exact; the picture is compressed.')
        : t('Frames and timecodes are exact; the picture is compressed.');
  return (
    <Tip content={light ? tip : null}>
      <span
        className={`badge q-label ${light ? '' : 'coming'}`}
        style={style}
        role="status"
        data-testid="quality-label"
        data-kind={light?.id ?? 'coming'}
        data-shows={light && still ? 'original-frame' : undefined}
      >
        {words}
      </span>
    </Tip>
  );
}
