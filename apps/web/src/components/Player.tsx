import { WindowControls } from './WindowControls.tsx';
import { TrackArtists } from './TrackArtists.tsx';
import { Radio } from '@phosphor-icons/react';
import { startSimilar } from '../lib/radio.ts';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  CaretDown,
  CaretRight,
  ChartLine,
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
  ArrowsOutSimple,
  SlidersHorizontal,
  MicrophoneStage,
  MoonStars,
  PictureInPicture,
  ArrowsOut,
  PushPin,
  DotsThree,
  Television,
  PaintBrush,
} from '@phosphor-icons/react';
import { desktop } from '../lib/desktop.ts';
import { setSleep, sleepEndOfTrack, sleepLeft, sleepMinutes, useSleep } from '../lib/sleepTimer.ts';
import { useSwipe } from '../lib/swipe.ts';
import { systemVolume, type PlayerSnapshot } from '../audio/controller.ts';
import { artColors, deriveDynamicAccent, rawArtColors } from '../lib/color.ts';
import { fmtTime, methodShort } from '../lib/format.ts';
import { trackAlbumHref, go } from '../lib/router.ts';
import type { Track } from '../lib/api.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { Cover, SplitWords, Swap, useDialogFocus, useReducedMotion } from './common.tsx';
import { PlayerBackdrop } from './PlayerBackdrop.tsx';
import { QueuePanel } from './QueuePanel.tsx';
import { react } from './TrackList.tsx';
import { LyricsPanel } from './LyricsPanel.tsx';
import { usePlayerLayout } from '../lib/player-layout.ts';
import { usePlayerCustom } from '../lib/player-custom.ts';
import { openAppearanceEditor } from './PlayerCustomizerModal.tsx';
import { CustomLayoutBlock } from './CustomLayoutBlock.tsx';
import { SimpleSeekbar } from './SimpleSeekbar.tsx';
import { WaveformSeekbar } from './WaveformSeekbar.tsx';
import { NextStylePicker, TransitionMomentHud } from './TransitionHud.tsx';
import { PartyMode } from './PartyMode.tsx';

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
  const theme = useApp((s) => s.settings?.ui.theme ?? 'emerald');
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

/** Covers and colour of the current moment: during a blend, from A to B by its progress. */
export function useBlend(p: Pick<PlayerSnapshot, 'queue' | 'index' | 'transition'>) {
  const tr = p.transition?.active ? p.transition : null;
  const from = tr ? trackOf(tr.plan.fromTrackId) : trackOf(p.queue[p.index]?.trackId);
  const to = tr ? trackOf(tr.plan.toTrackId) : undefined;
  return { from, to: to && to.id !== from?.id ? to : undefined, k: tr ? tr.progress : 0 };
}

export function Seekbar({ p, compact = false }: { p: Pick<PlayerSnapshot, 'duration' | 'position' | 'nextPlan' | 'transition'>; compact?: boolean }) {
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
        aria-label="Позиция в треке"
        aria-valuemin={0}
        aria-valuemax={Math.round(dur)}
        aria-valuenow={Math.round(pos)}
        aria-valuetext={`${fmtTime(pos)} из ${fmtTime(dur)}`}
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
          {zone && <div className="mix-zone" style={{ left: `${zone.l}%`, width: `${Math.max(0.6, zone.w)}%` }} title="Здесь начнётся переход AutoMix" />}
          <div className="fill" style={{ width: `${pct}%` }} />
          <div className="knob" style={{ left: `${pct}%` }} />
        </div>
      </div>
      {!compact && <span className="tnum" style={{ minWidth: 38 }}>{fmtTime(dur)}</span>}
    </div>
  );
}

function NextCountdown({ aExit, prefix, method }: { aExit: number; prefix: string; method: string }) {
  const sec = useApp((s) => Math.max(0, Math.round(aExit - s.player.position)));
  return (
    <>
      <span className="pulse" aria-hidden="true" />
      <span className="ellipsis">{prefix}{method} через {fmtTime(sec)}</span>
    </>
  );
}

