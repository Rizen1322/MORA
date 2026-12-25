import { WindowControls } from './WindowControls.tsx';
import { TrackArtists } from './TrackArtists.tsx';
import { Radio } from '@phosphor-icons/react';
import { startSimilar } from '../lib/radio.ts';
import { cloneElement, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  CaretDown,
  CaretRight,
  Heart,
  HeartBreak,
  Pause,
  Play,
  Queue,
  Repeat,
  RepeatOnce,
  Shuffle,
  SkipBack,
  SkipForward,
  SpeakerHigh,
  SpeakerLow,
  SpeakerSlash,
  CircleNotch,
  DiscordLogo,
  ArrowsOutSimple,
  SlidersHorizontal,
  MicrophoneStage,
  MoonStars,
  PictureInPicture,
  ArrowsOut,
  PushPin,
  DotsThree,
  EnvelopeSimple,
  TextAa,
  PaintBrush,
  UsersThree,
} from '@phosphor-icons/react';
import { desktop } from '../lib/desktop.ts';
import { setSleep, sleepEndOfTrack, sleepLeft, sleepMinutes, useSleep } from '../lib/sleepTimer.ts';
import { useSwipe } from '../lib/swipe.ts';
import { systemVolume, type PlayerSnapshot } from '../audio/controller.ts';
import { artColors, deriveDynamicAccent, rawArtColors } from '../lib/color.ts';
import { fmtTime, methodShort } from '../lib/format.ts';
import { trackAlbumHref } from '../lib/router.ts';
import { CoverStack, useBlend } from './CoverTransition.tsx';
import { controller, trackOf, useApp } from '../store/app.ts';
import { api, type Track } from '../lib/api.ts';
import { MusicPostcard } from './MusicPostcard.tsx';
import { Cover, SplitWords, Swap, useDialogFocus, useReducedMotion } from './common.tsx';
import { LayeredBackdrop, PlayerBackdrop } from './PlayerBackdrop.tsx';
import ShinyText from './react-bits/ShinyText.tsx';
import { PatternBackdrop } from './PatternBackdrop.tsx';
import { QueuePanel } from './QueuePanel.tsx';
import { react } from './TrackList.tsx';
import { blockFrameStyle, resolveBlockGrid } from '../lib/responsive-layout.ts';
import { usePlayerLayout } from '../lib/player-layout.ts';
import { isPatternBackdropStyle, openAppearanceEditor, usePlayerCustom } from '../lib/player-custom.ts';
import { CustomLayoutBlock } from './CustomLayoutBlock.tsx';
import { ElasticSlider } from './ElasticSlider.tsx';
import { SimpleSeekbar } from './SimpleSeekbar.tsx';
import { WaveformSeekbar } from './WaveformSeekbar.tsx';
import { NextStylePicker, TransitionMomentHud } from './TransitionHud.tsx';
import { PartyMode } from './PartyMode.tsx';
import { RoomLiveOverlay } from './RoomLiveOverlay.tsx';
import { PluginWidgets } from './PluginRuntime.tsx';
import { QUICK_ROOM_REACTIONS, REACTION_LABELS, RoomReactionIcon } from './RoomReactionIcon.tsx';
import { useOptionalListenRoom } from './ListenRoomProvider.tsx';
import { useRoomStore } from '../store/room.ts';
import { useT } from '../i18n/index.ts';

type Rgb = [number, number, number];
const SPRUCE: [Rgb, Rgb] = [[28, 74, 52], [8, 26, 18]];
const lerp = (x: Rgb, y: Rgb, k: number): Rgb => [0, 1, 2].map((i) => x[i] + (y[i] - x[i]) * k) as Rgb;
export const smooth = (k: number) => k * k * (3 - 2 * k);

/** Artwork colours pulled toward spruce green so the app keeps its forest tone (or raw for Dynamic theme). */
async function artPair(url: string | null | undefined, dynamicTheme = false): Promise<[Rgb, Rgb]> {
  if (!url) return SPRUCE;
  try {
    if (dynamicTheme) {
      const [a, b] = await rawArtColors(url);
      return [a as Rgb, b as Rgb];
    }
    const [a, b] = await artColors(url);
    return [lerp(a as Rgb, SPRUCE[0], 0.3), lerp(b as Rgb, SPRUCE[1], 0.45)];
  } catch {
    return SPRUCE;
  }
}

const DYNAMIC_ACCENT_PROPS = ['--art-accent', '--art-accent-soft', '--art-accent-wash', '--art-on-accent'] as const;

function clearDynamicAccentVars(): void {
  const style = document.documentElement.style;
  for (const prop of DYNAMIC_ACCENT_PROPS) style.removeProperty(prop);
}

// One animator for the whole page: --art glides toward its target instead of jumping.
const art = { cur: SPRUCE.map((c) => [...c]) as [Rgb, Rgb], target: SPRUCE, raf: 0, lastWrite: 0, lastA: '', lastB: '' };
function glideArt(target: [Rgb, Rgb], instant: boolean) {
  art.target = target;
  const root = document.documentElement;
  const write = () => {
    const a = art.cur[0].map(Math.round).join(' ');
    const b = art.cur[1].map(Math.round).join(' ');
    if (a !== art.lastA) { root.style.setProperty('--art', a); art.lastA = a; }
    if (b !== art.lastB) { root.style.setProperty('--art-2', b); art.lastB = b; }
  };
  if (instant) {
    art.cur = [[...target[0]], [...target[1]]] as [Rgb, Rgb];
    write();
    return;
  }
  if (art.raf) return;
  const step = (now: number) => {
    if (now - art.lastWrite < 48) {
      art.raf = requestAnimationFrame(step);
      return;
    }
    art.lastWrite = now;
    let far = false;
    for (const j of [0, 1]) {
      art.cur[j] = lerp(art.cur[j], art.target[j], 0.14);
      if (art.cur[j].some((v, i) => Math.abs(v - art.target[j][i]) > 0.5)) far = true;
    }
    write();
    art.raf = far ? requestAnimationFrame(step) : 0;
  };
  art.raf = requestAnimationFrame(step);
}

/**
 * Pushes the artwork colour into CSS variables (the artwork supplies the colour).
 * During an AutoMix blend the colour follows the blend: from A's cover to B's by `k`.
 * When `ui.theme === 'dynamic'`, also drives WCAG-accessible accent tokens without spruce pull.
 */
