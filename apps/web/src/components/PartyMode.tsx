import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Pause, Play, SkipBack, SkipForward, Waveform, CaretDown } from '@phosphor-icons/react';
import { api, type Lyrics } from '../lib/api.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { useDialogFocus, useReducedMotion } from './common.tsx';
import { CoverStack, useBlend } from './CoverTransition.tsx';
import { PlayerBackdrop } from './PlayerBackdrop.tsx';
import { TransitionMomentHud } from './TransitionHud.tsx';
import { WaveformSeekbar } from './WaveformSeekbar.tsx';
import { WindowControls } from './WindowControls.tsx';
import { TrackArtists } from './TrackArtists.tsx';
import { trackDetailsHref } from '../lib/router.ts';
import { estimateLyricWords, WordLyricLine } from './WordLyricLine.tsx';
import { RoomLiveOverlay } from './RoomLiveOverlay.tsx';
import { buildVariantWordLines, matchSecondaryLine } from '../lib/lyrics-sync.ts';
import { methodShort } from '../lib/format.ts';
import { useT } from '../i18n/index.ts';

type PartyVariant = 'original' | 'dual' | 'translation' | 'romanized';

/** Fullscreen TV / Party karaoke overlay with synced word-level lyrics and live DJ HUD. */
export function PartyMode({ onClose, onNavigate }: { onClose: () => void; onNavigate: () => void }) {
  const { tr } = useT();
  const p = useApp(useShallow((s) => ({
    queue: s.player.queue,
    index: s.player.index,
    status: s.player.status,
    duration: s.player.duration,
    position: s.player.position,
    context: s.player.context,
    nextPlan: s.player.nextPlan,
    transition: s.player.transition?.active ? s.player.transition : null,
  })));
  const ready = useApp((s) => s.lyricsReady);
  const automixEnabled = useApp((s) => s.settings?.automix.enabled ?? true);
  const t = trackOf(p.queue[p.index]?.trackId);
  const nextTrack = trackOf((p.transition?.active ? p.transition.plan.toTrackId : p.nextPlan?.toTrackId) ?? p.queue[p.index + 1]?.trackId);
  const blend = useBlend(p);
  const dialogRef = useRef<HTMLDivElement>(null);
  const lyricsBoxRef = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const [leaving, setLeaving] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const beginClose = useCallback(() => {
    if (reduced) closeRef.current();
    else setLeaving(true);
  }, [reduced]);
  useDialogFocus(dialogRef, beginClose);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => closeRef.current(), 220);
    return () => clearTimeout(timer);
  }, [leaving]);

  const [lyrics, setLyrics] = useState<{ id: string; data?: Lyrics }>({ id: '' });
  const [variant, setVariant] = useState<PartyVariant>('original');
  const recording = `${t?.id ?? ''}/${t?.binding?.assetId ?? ''}`;
  const lyricsRequest = useRef<AbortController | null>(null);

  const loadLyrics = useCallback((trackId: string, recKey: string) => {
    lyricsRequest.current?.abort();
    const ctl = new AbortController();
    lyricsRequest.current = ctl;
    setLyrics({ id: recKey });
    api.lyrics(trackId, false, ctl.signal)
      .then((data) => {
        if (!ctl.signal.aborted) setLyrics({ id: recKey, data });
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!t) return;
    setVariant('original');
    loadLyrics(t.id, recording);
    return () => lyricsRequest.current?.abort();
  }, [t?.id, t?.binding?.assetId, recording, loadLyrics]);

  useEffect(() => {
    if (t && ready && (ready.trackId === t.id || ready.trackId === t.binding?.assetId)) {
      loadLyrics(t.id, recording);
    }
  }, [ready, t, recording, loadLyrics]);

  const data = lyrics.id === recording ? lyrics.data : undefined;
  const offset = (data?.offsetMs ?? 0) / 1000;
  const duration = t?.duration ?? 0;
  const lines = useMemo(
    () =>
      data?.wordLines?.length
        ? data.wordLines
        : data?.status === 'synced'
          ? data.lines.map((line, index) => estimateLyricWords(line, data.lines[index + 1]?.t, duration))
          : [],
    [data, duration],
  );
  const translationSync = useMemo(
    () => (data?.translation ? buildVariantWordLines(data.translation, lines, duration) : null),
    [data?.translation, lines, duration],
  );
  const romanizedSync = useMemo(
    () => (data?.romanized ? buildVariantWordLines(data.romanized, lines, duration) : null),
    [data?.romanized, lines, duration],
  );
  const displayLines = useMemo(() => {
    if (variant === 'translation' && translationSync?.synced) return translationSync.lines;
    if (variant === 'romanized' && romanizedSync?.synced) return romanizedSync.lines;
    return lines;
  }, [variant, translationSync, romanizedSync, lines]);
  const now = p.position + offset;
  let active = -1;
  for (let i = 0; i < displayLines.length && displayLines[i].t <= now; i++) active = i;

  useEffect(() => {
    if (active < 0) return;
    const box = lyricsBoxRef.current;
    const el = box?.querySelector<HTMLElement>(`[data-line="${active}"]`);
    if (!box || !el) return;
    // offsetTop is relative to the nearest positioned ancestor, which is the whole
    // party overlay rather than this scroll box. Measure in the box's own coordinates.
    const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    const target = Math.max(0, top - box.clientHeight * 0.38);
    box.scrollTo({ top: target, behavior: reduced ? 'auto' : 'smooth' });
  }, [active, reduced]);

  const onSeek = useCallback((time: number) => controller.seek(Math.max(0, time - offset)), [offset]);

  if (!t) return null;
  const playing = p.status === 'playing' || p.status === 'buffering';

  return (
    <div className={`party-mode${leaving ? ' is-leaving' : ''}`} role="dialog" aria-modal="true" aria-label="Режим вечеринки" ref={dialogRef}>
      <PlayerBackdrop cover={blend.from ? blend.from.coverUrl : t.coverUrl} next={blend.to?.coverUrl} k={blend.k} />
      <header className="party-top">
        <button type="button" className="icon-btn party-close" onClick={beginClose} aria-label="Закрыть режим вечеринки" title="Закрыть">
          <CaretDown size={24} />
        </button>
        <div className="party-track">
          <div className="caption muted">Режим вечеринки</div>
          <div className="t-title ellipsis"><a className="fp-link" href={trackDetailsHref(t)} onClick={onNavigate}>{t.title}</a> — <span className="muted"><TrackArtists track={t} className="fp-link" onNavigate={onNavigate} /></span></div>
        </div>
        <div className="party-actions">
          {automixEnabled && (p.transition?.active ? (
            <TransitionMomentHud transition={p.transition} compact />
          ) : p.nextPlan ? (
            <span className="party-next-transition" title={`Следующий переход: ${methodShort(p.nextPlan)}`}>
              <Waveform size={13} weight="bold" aria-hidden="true" />
              <span className="party-next-label">Далее</span>
              <span className="party-next-method">{methodShort(p.nextPlan)}</span>
            </span>
          ) : null)}
        </div>
        <WindowControls />
      </header>

      <div className="party-main">
        <div className="party-cover-stage">
          <div className={`party-sleeve ${playing ? 'is-playing' : ''}`}>
            <div className="party-vinyl" aria-hidden="true" />
            <div className="party-covers">
              <CoverStack current={t} from={blend.from} to={blend.to} k={blend.k} />
            </div>
          </div>
          {nextTrack && (
            <div className="caption muted ellipsis" style={{ maxWidth: '100%' }}>
              {tr('Дальше:', 'Up next:')} <strong><a className="fp-link" href={trackDetailsHref(nextTrack)} onClick={onNavigate}>{nextTrack.title}</a></strong> · <TrackArtists track={nextTrack} className="fp-link" onNavigate={onNavigate} />
            </div>
          )}
        </div>

        <div className="party-lyrics-box" ref={lyricsBoxRef} aria-label="Караоке-текст">
          {(data?.translation || data?.romanized) && (
            <div style={{ marginBottom: 14, display: 'flex', justifyContent: 'flex-end' }}>
              <select
                className="select"
                aria-label={tr('Версия текста', 'Lyrics version')}
                value={variant}
                onChange={(e) => setVariant(e.target.value as PartyVariant)}
              >
                <option value="original">{tr('Оригинал', 'Original')}</option>
                {data.translation && lines.length > 0 && <option value="dual">{tr('Оригинал + перевод', 'Original + translation')}</option>}
                {data.translation && <option value="translation">{tr('Перевод', 'Translation')}</option>}
                {data.romanized && <option value="romanized">{tr('Романизация', 'Romanized')}</option>}
              </select>
            </div>
          )}
          {!data ? (
            <p className="muted">Загружаем текст…</p>
          ) : (variant === 'translation' && data.translation && !translationSync?.synced) || (variant === 'romanized' && data.romanized && !romanizedSync?.synced) ? (
            <div className="lyrics-plain" style={{ fontSize: 'clamp(20px, 2.2vw, 30px)', lineHeight: 1.65 }}>
              {(variant === 'romanized' ? data.romanized : data.translation)!.replace(/^\[[^\]]+\]/gm, '')}
            </div>
          ) : displayLines.length > 0 ? (
            displayLines.map((line, i) => (
              <WordLyricLine
                key={`${variant}-${i}`}
                line={line}
                secondary={variant === 'dual' && translationSync?.synced ? matchSecondaryLine(line, i, translationSync.lines) : undefined}
                index={i}
                active={i === active}
                past={i < active}
                now={i === active ? now : i < active ? Infinity : -Infinity}
                onSeek={onSeek}
              />
            ))
          ) : data.status === 'plain' ? (
            <div className="lyrics-plain" style={{ fontSize: 'clamp(20px, 2.2vw, 30px)', lineHeight: 1.65 }}>
              {data.plain}
            </div>
          ) : (
            <p className="muted" style={{ fontSize: 22 }}>Текст для этого трека не найден.</p>
          )}
        </div>
      </div>

      <footer className="party-bottom">
        <RoomLiveOverlay variant="party" />
        <WaveformSeekbar p={p} trackId={t.id} />
        <div className="party-controls-row">
          <div className="small muted ellipsis">{p.context?.label ?? 'Очередь'}</div>
          <div className="party-transport">
            <button type="button" className="icon-btn" aria-label="Предыдущий" onClick={() => void controller.prevTrack()}>
              <SkipBack size={24} weight="fill" />
            </button>
            <button type="button" className="play-circle lg" aria-label={playing ? 'Пауза' : 'Слушать'} onClick={() => controller.toggle()}>
              {playing ? <Pause size={26} weight="fill" /> : <Play size={26} weight="fill" />}
            </button>
            <button type="button" className="icon-btn" aria-label="Следующий" onClick={() => void controller.nextTrack()}>
              <SkipForward size={24} weight="fill" />
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