export function AutoMixStatus({ p, compact = false }: { p: Pick<PlayerSnapshot, 'index' | 'status' | 'transition' | 'nextPlan' | 'nextPending'>; compact?: boolean }) {
  const enabled = useApp((s) => s.settings?.automix.enabled ?? true);
  if (!enabled) return <span className="automix-pill off">AutoMix выключен</span>;
  const tr = p.transition;
  if (tr?.active) {
    return <TransitionMomentHud transition={tr} compact={compact} />;
  }
  const plan = p.nextPlan;
  if (!plan) return p.index >= 0 && p.status !== 'idle' ? <span className="automix-pill off">{p.nextPending.length ? 'AutoMix · подготовка' : 'AutoMix · ожидает следующий трек'}</span> : null;
  return (
    <NextStylePicker
      plan={plan}
      label={<NextCountdown aExit={plan.aExit} prefix={p.nextPending.length ? 'анализ… ' : ''} method={methodShort(plan)} />}
    />
  );
}

function MixActions({ p, compact = false }: { p: Pick<PlayerSnapshot, 'index' | 'status' | 'transition' | 'nextPlan' | 'nextPending'>; compact?: boolean }) {
  return <div className="player-mix-actions">
    <AutoMixStatus p={p} compact={compact} />
  </div>;
}

function Volume({ p }: { p: Pick<PlayerSnapshot, 'volume' | 'muted'> }) {
  if (systemVolume) return null;
  const v = p.muted ? 0 : p.volume;
  const Icon = v === 0 ? SpeakerSlash : v < 0.5 ? SpeakerLow : SpeakerHigh;
  return (
    <div className="volume">
      <button className="icon-btn" onClick={() => controller.toggleMute()} aria-label={p.muted ? 'Включить звук' : 'Выключить звук'}>
        <Icon size={20} />
      </button>
      <input
        className="range"
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={v}
        aria-label="Громкость"
        aria-valuetext={`${Math.round(v * 100)} %`}
        style={{ '--fill': `${v * 100}%` } as CSSProperties}
        onChange={(e) => controller.setVolume(Number(e.target.value))}
      />
    </div>
  );
}

function Controls({ p, big = false }: { p: Pick<PlayerSnapshot, 'index' | 'status' | 'repeat' | 'shuffle' | 'context' | 'transition' | 'nextPlan'>; big?: boolean }) {
  const mixOnNext = useApp((s) => (s.settings?.automix.enabled ?? true) && (s.settings?.automix.mixOnNext ?? true));
  const playing = p.status === 'playing' || p.status === 'buffering';
  const size = big ? 28 : 20;
  const RepeatIcon = p.repeat === 'one' ? RepeatOnce : Repeat;
  const wave = p.context?.type === 'wave' || p.context?.type === 'yandex-wave';
  return (
    <div className={big ? 'fp-controls' : 'pb-controls'} role="group" aria-label="Управление воспроизведением">
      <button className="icon-btn" aria-pressed={p.shuffle} aria-label="Перемешать" onClick={() => controller.toggleShuffle()} disabled={wave} title={wave ? 'В «Моей волне» порядок подбирается автоматически' : undefined}>
        <Shuffle size={size} />
      </button>
      <button className="icon-btn" aria-label="Предыдущий" disabled={p.index < 0} onClick={() => void controller.prevTrack()}>
        <SkipBack size={size} weight="fill" />
      </button>
      <button className={`play-circle ${big ? 'lg' : ''}`} aria-label={playing ? 'Пауза' : 'Слушать'} onClick={() => controller.toggle()} disabled={p.index < 0}>
        {p.status === 'loading' ? <CircleNotch size={big ? 28 : 18} className="spin" /> : playing ? <Pause size={big ? 28 : 18} weight="fill" /> : <Play size={big ? 28 : 18} weight="fill" />}
      </button>
      <button className="icon-btn" aria-label="Следующий" disabled={p.index < 0} title={p.transition?.active || p.nextPlan?.debug.requested === true ? 'Завершить переход сразу' : mixOnNext ? 'Короткий переход к следующему треку. Нажмите ещё раз, чтобы переключить сразу' : 'Следующий трек'} onClick={() => void controller.nextTrack()}>
        <SkipForward size={size} weight="fill" />
      </button>
      <button className="icon-btn" aria-pressed={p.repeat !== 'off'} aria-label={p.repeat === 'off' ? 'Повтор выключен' : p.repeat === 'all' ? 'Повтор очереди' : 'Повтор трека'} onClick={() => controller.cycleRepeat()}>
        <RepeatIcon size={size} />
      </button>
    </div>
  );
}