export function useArtColor(url: string | null | undefined, nextUrl?: string | null, k = 0): void {
  const reduced = useReducedMotion();
  const theme = useApp((s) => s.settings?.ui.theme ?? 'dark');
  const dynamicTheme = theme === 'dynamic';
  const [pairs, setPairs] = useState<[[Rgb, Rgb], [Rgb, Rgb]] | null>(null);
  useEffect(() => {
    let alive = true;
    void Promise.all([artPair(url, dynamicTheme), artPair(nextUrl ?? url, dynamicTheme)]).then((p) => alive && setPairs(p));
    return () => {
      alive = false;
    };
  }, [url, nextUrl, dynamicTheme]);
  useEffect(() => {
    if (!dynamicTheme) {
      clearDynamicAccentVars();
      return;
    }
    if (!pairs) return;
    const e = smooth(Math.max(0, Math.min(1, k)));
    const blended = lerp(pairs[0][0], pairs[1][0], e);
    const tokens = deriveDynamicAccent(blended);
    const style = document.documentElement.style;
    style.setProperty('--art-accent', tokens.accent);
    style.setProperty('--art-accent-soft', tokens.accentSoft);
    style.setProperty('--art-accent-wash', tokens.accentWash);
    style.setProperty('--art-on-accent', tokens.onAccent);
    return () => {
      if (useApp.getState().settings?.ui.theme !== 'dynamic') clearDynamicAccentVars();
    };
  }, [pairs, k, dynamicTheme]);
  useEffect(() => {
    if (!pairs) return;
    const e = smooth(Math.max(0, Math.min(1, k)));
    glideArt([lerp(pairs[0][0], pairs[1][0], e), lerp(pairs[0][1], pairs[1][1], e)], reduced);
  }, [pairs, k, reduced]);
}

export function Seekbar({ p, compact = false }: { p: Pick<PlayerSnapshot, 'duration' | 'position' | 'nextPlan' | 'transition'>; compact?: boolean }) {
  const { tr } = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const dur = p.duration || 0;
  const pos = drag ?? p.position;
  const pct = dur ? Math.min(100, (pos / dur) * 100) : 0;
  const plan = p.nextPlan;
  const zone = plan && dur && plan.duration > 0.5 && !p.transition?.active ? { l: (plan.aExit / dur) * 100, w: (Math.min(plan.duration, dur - plan.aExit) / dur) * 100 } : null;
  const at = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * dur;
  };
  return (
    <div className="seek">
      {!compact && <span className="tnum" style={{ minWidth: 38, textAlign: 'right' }}>{fmtTime(pos)}</span>}
      <div
        className="seekbar"
        ref={ref}
        role="slider"
        tabIndex={dur > 0 ? 0 : -1}
        aria-disabled={!dur}
        aria-label={tr('Позиция в треке', 'Seek track position')}
        aria-valuemin={0}
        aria-valuemax={Math.round(dur)}
        aria-valuenow={Math.round(pos)}
        aria-valuetext={`${fmtTime(pos)} ${tr('из', 'of')} ${fmtTime(dur)}`}
        onPointerDown={(e) => {
          if (!dur) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag(at(e.clientX));
        }}
        onPointerMove={(e) => drag !== null && setDrag(at(e.clientX))}
        onPointerUp={(e) => {
          if (drag === null) return;
          controller.seek(at(e.clientX));
          setDrag(null);
        }}
        onPointerCancel={() => setDrag(null)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') controller.seek(p.position + 5);
          else if (e.key === 'ArrowLeft') controller.seek(p.position - 5);
          else if (e.key === 'Home') controller.seek(0);
          else if (e.key === 'End') controller.seek(dur);
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <div className="track">
          {zone && <div className="mix-zone" style={{ left: `${zone.l}%`, width: `${Math.max(0.6, zone.w)}%` }} title={tr('Здесь начнётся переход AutoMix', 'AutoMix transition starts here')} />}
          <div className="fill" style={{ width: `${pct}%` }} />
          <div className="knob" style={{ left: `${pct}%` }} />
        </div>
      </div>
      {!compact && <span className="tnum" style={{ minWidth: 38 }}>{fmtTime(dur)}</span>}
    </div>
  );
}

function NextCountdown({ aExit, prefix, method }: { aExit: number; prefix: string; method: string }) {
  const { tr } = useT();
  const sec = useApp((s) => Math.max(0, Math.round(aExit - s.player.position)));
  return (
    <>
      <span className="pulse" aria-hidden="true" />
      <span className="ellipsis">{prefix}{method} {tr('через', 'in')} {fmtTime(sec)}</span>
    </>
  );
}

export function AutoMixStatus({ p, compact = false }: { p: Pick<PlayerSnapshot, 'index' | 'status' | 'transition' | 'nextPlan' | 'nextPending'>; compact?: boolean }) {
  const { tr } = useT();
  const enabled = useApp((s) => s.settings?.automix.enabled ?? true);
  if (!enabled) return null;
  const trState = p.transition;
  if (trState?.active) {
    return <TransitionMomentHud transition={trState} compact={compact} />;
  }
  const plan = p.nextPlan;
  if (!plan) return p.index >= 0 && p.status !== 'idle' ? <span className="automix-pill off">{p.nextPending.length ? tr('AutoMix · подготовка', 'AutoMix · preparing') : tr('AutoMix · ожидает следующий трек', 'AutoMix · waiting for next track')}</span> : null;
  return (
    <NextStylePicker
      plan={plan}
      label={<NextCountdown aExit={plan.aExit} prefix={p.nextPending.length ? tr('анализ… ', 'analyzing… ') : ''} method={methodShort(plan)} />}
    />
  );
}

function MixActions({ p, compact = false }: { p: Pick<PlayerSnapshot, 'index' | 'status' | 'transition' | 'nextPlan' | 'nextPending'>; compact?: boolean }) {
  const enabled = useApp((s) => s.settings?.automix.enabled ?? true);
  if (!enabled) return null;
  return <div className="player-mix-actions">
    <AutoMixStatus p={p} compact={compact} />
  </div>;
}

function Volume({ p }: { p: Pick<PlayerSnapshot, 'volume' | 'muted'> }) {
  const { tr } = useT();
  if (systemVolume) return null;
  const v = p.muted ? 0 : p.volume;
  const Icon = v === 0 ? SpeakerSlash : v < 0.5 ? SpeakerLow : SpeakerHigh;
  return (
    <div className="volume">
      <button className="icon-btn" onClick={() => controller.toggleMute()} aria-label={p.muted ? tr('Включить звук', 'Unmute') : tr('Выключить звук', 'Mute')}>
        <Icon size={20} />
      </button>
      <input
        className="range"
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={v}
        aria-label={tr('Громкость', 'Volume')}
        aria-valuetext={`${Math.round(v * 100)} %`}
        style={{ '--fill': `${v * 100}%` } as CSSProperties}
        onChange={(e) => controller.setVolume(Number(e.target.value))}
      />
    </div>
  );
}

function nextClick(event: { shiftKey: boolean }) {
  if (desktop?.nativeMix && event.shiftKey) void controller.nextTrack('skip', true);
  else void controller.nextTrack();
}