/** Desktop mini-player: the same window, shrunk (one audio engine), optionally above other windows. */
export function CompactToggle() {
  const [on, setOn] = useState(document.documentElement.classList.contains('compact'));
  const [onTop, setOnTop] = useState(true);
  useEffect(() => { void desktop!.getSettings().then((s) => { setOn(s.compact); setOnTop(s.compactOnTop); }); return desktop!.onCompact(setOn); }, []);
  return <>
    {on && <button className={`icon-btn compact-only ${onTop ? 'on' : ''}`} aria-pressed={onTop} aria-label="Поверх других окон" title="Поверх других окон" onClick={() => void desktop!.setCompact(true, !onTop).then((r) => setOnTop(r.onTop))}><PushPin size={18} weight={onTop ? 'fill' : 'regular'} /></button>}
    <button className="icon-btn" aria-label={on ? 'Развернуть окно' : 'Мини-плеер'} title={on ? 'Развернуть' : 'Мини-плеер'} onClick={() => void desktop!.setCompact(!on, onTop)}>
      {on ? <ArrowsOut size={18} /> : <PictureInPicture size={18} />}
    </button>
  </>;
}

function SleepMenu() {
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
  return <details className="sleep-menu" ref={details} onToggle={(e) => setOpen(e.currentTarget.open)}
    onKeyDown={(e) => {
      if (e.key !== 'Escape' || !e.currentTarget.open) return;
      e.stopPropagation();
      e.currentTarget.open = false;
      e.currentTarget.querySelector('summary')?.focus();
    }}>
    <summary className={`icon-btn ${mode ? 'on' : ''}`} aria-label={mode ? 'Таймер сна включён' : 'Таймер сна'} title={mode ? (left !== null ? `Сон через ${fmtTime(left)}` : 'Сон в конце очереди') : 'Таймер сна'}><MoonStars size={19} weight={mode ? 'fill' : 'regular'} /></summary>
    <div role="menu">
      <p className="caption muted">{mode ? (left !== null ? `Музыка затихнет через ${fmtTime(left)}` : 'Затихнет в конце очереди') : 'Плавно остановить музыку'}</p>
      {[15, 30, 60].map((m) => <button key={m} role="menuitem" onClick={(e) => { sleepMinutes(m); close(e); }}>Через {m} мин</button>)}
      {custom ? <form onSubmit={(e) => { e.preventDefault(); const v = Number(new FormData(e.currentTarget).get('m')); if (v > 0 && v <= 600) { sleepMinutes(v); setCustom(false); (e.currentTarget.closest('details') as HTMLDetailsElement).removeAttribute('open'); } }}>
        <input className="input" name="m" type="number" min={1} max={600} placeholder="минут" autoFocus aria-label="Минут до остановки" /></form>
        : <button role="menuitem" onClick={() => setCustom(true)}>Своё время…</button>}
      <button role="menuitem" onClick={(e) => { sleepEndOfTrack(); close(e); }}>В конце трека</button>
      <button role="menuitem" onClick={(e) => { setSleep({ kind: 'queue' }); close(e); }}>В конце очереди</button>
      {mode && <button role="menuitem" onClick={(e) => { setSleep(null); close(e); }}>Отменить таймер</button>}
    </div>
  </details>;
}

export function PlayerBar() {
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
  const t = trackOf(p.queue[p.index]?.trackId);
  const blend = useBlend(p);
  const upcoming = trackOf((p.transition?.active ? p.transition.plan : p.nextPlan)?.toTrackId ?? p.queue[p.index + 1]?.trackId);
  useArtColor(blend.from?.coverUrl ?? t?.coverUrl, blend.to?.coverUrl, blend.k);
  return (
    <footer className={`player-bar studio-dock ${p.transition?.active ? 'is-mixing' : ''}`} aria-label="Плеер">
      <div className="pb-left">
        {t ? (
          <>
            <button data-player-cover onClick={() => setFull(true)} aria-label="Открыть полноэкранный плеер">
              <Swap k={t.id}><Cover className="thumb" url={t.coverUrl} seed={t.album || t.id} /></Swap>
            </button>
            <div className="pb-track-info">
              <div className="t-title ellipsis">
                <Swap k={t.id}>{t.title}</Swap>
              </div>
              <div className="small muted ellipsis"><Swap k={t.id}><TrackArtists track={t} /></Swap></div>
            </div>
            <MixActions p={p} compact />
          </>
        ) : (
          <span className="small dim">Ничего не играет</span>
        )}
      </div>
      <div className="pb-center">
        <Controls p={p} />
        <SeekSlot trackId={t?.id} />
      </div>
      <div className="pb-right">
        <button className="pb-next-preview" onClick={() => setQueueOpen(!queueOpen)} aria-pressed={queueOpen} title="Очередь" aria-label={upcoming ? `Дальше: ${upcoming.title}. Открыть очередь` : 'Очередь'}>
          {upcoming ? <><Cover url={upcoming.coverUrl} seed={upcoming.album || upcoming.id} size={30} /><span><span>Дальше</span><strong>{upcoming.title}</strong></span><Queue size={16} /></>
            : p.continuation ? <><span><span>Дальше</span><strong>{p.continuation}</strong></span><Queue size={16} /></> : <span>Ваша очередь <Queue size={16} /></span>}
        </button>
        <div className="pb-tools">
        <button className={`icon-btn ${t?.reaction && t.reaction > 0 ? 'liked' : ''}`} aria-pressed={!!t?.reaction && t.reaction > 0} aria-label="Нравится" title="Нравится" disabled={!t} onClick={() => t && void react(t, t.reaction > 0 ? 0 : 1)}>
          <Heart size={19} weight={t?.reaction && t.reaction > 0 ? 'fill' : 'regular'} />
        </button>
        <button className="icon-btn" aria-label="Диагностика AutoMix" onClick={() => go('/diagnostics')}>
          <ChartLine size={20} />
        </button>
        {!desktop && <SleepMenu />}
        <button className="icon-btn" aria-pressed={panel === 'lyrics'} aria-label="Текст песни" title="Текст" onClick={() => setPanel(panel === 'lyrics' ? null : 'lyrics')} disabled={!t}>
          <MicrophoneStage size={20} />
        </button>
        <button className="icon-btn" aria-pressed={panel === 'sound'} aria-label="Звук" title="Звук" onClick={() => setPanel(panel === 'sound' ? null : 'sound')}>
          <SlidersHorizontal size={20} />
        </button>
        <Volume p={p} />
        <button className="icon-btn" aria-label="Полноэкранный плеер" onClick={() => setFull(true)} disabled={!t}>
          <ArrowsOutSimple size={18} />
        </button>
        {desktop && <CompactToggle />}
        </div>
      </div>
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

export function MiniPlayer() {
  const p = useApp(useShallow((s) => ({
    trackId: s.player.queue[s.player.index]?.trackId,
    status: s.player.status,
    plan: s.player.transition?.active ? s.player.transition.plan : undefined,
  })));
  const setFull = useApp((s) => s.setFullPlayer);
  const t = useApp((s) => p.trackId ? s.tracks.get(p.trackId) : undefined);
  // In the desktop mini-player the cover brings the full window back.
  const open = () => (document.documentElement.classList.contains('compact') ? void desktop?.setCompact(false) : setFull(true));
  const swipe = useSwipe(() => ({ left: () => void controller.nextTrack(), right: () => void controller.prevTrack(), up: open }));
  if (!t) return null;
  const playing = p.status === 'playing' || p.status === 'buffering';
  return (
    <div className="mini-player" {...swipe}>
      <div className="mini-capsule-drag" aria-hidden="true" />
      <button data-player-cover onClick={open} aria-label="Открыть плеер">
        <Swap k={t.id}><Cover url={t.coverUrl} seed={t.album || t.id} size={44} /></Swap>
      </button>
      <button onClick={open} style={{ minWidth: 0, textAlign: 'left' }}>
        <div className="t-title ellipsis" style={{ fontSize: 14 }}>
          <Swap k={t.id}>{t.title}</Swap>
        </div>
        <div className="caption muted ellipsis"><Swap k={p.plan ? 'mix' : t.id}>{p.plan ? `AutoMix · ${methodShort(p.plan)}` : t.artist}</Swap></div>
      </button>
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <button className={`icon-btn ${t.reaction > 0 ? 'liked' : ''}`} aria-label="Нравится" aria-pressed={t.reaction > 0} onClick={() => void react(t, t.reaction > 0 ? 0 : 1)}>
          <Heart size={20} weight={t.reaction > 0 ? 'fill' : 'regular'} />
        </button>
        <button className="icon-btn compact-only" aria-label="Предыдущий" onClick={() => void controller.prevTrack()}><SkipBack size={20} weight="fill" /></button>
        <button className="icon-btn mini-play-btn" aria-label={playing ? 'Пауза' : 'Слушать'} onClick={() => controller.toggle()} style={{ color: 'var(--text)' }}>
          {p.status === 'loading' ? <CircleNotch size={24} className="spin" /> : playing ? <Pause size={24} weight="fill" /> : <Play size={24} weight="fill" />}
        </button>
        <button className="icon-btn compact-only" aria-label="Следующий" onClick={() => void controller.nextTrack()}><SkipForward size={20} weight="fill" /></button>
      </div>
      <div className="mini-wave-strip">
        <SeekSlot trackId={t.id} compact mini />
      </div>
    </div>
  );
}

type Layer = { track: Track; opacity?: number; enter?: boolean };

/**
 * Cover crossfade: during an AutoMix blend B's cover fades in at the blend's own pace.
 * Keys are track ids, so the incoming layer stays the same element after the swap and
 * never flashes; a plain skip fades the new cover over the old one.
 */
function CoverStack({ current, from, to, k }: { current: Track; from?: Track; to?: Track; k: number }) {
  const blended = useRef<string | null>(null);
  if (to) blended.current = to.id;
  // Derived during render, so the old cover never disappears for a frame.
  const [shown, setShown] = useState<{ cur: Track; leaving: Track | null }>({ cur: current, leaving: null });
  if (shown.cur.id !== current.id) setShown({ cur: current, leaving: blended.current === current.id ? null : shown.cur });
  const leaving = shown.leaving;
  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(() => setShown((s) => ({ ...s, leaving: null })), 900);
    return () => clearTimeout(t);
  }, [leaving]);
  // When a blend ends early, B is not fully opaque yet: keep A underneath until it is.
  const [blendFrom, setBlendFrom] = useState<Track | null>(null);
  const [hold, setHold] = useState<Track | null>(null);
  if (to && from && blendFrom?.id !== from.id) setBlendFrom(from);
  if (!(to && from) && blendFrom) {
    setHold(blendFrom);
    setBlendFrom(null);
  }
  useEffect(() => {
    if (!hold) return;
    const t = setTimeout(() => setHold(null), 700);
    return () => clearTimeout(t);
  }, [hold]);
  const under = leaving ?? hold;
  const layers: Layer[] = to && from
    ? [{ track: from }, { track: to, opacity: smooth(Math.max(0, Math.min(1, k))) }]
    : [...(under && under.id !== current.id ? [{ track: under }] : []), { track: current, enter: !!leaving }];
  return (
    <div className="fp-covers">
      {layers.map(({ track, opacity, enter }) => (
        <div key={track.id} className={`fp-cover-layer ${enter ? 'enter' : ''}`} style={opacity === undefined ? undefined : { opacity }}>
          <Cover url={track.coverUrl} seed={track.album || track.id} alt={track.id === current.id ? `Обложка: ${track.album || track.title}` : ''} />
        </div>
      ))}
    </div>
  );
}