function Controls({ p, big = false }: { p: Pick<PlayerSnapshot, 'index' | 'status' | 'repeat' | 'shuffle' | 'context' | 'transition' | 'nextPlan'>; big?: boolean }) {
  const { tr } = useT();
  const mixOnNext = useApp((s) => (s.settings?.automix.enabled ?? true) && (s.settings?.automix.mixOnNext ?? true));
  const playing = p.status === 'playing' || p.status === 'buffering' || p.status === 'loading';
  const size = big ? 28 : 20;
  const RepeatIcon = p.repeat === 'one' ? RepeatOnce : Repeat;
  const nextTitle = p.transition?.active || p.nextPlan?.debug.requested === true
    ? tr('Завершить переход сразу', 'Finish transition now')
    : !mixOnNext ? tr('Следующий трек', 'Next track')
    : desktop?.nativeMix
      ? tr('Короткий переход. Shift + щелчок или повторное нажатие переключит трек сразу', 'Short transition. Shift-click or press again to skip immediately')
      : tr('Короткий переход к следующему треку. Нажмите ещё раз, чтобы переключить сразу', 'Short transition to next track. Press again to skip immediately');
  const wave = p.context?.type === 'wave' || p.context?.type === 'yandex-wave';
  return (
    <div className={big ? 'fp-controls' : 'pb-controls'} role="group" aria-label={tr('Управление воспроизведением', 'Playback controls')}>
      <button className="icon-btn" aria-pressed={p.shuffle} aria-label={tr('Перемешать', 'Shuffle')} onClick={() => controller.toggleShuffle()} disabled={wave} title={wave ? tr('В «Моей волне» порядок подбирается автоматически', 'Order is picked automatically in My Wave') : undefined}>
        <Shuffle size={size} />
      </button>
      <button className="icon-btn" aria-label={tr('Предыдущий', 'Previous')} disabled={p.index < 0} onClick={() => void controller.prevTrack()}>
        <SkipBack size={size} weight="fill" />
      </button>
      <button className={`play-circle ${big ? 'lg' : ''}`} aria-label={playing ? tr('Пауза', 'Pause') : tr('Слушать', 'Play')} onClick={() => controller.toggle()} disabled={p.index < 0}>
        {p.status === 'loading' ? <CircleNotch size={big ? 28 : 18} className="spin" /> : playing ? <Pause size={big ? 28 : 18} weight="fill" /> : <Play size={big ? 28 : 18} weight="fill" />}
      </button>
      <button className="icon-btn" aria-label={tr('Следующий', 'Next')} disabled={p.index < 0} title={nextTitle} onClick={nextClick}>
        <SkipForward size={size} weight="fill" />
      </button>
      <button className="icon-btn" aria-pressed={p.repeat !== 'off'} aria-label={p.repeat === 'off' ? tr('Повтор выключен', 'Repeat off') : p.repeat === 'all' ? tr('Повтор очереди', 'Repeat queue') : tr('Повтор трека', 'Repeat one')} onClick={() => controller.cycleRepeat()}>
        <RepeatIcon size={size} />
      </button>
    </div>
  );
}

/** Desktop mini-player: the same window, shrunk (one audio engine), optionally above other windows. */
export function CompactToggle({ labeled = false }: { labeled?: boolean } = {}) {
  const { tr } = useT();
  const [on, setOn] = useState(document.documentElement.classList.contains('compact'));
  const [onTop, setOnTop] = useState(true);
  useEffect(() => { void desktop!.getSettings().then((s) => { setOn(s.compact); setOnTop(s.compactOnTop); }); return desktop!.onCompact(setOn); }, []);
  return <>
    {on && <button className={`icon-btn compact-only ${onTop ? 'on' : ''}`} aria-pressed={onTop} aria-label={tr('Поверх других окон', 'Always on top')} title={tr('Поверх других окон', 'Always on top')} onClick={() => void desktop!.setCompact(true, !onTop).then((r) => setOnTop(r.onTop))}><PushPin size={18} weight={onTop ? 'fill' : 'regular'} /></button>}
    <button className={labeled ? 'pb-action' : 'icon-btn'} data-dismiss={labeled || undefined} aria-label={on ? tr('Развернуть окно', 'Expand window') : tr('Мини-плеер', 'Mini player')} title={on ? tr('Развернуть', 'Expand') : tr('Мини-плеер', 'Mini player')} onClick={() => void desktop!.setCompact(!on, onTop)}>
      {on ? <ArrowsOut size={18} /> : <PictureInPicture size={18} />}
      {labeled && (on ? tr('Развернуть окно', 'Expand window') : tr('Мини-плеер', 'Mini player'))}
    </button>
  </>;
}

function SleepMenu() {
  const { tr } = useT();
  const mode = useSleep((s) => s.mode);
  const [open, setOpen] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);
  const [, setClock] = useState(0);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!details.current?.contains(event.target as Node) && details.current) details.current.open = false;
    };
    document.addEventListener('pointerdown', dismiss);
    const tick = mode && mode.kind !== 'queue' ? setInterval(() => setClock(Date.now()), 1000) : undefined;
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      clearInterval(tick);
    };
  }, [open, mode]);
  const left = sleepLeft(mode);
  const [custom, setCustom] = useState(false);
  const close = (e: React.MouseEvent) => (e.currentTarget.closest('details') as HTMLDetailsElement | null)?.removeAttribute('open');
  return <details className="sleep-menu pb-sleep" ref={details} onToggle={(e) => setOpen(e.currentTarget.open)}
    onKeyDown={(e) => {
      if (e.key !== 'Escape' || !e.currentTarget.open) return;
      e.stopPropagation();
      e.currentTarget.open = false;
      e.currentTarget.querySelector('summary')?.focus();
    }}>
    <summary className={`pb-action ${mode ? 'on' : ''}`} aria-label={mode ? tr('Таймер сна включён', 'Sleep timer active') : tr('Таймер сна', 'Sleep timer')}><MoonStars size={19} weight={mode ? 'fill' : 'regular'} /> {tr('Таймер сна', 'Sleep timer')}</summary>
    <div role="menu">
      <p className="caption muted">{mode ? (left !== null ? `${tr('Музыка затихнет через', 'Playback fades out in')} ${fmtTime(left)}` : tr('Затихнет в конце очереди', 'Stops at end of queue')) : tr('Плавно остановить музыку', 'Fade out playback')}</p>
      {[15, 30, 60].map((m) => <button key={m} role="menuitem" onClick={(e) => { sleepMinutes(m); close(e); }}>{tr(`Через ${m} мин`, `In ${m} min`)}</button>)}
      {custom ? <form onSubmit={(e) => { e.preventDefault(); const v = Number(new FormData(e.currentTarget).get('m')); if (v > 0 && v <= 600) { sleepMinutes(v); setCustom(false); (e.currentTarget.closest('details') as HTMLDetailsElement).removeAttribute('open'); } }}>
        <input className="input" name="m" type="number" min={1} max={600} placeholder={tr('минут', 'minutes')} autoFocus aria-label={tr('Минут до остановки', 'Minutes until stop')} /></form>
        : <button role="menuitem" onClick={() => setCustom(true)}>{tr('Своё время…', 'Custom time…')}</button>}
      <button role="menuitem" onClick={(e) => { sleepEndOfTrack(); close(e); }}>{tr('В конце трека', 'End of track')}</button>
      <button role="menuitem" onClick={(e) => { setSleep({ kind: 'queue' }); close(e); }}>{tr('В конце очереди', 'End of queue')}</button>
      {mode && <button role="menuitem" onClick={(e) => { setSleep(null); close(e); }}>{tr('Отменить таймер', 'Cancel timer')}</button>}
    </div>
  </details>;
}

export function PlayerBar() {
  const { tr } = useT();
  const { dock, frames } = usePlayerCustom();
  const p = useApp(useShallow(({ player }) => ({
    queue: player.queue, index: player.index, status: player.status, repeat: player.repeat,
    shuffle: player.shuffle, context: player.context, transition: player.transition?.active ? player.transition : null,
    nextPlan: player.nextPlan, nextPending: player.nextPending,
    volume: player.volume, muted: player.muted, continuation: player.continuation,
  })));
  const queueOpen = useApp((s) => s.queueOpen);
  const setQueueOpen = useApp((s) => s.setQueueOpen);
  const panel = useApp((s) => s.panel);
  const setPanel = useApp((s) => s.setPanel);
  const setFull = useApp((s) => s.setFullPlayer);
  const room = useRoomStore((s) => s.room);
  const roomCtx = useOptionalListenRoom();
  const details = useRef<HTMLDetailsElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [postcard, setPostcard] = useState<Track | null>(null);
  const t = useApp(s => s.tracks.get(p.queue[p.index]?.trackId));
  const blend = useBlend(p);
  const upcoming = trackOf((p.transition?.active ? p.transition.plan : p.nextPlan)?.toTrackId ?? p.queue[p.index + 1]?.trackId);
  const nextTitle = upcoming?.title ?? p.continuation;
  useArtColor(blend.from?.coverUrl ?? t?.coverUrl, blend.to?.coverUrl, blend.k);

  const closeMore = () => {
    if (!details.current) return;
    details.current.open = false;
    details.current.querySelector('summary')?.focus();
  };
  useEffect(() => {
    if (!moreOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!details.current?.contains(event.target as Node) && details.current) details.current.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      closeMore();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [moreOpen]);

  const visible = dock.order.filter(id => !dock.hidden.includes(id));
  const blocks = {
    track: <div key="track" className="pb-left" data-dock-block="track" onContextMenu={event => {
        if (!t || !details.current || (event.target as Element).closest('.pb-more-panel')) return;
        event.preventDefault();
        details.current.open = true;
        details.current.querySelector('summary')?.focus({ preventScroll: true });
      }}>
        {t ? (
          <>
            <button data-player-cover onClick={() => setFull(true)} aria-label={tr('Открыть полноэкранный плеер', 'Open fullscreen player')}>
              <Swap k={t.id}><Cover className="thumb" url={t.coverUrl} seed={t.album || t.id} /></Swap>
            </button>
            <div className="pb-track-info">
              <div className="t-title ellipsis"><Swap k={t.id}>{t.title}</Swap></div>
              <div className="small muted ellipsis"><Swap k={t.id}><TrackArtists track={t} /></Swap></div>
            </div>
          </>
        ) : <span className="small dim pb-track-info">{tr('Ничего не играет', 'Nothing playing')}</span>}
        <div className="pb-tools">
          <button className={`icon-btn ${t?.reaction && t.reaction > 0 ? 'liked' : ''}`} aria-pressed={!!t?.reaction && t.reaction > 0} aria-label={tr('Нравится', 'Like')} title={tr('Нравится', 'Like')} disabled={!t} onClick={() => t && void react(t, t.reaction > 0 ? 0 : 1)}>
            <Heart size={20} weight={t?.reaction && t.reaction > 0 ? 'fill' : 'regular'} />
          </button>
          <details className="pb-more" ref={details} onToggle={(event) => setMoreOpen(event.currentTarget.open)}>
            <summary className="icon-btn" aria-label={tr('Действия плеера', 'Player actions')} title={tr('Действия плеера', 'Player actions')}><DotsThree size={22} weight="bold" /></summary>
            {moreOpen && <div className="pb-more-panel" role="group" aria-label={tr('Действия плеера', 'Player actions')} onClick={(event) => {
              if ((event.target as Element).closest('[data-dismiss]')) closeMore();
            }}>
              <button className="pb-action" data-dismiss disabled={!t} onClick={() => t && void react(t, t.reaction < 0 ? 0 : -1)}>
                <HeartBreak size={18} weight={t && t.reaction < 0 ? 'fill' : 'regular'} /> {t && t.reaction < 0 ? tr('Отменить «Не нравится»', 'Remove Dislike') : tr('Не нравится', 'Dislike')}
              </button>
              <button className="pb-action" data-dismiss aria-pressed={panel === 'lyrics'} disabled={!t} onClick={() => setPanel(panel === 'lyrics' ? null : 'lyrics')}><MicrophoneStage size={18} /> {tr('Текст песни', 'Lyrics')}</button>
              <button className="pb-action" data-dismiss disabled={!t} onClick={() => t && setPostcard(t)}>
                <EnvelopeSimple size={18} /> {tr('Музыкальная открытка', 'Music postcard')}
              </button>
              <button className="pb-action" data-dismiss aria-pressed={panel === 'sound'} onClick={() => setPanel(panel === 'sound' ? null : 'sound')}><SlidersHorizontal size={18} /> {tr('Звук', 'Sound')}</button>
              {dock.showMixControls && t && <MixActions p={p} compact />}
              {!desktop && <SleepMenu />}
              <a className="pb-action" data-dismiss href="#/room"><UsersThree size={18} /> {room ? tr(`Комната ${room.code} · ${room.members.length}`, `Room ${room.code} · ${room.members.length}`) : tr('Совместное прослушивание', 'Listen Together')}</a>
              {room && roomCtx && (
                <div className="pb-room-reactions" role="group" aria-label={tr('Быстрые реакции комнаты', 'Quick room reactions')}>
                  {QUICK_ROOM_REACTIONS.map((emoji) => {
                    const [ru, en] = REACTION_LABELS[emoji] ?? [emoji, emoji];
                    return <button key={emoji} type="button" className="icon-btn" aria-label={tr(ru, en)} title={tr(ru, en)} onClick={() => void roomCtx.sendReaction(emoji)}><RoomReactionIcon emoji={emoji} size={19} /></button>;
                  })}
                </div>
              )}
              {desktop && <CompactToggle labeled />}
              <PluginWidgets slot="player-bar" />
            </div>}
          </details>
        </div>
      </div>,
    playback: <div key="playback" className="pb-center" data-dock-block="playback">
        <Controls p={p} />
        <SeekSlot trackId={t?.id} />
      </div>,
    tools: <div key="tools" className="pb-right" data-dock-block="tools">
        {dock.showNextPreview && nextTitle && (
          <button className="pb-next-preview" aria-pressed={queueOpen}
            aria-label={`${tr('Дальше', 'Up next')}: ${nextTitle}. ${tr('Открыть очередь', 'Open queue')}`}
            title={nextTitle} onClick={() => setQueueOpen(!queueOpen)}>
            {upcoming && <Cover url={upcoming.coverUrl} seed={upcoming.album || upcoming.id} size={25} />}
            <span>{tr('Дальше', 'Up next')}</span><strong>{nextTitle}</strong><Queue size={15} aria-hidden="true" />
          </button>
        )}
        <div className="pb-right-controls">
          <DiscordVoicePill />
          <button className="icon-btn" onClick={() => setQueueOpen(!queueOpen)} aria-pressed={queueOpen} title={tr('Очередь', 'Queue')} aria-label={tr('Очередь', 'Queue')}><Queue size={20} /></button>
          {dock.showVolume && <Volume p={p} />}
          <button className="icon-btn pb-fullscreen" aria-label={tr('Полноэкранный плеер', 'Fullscreen player')} title={tr('Полноэкранный плеер', 'Fullscreen player')} onClick={() => setFull(true)} disabled={!t}><ArrowsOutSimple size={19} /></button>
        </div>
      </div>,
  };
  return (
    <footer className={`player-bar studio-dock ${p.transition?.active ? 'is-mixing' : ''}`} aria-label={tr('Плеер', 'Player')}
      data-layout-area="dock" data-adjusted-dock={!!frames?.dock || undefined}
      style={!frames?.dock && visible.join(',') === 'track,playback,tools' ? undefined : { '--dock-custom-columns': visible.map(id =>
        `minmax(${id === 'playback' ? '195px' : '0'}, ${(frames?.dock?.[id]?.span ?? (id === 'playback' ? 14 : 12)) / 12}fr)`).join(' ') } as CSSProperties}>
      {visible.map(id => blocks[id])}
      {postcard && <MusicPostcard track={postcard} onClose={() => setPostcard(null)} />}
      {!visible.length && <button className="btn btn-ghost" onClick={openAppearanceEditor}>{tr('Настроить нижний плеер', 'Customize player bar')}</button>}
    </footer>
  );
}


function SeekSlot({ trackId, compact = false, mini = false }: { trackId?: string; compact?: boolean; mini?: boolean }) {
  const p = useApp(useShallow(({ player }) => ({
    duration: player.duration, position: player.position, nextPlan: player.nextPlan,
    transition: player.transition?.active ? player.transition : null,
  })));
  const style = usePlayerCustom().scrubberStyle;
  if (style === 'bar') return <SimpleSeekbar p={p} compact={compact} mini={mini} />;
  if (style === 'minimal') return <SimpleSeekbar p={p} compact={compact} mini={mini} minimal />;
  return <WaveformSeekbar p={p} trackId={trackId} compact={compact} mini={mini} />;
}

function MiniElasticControls({ trackId }: { trackId: string }) {
  const { tr } = useT();
  const p = useApp(useShallow(({ player }) => ({
    duration: player.duration, position: player.position, volume: player.volume, muted: player.muted,
    marker: !player.transition?.active ? player.nextPlan?.aExit : undefined,
  })));
  const volume = p.muted ? 0 : Math.round(p.volume * 100);
  return <div className="mini-elastic-controls">
    <div className="mini-elastic-seek">
      <span className="mini-elastic-time" aria-hidden="true">{fmtTime(p.position)}</span>
      <ElasticSlider key={trackId} value={p.position} maxValue={p.duration} step={1} ariaLabel={tr('Позиция в треке', 'Seek track position')}
        formatValue={fmtTime} onChangeEnd={value => controller.seek(value)}
        marker={p.marker !== undefined ? { value: p.marker, title: `${tr('Переход AutoMix', 'AutoMix transition')} · ${fmtTime(p.marker)}` } : undefined} />
      <span className="mini-elastic-time" aria-hidden="true">{fmtTime(p.duration)}</span>
    </div>
    {!systemVolume && <div className="mini-elastic-volume">
      <button type="button" className="icon-btn" aria-pressed={p.muted} aria-label={p.muted ? tr('Включить звук', 'Unmute') : tr('Выключить звук', 'Mute')}
        onClick={() => controller.toggleMute()}>{volume ? <SpeakerLow size={17} /> : <SpeakerSlash size={17} />}</button>
      <ElasticSlider value={volume} maxValue={100} step={1} ariaLabel={tr('Громкость', 'Volume')} formatValue={value => `${value}%`}
        onChange={value => { if (Math.round(controller.state.volume * 100) !== value || controller.state.muted) controller.setVolume(value / 100); }} />
      <span className="mini-elastic-time mini-volume-value" aria-hidden="true">{volume}%</span>
    </div>}
  </div>;
}

export function MiniPlayer() {
  const { tr } = useT();
  const p = useApp(useShallow((s) => ({
    trackId: s.player.queue[s.player.index]?.trackId,
    status: s.player.status,
    plan: s.player.transition?.active ? s.player.transition.plan : undefined,
  })));
  const [compact, setCompact] = useState(() => typeof document !== 'undefined' && document.documentElement.classList.contains('compact'));
  useEffect(() => desktop?.onCompact(setCompact), []);
  const setFull = useApp((s) => s.setFullPlayer);
  const automixEnabled = useApp((s) => s.settings?.automix.enabled ?? true);
  const t = useApp((s) => p.trackId ? s.tracks.get(p.trackId) : undefined);
  // In the desktop mini-player the cover brings the full window back.
  const open = () => (document.documentElement.classList.contains('compact') ? void desktop?.setCompact(false) : setFull(true));
  const swipe = useSwipe(() => ({ left: () => void controller.nextTrack(), right: () => void controller.prevTrack(), up: open }));
  if (!t) return null;
  const playing = p.status === 'playing' || p.status === 'buffering';
  return (
    <div className={`mini-player${compact ? ' mini-player-elastic' : ''}`} {...swipe}>
      <button data-player-cover onClick={open} aria-label={tr('Открыть плеер', 'Open player')}>
        <Swap k={t.id}><Cover url={t.coverUrl} seed={t.album || t.id} size={44} /></Swap>
      </button>
      <button className="mini-track-copy" onClick={open}>
        <div className="t-title ellipsis" style={{ fontSize: 14 }}>
          <Swap k={t.id}>{t.title}</Swap>
        </div>
        <div className="caption muted ellipsis"><Swap k={p.plan && automixEnabled ? 'mix' : t.id}>{p.plan && automixEnabled ? `AutoMix · ${methodShort(p.plan)}` : t.artist}</Swap></div>
      </button>
      <div className="mini-transport">
        <button className={`icon-btn ${t.reaction > 0 ? 'liked' : ''}`} aria-label={tr('Нравится', 'Like')} aria-pressed={t.reaction > 0} onClick={() => void react(t, t.reaction > 0 ? 0 : 1)}>
          <Heart size={20} weight={t.reaction > 0 ? 'fill' : 'regular'} />
        </button>
        <button className="icon-btn compact-only" aria-label={tr('Предыдущий', 'Previous')} onClick={() => void controller.prevTrack()}><SkipBack size={20} weight="fill" /></button>
        <button className="icon-btn mini-play-btn" aria-label={playing ? tr('Пауза', 'Pause') : tr('Слушать', 'Play')} onClick={() => controller.toggle()} style={{ color: 'var(--text)' }}>
          {p.status === 'loading' ? <CircleNotch size={24} className="spin" /> : playing ? <Pause size={24} weight="fill" /> : <Play size={24} weight="fill" />}
        </button>
        <button className="icon-btn compact-only" aria-label={tr('Следующий', 'Next')} onClick={nextClick}
          title={desktop?.nativeMix ? tr('Следующий трек. Shift + щелчок для мгновенного переключения', 'Next track. Shift-click to skip immediately') : undefined}>
          <SkipForward size={20} weight="fill" />
        </button>
      </div>
      {compact ? <MiniElasticControls trackId={t.id} /> : <div className="mini-wave-strip" onTouchStart={event => event.stopPropagation()} onTouchEnd={event => event.stopPropagation()}>
        <SeekSlot trackId={t.id} compact mini />
      </div>}
    </div>
  );
}

export function FullPlayer() {
  const { tr } = useT();
  const p = useApp(useShallow(({ player }) => ({
    queue: player.queue,
    index: player.index,
    status: player.status,
    repeat: player.repeat,
    shuffle: player.shuffle,
    context: player.context,
    transition: player.transition?.active ? player.transition : null,
    nextPlan: player.nextPlan,
    nextPending: player.nextPending,
    volume: player.volume,
    muted: player.muted,
    continuation: player.continuation,
  })));
  const setFull = useApp((s) => s.setFullPlayer);
  const automixEnabled = useApp((s) => s.settings?.automix.enabled ?? true);
  const custom = usePlayerCustom();
  const t = trackOf(p.queue[p.index]?.trackId);
  const plan = p.transition?.active ? p.transition.plan : p.nextPlan;
  const next = trackOf(plan?.toTrackId ?? p.queue[p.index + 1]?.trackId);
  const blend = useBlend(p);
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // Swipe down closes only from the top, so it never fights scrolling back up.
  const atTop = () => (bodyRef.current?.scrollTop ?? 0) <= 0 && (dialogRef.current?.scrollTop ?? 0) <= 0;
  // Phone layout: slide down (.is-closing in apps/mobile), then unmount.
  const close = () => {
    const el = dialogRef.current;
    if (reduced || !el || !document.documentElement.classList.contains('mora-mobile')) { setFull(false); return; }
    el.classList.add('is-closing');
    setTimeout(() => setFull(false), 240);
  };
  const swipeTop = useSwipe(() => (atTop() ? { down: close } : {}));
  const swipeCover = useSwipe(() => ({ left: () => void controller.nextTrack(), right: () => void controller.prevTrack(), ...(atTop() ? { down: close } : {}) }));
  const reduced = useReducedMotion();
  const [showQueue, setShowQueue] = useState(false);
  const [partyMode, setPartyMode] = useState(false);
  const activeMixId = automixEnabled ? p.transition?.planId ?? null : null;
  const previousMixId = useRef(activeMixId);
  const [shinyMixId, setShinyMixId] = useState<string | null>(null);
  useEffect(() => {
    if (reduced || partyMode || !activeMixId) setShinyMixId(null);
    else if (activeMixId !== previousMixId.current) setShinyMixId(activeMixId);
    previousMixId.current = activeMixId;
  }, [activeMixId, partyMode, reduced]);
  useDialogFocus(dialogRef, () => {
    if (showQueue) {
      setShowQueue(false);
      dialogRef.current?.querySelector<HTMLElement>('.fp-top [aria-pressed][aria-label="Очередь"]')?.focus({ preventScroll: true });
    } else close();
  });
  usePlayerLayout(dialogRef, reduced);
  // Caption buttons are native and paint above the page: make their strip
  // transparent here, otherwise its fixed dark color shows as a box over the
  // full player backdrop. Restored when the player closes.
  useEffect(() => {
    if (!desktop) return;
    const d = desktop;
    void d.setTitlebarOverlay(true).catch(() => {});
    return () => { void d.setTitlebarOverlay(false).catch(() => {}); };
  }, []);
  if (!t) return null;
  // Cover leans toward the pointer; written straight to style, no React re-render per move.
  const tilt = (e: React.PointerEvent<HTMLDivElement>) => {
    if (reduced || e.pointerType !== 'mouse') return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.max(-.5, Math.min(.5, (e.clientX - r.left) / r.width - .5));
    const y = Math.max(-.5, Math.min(.5, (e.clientY - r.top) / r.height - .5));
    e.currentTarget.setAttribute('data-reflecting', '');
    e.currentTarget.style.setProperty('--ry', `${x * 19}deg`);
    e.currentTarget.style.setProperty('--rx', `${y * -19}deg`);
    e.currentTarget.style.setProperty('--px', String(x));
    e.currentTarget.style.setProperty('--py', String(y));
  };
  const untilt = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.removeAttribute('data-reflecting');
    e.currentTarget.style.removeProperty('--ry');
    e.currentTarget.style.removeProperty('--rx');
    e.currentTarget.style.removeProperty('--px');
    e.currentTarget.style.removeProperty('--py');
  };

  const renderBlock = (id: (typeof custom.layout.controlsOrder)[number]) => {
    if (custom.layout.hiddenBlocks.includes(id)) return null;
    switch (id) {
      case 'meta':
        return (
          <div key="meta" className="fp-block fp-track-heading" data-player-block="meta">
            <p className="fp-eyebrow"><span className="session-dot" data-playing={p.status === 'playing' || p.status === 'buffering'} aria-hidden="true" />{p.status === 'playing' || p.status === 'buffering' ? tr('Сейчас играет', 'Now playing') : tr('На паузе', 'Paused')}</p>
            <h1 className="fp-title" data-length={t.title.length > 60 ? 'long' : t.title.length > 45 ? 'medium' : undefined}>
              <Swap k={t.id}>
                {t.album ? <a className="fp-link" href={trackAlbumHref(t)} onClick={() => setFull(false)}><SplitWords text={t.title} /></a> : <SplitWords text={t.title} />}
              </Swap>
            </h1>
            <div className="fp-artist" style={{ marginTop: 10 }}>
              <Swap k={t.id} className="swap-late">
                <span>
                  <TrackArtists track={t} className="fp-link" onNavigate={() => setFull(false)} />
                  {t.album && t.album !== t.title ? <> <span className="dim">·</span> <a className="fp-link dim" href={trackAlbumHref(t)} onClick={() => setFull(false)}>{t.album}</a></> : null}
                </span>
              </Swap>
            </div>
          </div>
        );
      case 'automix':
        return automixEnabled && custom.layout.showAutomixPill ? (
          <div key="automix" className="fp-block" data-player-block="automix">
            <MixActions p={p} />
          </div>
        ) : null;
      case 'scrubber':
        return (
          <div key="scrubber" className="fp-block" data-player-block="scrubber">
            <SeekSlot trackId={t.id} />
          </div>
        );
      case 'transport':
        return (
          <div key="transport" className="fp-block" data-player-block="transport">
            <Controls p={p} big />
          </div>
        );
      case 'extras':
        return (
          <div key="extras" className="fp-block fp-listening-tools" data-player-block="extras">
            <div className="fp-reactions" role="group" aria-label={tr('Действия с треком', 'Track actions')}>
              <button className={`icon-btn ${t.reaction > 0 ? 'liked' : ''}`} aria-pressed={t.reaction > 0} aria-label={tr('Нравится', 'Like')} onClick={() => void react(t, t.reaction > 0 ? 0 : 1)}>
                <Heart size={23} weight={t.reaction > 0 ? 'fill' : 'regular'} />
              </button>
              <button className="icon-btn fp-party-toggle" aria-label={tr('Режим вечеринки', 'Party mode')} title={tr('Режим вечеринки и караоке', 'Party mode & karaoke')} onClick={() => setPartyMode(true)}>
                <TextAa size={23} />
              </button>
              {!desktop && <button className="icon-btn" aria-pressed={t.reaction < 0} aria-label={tr('Не нравится', 'Dislike')} onClick={() => void react(t, t.reaction < 0 ? 0 : -1)}>
                <HeartBreak size={23} weight={t.reaction < 0 ? 'fill' : 'regular'} />
              </button>}
              {!desktop && <button className="icon-btn" aria-label={tr('Похожее на этот трек', 'Similar to this track')} title={tr('Дальше — похожее на этот трек', 'Queue similar tracks next')} disabled={t.reaction < 0} onClick={() => void startSimilar(t)}><Radio size={23} /></button>}
              {desktop && <details className="fp-more" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); e.currentTarget.open = false; e.currentTarget.querySelector('summary')?.focus(); } }}>
                <summary className="icon-btn" aria-label={tr('Ещё действия с треком', 'More track actions')} title={tr('Ещё действия', 'More actions')}><DotsThree size={23} /></summary>
                <div role="menu" onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; }}>
                  <button role="menuitem" onClick={() => void react(t, t.reaction < 0 ? 0 : -1)}><HeartBreak size={18} /> {t.reaction < 0 ? tr('Отменить «Не нравится»', 'Remove Dislike') : tr('Не нравится', 'Dislike')}</button>
                  <button role="menuitem" disabled={t.reaction < 0} onClick={() => void startSimilar(t)}><Radio size={18} /> {tr('Похожее на этот трек', 'Similar to this track')}</button>
                </div>
              </details>}
            </div>
            {custom.layout.showVolume && <Volume p={p} />}
          </div>
        );
      case 'next':
        return next ? <section key={id} className={`fp-up-next ${activeMixId ? 'is-mixing' : ''}`} data-player-block={id} aria-label={activeMixId ? tr('Идёт переход', 'Mixing now') : tr('Следующий трек', 'Next track')}>
          <button className="fp-next-track" onClick={() => setShowQueue(true)} aria-label={`${tr('Открыть очередь. Далее', 'Open queue. Up next')}: ${next.title}`}>
            <Swap k={next.id} className="fp-next-cover"><Cover url={next.coverUrl} seed={next.album || next.id} size={48} /></Swap>
            <span>
              <span className="fp-next-label">
                {activeMixId && activeMixId === shinyMixId && !reduced && !partyMode
                  ? <ShinyText key={activeMixId} text={tr('Уже входит в микс', 'Blending into mix')}
                      color="#e9ceaa" shineColor="#fff5df" trigger="view" speed={0.85} respectSystemMotion={false} />
                  : activeMixId ? tr('Уже входит в микс', 'Blending into mix') : tr('Далее', 'Up next')}
              </span>
              <Swap k={next.id} className="fp-next-copy"><span><strong className="ellipsis">{next.title}</strong><span className="caption muted ellipsis">{next.artist}</span></span></Swap>
            </span>
            <CaretRight size={18} aria-hidden="true" />
          </button>
        </section> : p.continuation ? <section key={id} className="fp-up-next" data-player-block={id} aria-label={tr('Следующий трек', 'Next track')}>
          <button className="fp-next-track" onClick={() => setShowQueue(true)} aria-label={`${tr('Открыть очередь. Далее', 'Open queue. Up next')}: ${p.continuation}`}>
            <span><span className="fp-next-label">{tr('Далее', 'Up next')}</span><Swap k="continuation" className="fp-next-copy"><span><strong className="ellipsis">{p.continuation}</strong><span className="caption muted ellipsis">{tr('Подбираю похожую музыку…', 'Picking similar music…')}</span></span></Swap></span>
            <CaretRight size={18} aria-hidden="true" />
          </button>
        </section> : null;
      default: {
        const block = custom.blocks.find((entry) => entry.id === id);
        return block ? <CustomLayoutBlock key={id} block={block} onNavigate={close} style={blockFrameStyle(custom.frames?.player?.[id])} /> : null;
      }
    }
  };

  const controls = custom.layout.controlsOrder.flatMap(id => {
    const element = renderBlock(id);
    return element ? [{ id, element }] : [];
  });
  const positions = custom.frames?.player ? resolveBlockGrid('player', controls.map(({ id }) => id), custom.frames.player) : undefined;
  const backdropMode = !custom.layout.showBackdrop ? 'none' : (custom.layout.backdropStyle ?? 'shader');
  const backdropCover = blend.from ? blend.from.coverUrl : t.coverUrl;
  return (<>
    <div className="full-player" data-backdrop-mode={backdropMode} data-cover-pos={custom.layout.coverPosition} data-cover-hidden={custom.layout.showCover === false || undefined} data-control-panel={custom.layout.showControlPanel ? 'glass' : 'plain'} role="dialog" aria-modal={partyMode ? undefined : true} inert={partyMode || undefined} aria-label={tr('Сейчас играет', 'Now playing')} ref={dialogRef} tabIndex={-1}
      onPointerDown={(event) => {
        if ((event.target as Element).closest('button, a, input, select, textarea, summary, [role="menu"], .queue-panel')) return;
        dialogRef.current?.focus({ preventScroll: true });
      }}
      onAuxClick={(event) => {
        if (event.button !== 3 && event.button !== 4) return;
        event.preventDefault();
        if (event.button === 3) history.back();
        else history.forward();
      }}>
      {backdropMode === 'shader' && <PlayerBackdrop cover={backdropCover} next={blend.to?.coverUrl} k={blend.k} reaction={custom.layout.backdropReaction} suspended={partyMode} />}
      {(backdropMode === 'cover' || backdropMode === 'amoled' || backdropMode === 'spectrum' || backdropMode === 'aurora') && <LayeredBackdrop mode={backdropMode} cover={backdropCover} next={blend.to?.coverUrl}
        k={blend.k} reaction={custom.layout.backdropReaction ?? 65} suspended={partyMode} />}
      {isPatternBackdropStyle(backdropMode) && <PatternBackdrop style={backdropMode} suspended={partyMode} />}
      <div className="fp-top" {...swipeTop}>
        {!partyMode && <WindowControls />}
        <button className="icon-btn" aria-label={tr('Свернуть', 'Collapse')} onClick={close}>
          <CaretDown size={24} />
        </button>
        <div className="small fp-source">
          <div className="dim caption">{p.context ? tr('Играет из', 'Playing from') : tr('Сейчас играет', 'Now playing')}</div>
          <div style={{ fontWeight: 700 }}>{p.context?.label ?? tr('Очередь', 'Queue')}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, gridColumn: 3, justifySelf: 'end' }}>
          <button className="icon-btn" aria-label={tr('Оформление приложения', 'App appearance')} title={tr('Оформление приложения', 'App appearance')} onClick={openAppearanceEditor}>
            <PaintBrush size={20} />
          </button>
          <button className="icon-btn" aria-label={tr('Очередь', 'Queue')} aria-pressed={showQueue} onClick={() => setShowQueue(!showQueue)}>
            <Queue size={22} />
          </button>
        </div>
      </div>
      {showQueue && <QueuePanel className="fp-queue" onClose={() => setShowQueue(false)} />}
      <div className="fp-body" ref={bodyRef}>
        {custom.layout.showCover !== false && <div className="fp-art-stage">
          <div className={`fp-art ${p.transition?.active ? 'is-mixing' : ''} ${p.status === 'playing' ? 'is-playing' : ''}`} onPointerMove={tilt} onPointerLeave={untilt} onPointerCancel={untilt} {...swipeCover}>
            {custom.layout.showVinyl && <div className="fp-vinyl" aria-hidden="true" />}
            <div className="fp-cover-transition" data-player-cover>
              <CoverStack current={t} from={blend.from} to={blend.to} k={blend.k} />
              <span className="fp-art-reflection" aria-hidden="true" />
            </div>
          </div>
        </div>}
        <div className="fp-info layout-responsive-grid" data-layout-area="player" data-custom-grid={!!custom.frames?.player || undefined}>
          {controls.map(({ id, element }) => {
            const position = positions?.[id];
            return cloneElement(element, {
              'data-layout-item': '', 'data-layout-row': position?.row, 'data-layout-column': position?.column, 'data-layout-span': position?.span,
              style: blockFrameStyle(position),
            } as { style?: CSSProperties });
          })}
          <PluginWidgets slot="player" onNavigate={close} />
          {p.transition?.fallback && (desktop ? <div className="caption player-next-help">{tr('Звук продолжается с простым переходом.', 'Playback continues with a plain crossfade.')} <button className="link" onClick={() => setShowQueue(true)}>{tr('Проверить следующий трек', 'Check next track')}</button><details><summary>{tr('Подробнее', 'Details')}</summary>{p.transition.fallback}</details></div> : <div className="small" style={{ color: 'var(--danger)' }}>{p.transition.fallback}</div>)}
        </div>
      </div>
      {custom.layout.showRoomOverlay !== false && <RoomLiveOverlay variant="full" />}
    </div>
    {partyMode && <PartyMode onClose={() => setPartyMode(false)} onNavigate={() => setFull(false)} />}
  </>);
}