export function FullPlayer() {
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
  const custom = usePlayerCustom();
  const t = trackOf(p.queue[p.index]?.trackId);
  const plan = p.transition?.active ? p.transition.plan : p.nextPlan;
  const next = trackOf(plan?.toTrackId ?? p.queue[p.index + 1]?.trackId);
  const blend = useBlend(p);
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef, () => setFull(false));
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
  const [showLyrics, setShowLyrics] = useState(false);
  const [lyricsOpened, setLyricsOpened] = useState(false);
  const [partyMode, setPartyMode] = useState(false);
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
    const x = (e.clientX - r.left) / r.width - 0.5;
    const y = (e.clientY - r.top) / r.height - 0.5;
    e.currentTarget.style.setProperty('--ry', `${x * 14}deg`);
    e.currentTarget.style.setProperty('--rx', `${y * -14}deg`);
    e.currentTarget.style.setProperty('--px', String(x));
    e.currentTarget.style.setProperty('--py', String(y));
  };
  const untilt = (e: React.PointerEvent<HTMLDivElement>) => {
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
            <p className="fp-eyebrow"><span className="session-dot" data-playing={p.status === 'playing' || p.status === 'buffering'} aria-hidden="true" />{p.status === 'playing' || p.status === 'buffering' ? 'Сейчас играет' : 'На паузе'}</p>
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
        return custom.layout.showAutomixPill ? (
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
            <div className="fp-reactions" role="group" aria-label="Действия с треком">
              <button className={`icon-btn ${t.reaction > 0 ? 'liked' : ''}`} aria-pressed={t.reaction > 0} aria-label="Нравится" onClick={() => void react(t, t.reaction > 0 ? 0 : 1)}>
                <Heart size={23} weight={t.reaction > 0 ? 'fill' : 'regular'} />
              </button>
              <button className="icon-btn" aria-label="Режим вечеринки" title="Режим вечеринки и караоке" onClick={() => setPartyMode(true)}>
                <Television size={23} />
              </button>
              {!desktop && <button className="icon-btn fp-lyrics-toggle" aria-label={showLyrics ? 'Показать обложку' : 'Показать текст песни'} title="Текст песни" aria-pressed={showLyrics} onClick={() => { if (!showLyrics) { setLyricsOpened(true); useApp.getState().setPanel(null); } setShowLyrics(!showLyrics); }}><MicrophoneStage size={23} /></button>}
              {!desktop && <button className="icon-btn" aria-pressed={t.reaction < 0} aria-label="Не нравится" onClick={() => void react(t, t.reaction < 0 ? 0 : -1)}>
                <HeartBreak size={23} weight={t.reaction < 0 ? 'fill' : 'regular'} />
              </button>}
              {!desktop && <button className="icon-btn" aria-label="Похожее на этот трек" title="Дальше — похожее на этот трек" disabled={t.reaction < 0} onClick={() => void startSimilar(t)}><Radio size={23} /></button>}
              {desktop && <details className="fp-more" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); e.currentTarget.open = false; e.currentTarget.querySelector('summary')?.focus(); } }}>
                <summary className="icon-btn" aria-label="Ещё действия с треком" title="Ещё действия"><DotsThree size={23} /></summary>
                <div role="menu" onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; }}>
                  <button role="menuitem" onClick={() => { if (!showLyrics) { setLyricsOpened(true); useApp.getState().setPanel(null); } setShowLyrics(!showLyrics); }}><MicrophoneStage size={18} /> {showLyrics ? 'Показать обложку' : 'Текст песни'}</button>
                  <button role="menuitem" onClick={() => void react(t, t.reaction < 0 ? 0 : -1)}><HeartBreak size={18} /> {t.reaction < 0 ? 'Отменить «Не нравится»' : 'Не нравится'}</button>
                  <button role="menuitem" disabled={t.reaction < 0} onClick={() => void startSimilar(t)}><Radio size={18} /> Похожее на этот трек</button>
                </div>
              </details>}
            </div>
            {custom.layout.showVolume && <Volume p={p} />}
          </div>
        );
      case 'next':
        return next ? <section key={id} className={`fp-up-next ${p.transition?.active ? 'is-mixing' : ''}`} data-player-block={id} aria-label={p.transition?.active ? 'Идёт переход' : 'Следующий трек'}>
          <button className="fp-next-track" onClick={() => setShowQueue(true)} aria-label={`Открыть очередь. Далее: ${next.title}`}>
            <Swap k={next.id} className="fp-next-cover"><Cover url={next.coverUrl} seed={next.album || next.id} size={48} /></Swap>
            <span><span className="fp-next-label">{p.transition?.active ? 'Уже входит в микс' : 'Далее'}</span><Swap k={next.id} className="fp-next-copy"><span><strong className="ellipsis">{next.title}</strong><span className="caption muted ellipsis">{next.artist}</span></span></Swap></span>
            <CaretRight size={18} aria-hidden="true" />
          </button>
        </section> : p.continuation ? <section key={id} className="fp-up-next" data-player-block={id} aria-label="Следующий трек">
          <button className="fp-next-track" onClick={() => setShowQueue(true)} aria-label={`Открыть очередь. Далее: ${p.continuation}`}>
            <span><span className="fp-next-label">Далее</span><Swap k="continuation" className="fp-next-copy"><span><strong className="ellipsis">{p.continuation}</strong><span className="caption muted ellipsis">Подбираю похожую музыку…</span></span></Swap></span>
            <CaretRight size={18} aria-hidden="true" />
          </button>
        </section> : null;
      default: {
        const block = custom.blocks.find((entry) => entry.id === id);
        return block ? <CustomLayoutBlock key={id} block={block} onNavigate={close} /> : null;
      }
    }
  };

  return (
    <div className="full-player" data-cover-pos={custom.layout.coverPosition} data-control-panel={custom.layout.showControlPanel ? 'glass' : 'plain'} role="dialog" aria-modal="true" aria-label="Сейчас играет" ref={dialogRef}>
      {custom.layout.showBackdrop && <PlayerBackdrop cover={t.coverUrl} next={blend.to?.coverUrl ?? null} k={blend.k} />}
      <div className="fp-top" {...swipeTop}>
        {!partyMode && <WindowControls />}
        <button className="icon-btn" aria-label="Свернуть" onClick={close}>
          <CaretDown size={24} />
        </button>
        <div className="small fp-source">
          <div className="dim caption">{p.context ? 'Играет из' : 'Сейчас играет'}</div>
          <div style={{ fontWeight: 700 }}>{p.context?.label ?? 'Очередь'}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, gridColumn: 3, justifySelf: 'end' }}>
          <button className="icon-btn" aria-label="Оформление приложения" title="Оформление приложения" onClick={openAppearanceEditor}>
            <PaintBrush size={20} />
          </button>
          <button className="icon-btn" aria-label="Очередь" aria-pressed={showQueue} onClick={() => setShowQueue(!showQueue)}>
            <Queue size={22} />
          </button>
        </div>
      </div>
      {showQueue && <QueuePanel className="fp-queue" onClose={() => setShowQueue(false)} />}
      <div className="fp-body" ref={bodyRef}>
        <div className={`fp-art-stage ${showLyrics ? 'shows-lyrics' : ''}`}>
          <div className={`fp-art ${p.transition?.active ? 'is-mixing' : ''} ${p.status === 'playing' ? 'is-playing' : ''}`} inert={showLyrics} aria-hidden={showLyrics} onPointerMove={tilt} onPointerLeave={untilt} {...(showLyrics ? {} : swipeCover)}>
            {custom.layout.showVinyl && <div className="fp-vinyl" aria-hidden="true" />}
            <div className="fp-cover-transition" data-player-cover>
              <CoverStack current={t} from={blend.from} to={blend.to} k={blend.k} />
            </div>
          </div>
          {lyricsOpened && <div className="fp-lyrics-layer" inert={!showLyrics} aria-hidden={!showLyrics}><LyricsPanel embedded onClose={() => setShowLyrics(false)} /></div>}
        </div>
        <div className="fp-info">
          {custom.layout.controlsOrder.map(renderBlock)}
          {p.transition?.fallback && (desktop ? <div className="caption player-next-help">Звук продолжается с простым переходом. <button className="link" onClick={() => setShowQueue(true)}>Проверить следующий трек</button><details><summary>Подробнее</summary>{p.transition.fallback}</details></div> : <div className="small" style={{ color: 'var(--danger)' }}>{p.transition.fallback}</div>)}
        </div>
      </div>
      <div />
      {partyMode && <PartyMode onClose={() => setPartyMode(false)} />}
    </div>
  );
}