function DiscordVoicePill() {
  const { tr } = useT();
  const bot = useApp((s) => s.discordBot);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  if (!bot?.connected) return null;

  return (
    <div ref={wrapRef} style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        aria-expanded={open}
        title={tr(`Discord: ${bot.channelName ?? 'Голос'}`, `Discord: ${bot.channelName ?? 'Voice'}`)}
        onClick={() => setOpen((v) => !v)}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 9px', borderRadius: 999 }}
      >
        <DiscordLogo size={15} weight="fill" />
        <span className="small ellipsis" style={{ maxWidth: 96 }}>{bot.channelName ?? 'Discord'}</span>
      </button>
      {open && (
        <div
          className="pb-more-panel"
          role="dialog"
          aria-label="Discord Voice"
          style={{ right: 0, bottom: 'calc(100% + 10px)', minWidth: 250, padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <strong className="small ellipsis">{bot.guildName ?? 'Discord'} · {bot.channelName}</strong>
            <span className="caption muted">{bot.listeners} 🎧</span>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
            <span className="muted">{tr('Громкость', 'Volume')}</span>
            <input
              className="range"
              type="range"
              min={0}
              max={150}
              step={5}
              value={bot.volume}
              style={{ flex: 1, '--fill': `${(bot.volume / 150) * 100}%` } as CSSProperties}
              onChange={(e) => {
                const vol = Number(e.target.value);
                useApp.setState({ discordBot: { ...bot, volume: vol } });
                void api.discordBotVolume(vol).catch(() => {});
              }}
            />
            <span className="tnum" style={{ minWidth: 34 }}>{bot.volume}%</span>
          </label>
          <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, cursor: 'pointer' }}>
            <span>{tr('Только в Discord (без эха)', 'Mute local MORA')}</span>
            <input
              type="checkbox"
              checked={bot.muteLocalInDiscord}
              onChange={(e) => void api.discordBotSaveConfig({ muteLocalInDiscord: e.target.checked }).then((r) => {
                useApp.setState({ discordBot: r.status });
              }).catch(() => {})}
            />
          </label>
          <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, cursor: 'pointer' }}>
            <span>{tr('Синхронизация с MORA', 'Sync with MORA')}</span>
            <input
              type="checkbox"
              checked={bot.syncWithMora}
              onChange={(e) => void api.discordBotSaveConfig({ syncWithMora: e.target.checked }).then((r) => {
                useApp.setState({ discordBot: r.status });
              }).catch(() => {})}
            />
          </label>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setOpen(false);
              void api.discordBotLeave().then((r) => useApp.setState({ discordBot: r.status })).catch(() => {});
            }}
          >
            {tr('Отключить бота', 'Disconnect bot')}
          </button>
        </div>
      )}
    </div>
  );
}
