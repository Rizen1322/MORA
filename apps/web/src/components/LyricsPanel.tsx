import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ArrowClockwise, Crosshair, Minus, PencilSimple, Plus, X } from '@phosphor-icons/react';
import { api, type Lyrics } from '../lib/api.ts';
import { buildVariantWordLines, matchSecondaryLine } from '../lib/lyrics-sync.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { useReducedMotion } from './common.tsx';
import { estimateLyricWords, WordLyricLine } from './WordLyricLine.tsx';
import { LyricsEditor } from './LyricsEditor.tsx';
import { useT } from '../i18n/index.ts';

type LyricsVariant = 'original' | 'dual' | 'translation' | 'romanized';

/**
 * Synced lyrics: the current line is highlighted and followed; a click seeks.
 * Supports word-by-word sync for Original, Translation, Romanized, and Dual (bilingual) views.
 * Scrolling by hand pauses following until "К текущей строке".
 */
export function LyricsPanel({ embedded = false, onClose }: { embedded?: boolean; onClose?: () => void } = {}) {
  const { tr, language } = useT();
  const isEn = language === 'en';
  const setPanel = useApp((s) => s.setPanel);
  const { trackId, position } = useApp(useShallow((s) => ({
    trackId: s.player.queue[s.player.index]?.trackId,
    position: s.player.position,
  })));
  const ready = useApp((s) => s.lyricsReady);
  const t = trackOf(trackId);
  const recording = `${t?.id ?? ''}/${t?.binding?.assetId ?? ''}`;
  const reduced = useReducedMotion();
  const [state, setState] = useState<{ id: string; data?: Lyrics; error?: string } | null>(null);
  const [offset, setOffset] = useState(0);
  const seekLine = useCallback((time: number) => { setFollow(true); controller.seek(Math.max(0, time - offset)); }, [offset]);
  const [follow, setFollow] = useState(true);
  const [editing, setEditing] = useState<string>();
  const [variant, setVariant] = useState<LyricsVariant>('original');
  const box = useRef<HTMLDivElement>(null);
  const programmatic = useRef(false);
  const request = useRef<AbortController | null>(null);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const load = (id: string, refresh = false) => {
    request.current?.abort();
    const ctl = new AbortController();
    request.current = ctl;
    setState({ id: recording });
    setOffset(0);
    api.lyrics(id, refresh, ctl.signal)
      .then((data) => { if (!ctl.signal.aborted) { setState({ id: recording, data }); setOffset(data.offsetMs / 1000); } })
      .catch((e) => { if (!ctl.signal.aborted) setState({ id: recording, error: (e as Error).message }); });
    return ctl;
  };
  useEffect(() => { if (!t) return; setFollow(true); setVariant('original'); load(t.id); return () => request.current?.abort(); }, [t?.id, t?.binding?.assetId]);
  useEffect(() => {
    if (t && ready && (ready.trackId === t.id || ready.trackId === t.binding?.assetId)) load(t.id);
  }, [ready]);

  const current = state?.id === recording ? state : null;
  const data = current?.data;
  const duration = t?.duration ?? 0;
  const lines = useMemo(() => data?.wordLines?.length ? data.wordLines : data?.status === 'synced'
    ? data.lines.map((line, index) => estimateLyricWords(line, data.lines[index + 1]?.t, duration)) : [], [data, duration]);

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

  const showingPlainVariant =
    (variant === 'translation' && !!data?.translation && !translationSync?.synced) ||
    (variant === 'romanized' && !!data?.romanized && !romanizedSync?.synced) ||
    (variant === 'dual' && !lines.length && !!data?.translation);

  const now = position + offset;
  let active = -1;
  if (!showingPlainVariant) {
    for (let i = 0; i < displayLines.length && displayLines[i].t <= now; i++) active = i;
  }

  useEffect(() => {
    if (!follow || active < 0) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-line="${active}"]`);
    if (!el || !box.current) return;
    programmatic.current = true;
    box.current.scrollTo({ top: el.offsetTop - box.current.clientHeight * 0.38, behavior: reduced ? 'auto' : 'smooth' });
    clearTimeout(scrollTimer.current);
    scrollTimer.current = setTimeout(() => { programmatic.current = false; }, 500);
    return () => clearTimeout(scrollTimer.current);
  }, [active, follow, reduced]);

  const shift = (d: number) => {
    const next = Math.round((offset + d) * 100) / 100;
    setOffset(next);
    if (t) void api.setLyricsOffset(t.id, Math.round(next * 1000)).catch(() => {});
  };

  return (
    <aside className={embedded ? 'lyrics-panel lyrics-stage' : 'queue-panel lyrics-panel'} aria-label={tr('Текст песни', 'Lyrics')}>
      <div className="queue-head">
        <div className="lyrics-heading"><h2 className="section-title">{tr('Текст', 'Lyrics')}</h2>{!embedded && <p className="caption dim queue-subtitle ellipsis">{t ? `${t.artist} — ${t.title}` : tr('Ничего не играет', 'Nothing playing')}</p>}</div>
        <div className="lyrics-header-actions">
          {t && <button className="btn btn-ghost btn-sm lyrics-edit" aria-label={tr('Редактировать текст', 'Edit lyrics')} title={tr('Редактировать текст', 'Edit lyrics')} disabled={!current?.data && !current?.error}
            onClick={() => setEditing(recording)}><PencilSimple size={17} /><span>{tr('Редактировать', 'Edit')}</span></button>}
          <button className="icon-btn" aria-label={embedded ? tr('Вернуться к обложке', 'Back to cover') : tr('Закрыть', 'Close')} onClick={() => onClose ? onClose() : setPanel(null)}><X size={20} /></button>
        </div>
      </div>
      {(data?.translation || data?.romanized) && <select className="select" aria-label={tr('Версия текста', 'Lyrics version')} value={variant} onChange={event => setVariant(event.target.value as LyricsVariant)}>
        <option value="original">{tr('Оригинал', 'Original')}</option>
        {data.translation && lines.length > 0 && <option value="dual">{tr('Оригинал + перевод', 'Original + translation')}</option>}
        {data.translation && <option value="translation">{tr('Перевод', 'Translation')}</option>}
        {data.romanized && <option value="romanized">{tr('Романизация', 'Romanized')}</option>}
      </select>}
      {current?.data?.status === 'synced' && <div className="lyrics-tools">
        <button className="icon-btn" aria-label={tr('Текст раньше на 0,25 с', 'Lyrics 0.25s earlier')} onClick={() => shift(0.25)}><Minus size={16} /></button>
        <span className="small tnum" title={tr('Сдвиг сохраняется для этой записи', 'Offset is saved for this track')}>{tr('сдвиг', 'offset')} {offset > 0 ? '+' : ''}{isEn ? offset.toFixed(2) : offset.toFixed(2).replace('.', ',')} {tr('с', 's')}</span>
        <button className="icon-btn" aria-label={tr('Текст позже на 0,25 с', 'Lyrics 0.25s later')} onClick={() => shift(-0.25)}><Plus size={16} /></button>
      </div>}
      {!follow && displayLines.length > 0 && <button className="btn btn-ghost btn-sm lyrics-follow" onClick={() => setFollow(true)}><Crosshair size={15} /> {tr('К текущей строке', 'Jump to current')}</button>}
      <div className="queue-scroll lyrics-scroll" ref={box}
        onWheel={() => setFollow(false)} onTouchMove={() => setFollow(false)}
        onKeyDown={(e) => { if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(e.key)) setFollow(false); }}
        onScroll={() => { if (!programmatic.current && document.activeElement === box.current) setFollow(false); }} tabIndex={0}>
        {showingPlainVariant ? (
          <div className="lyrics-plain">
            {(variant === 'romanized' ? data?.romanized : data?.translation)!.replace(/^\[[^\]]+\]/gm, '')}
          </div>
        ) : variant !== 'original' && displayLines.length > 0 ? (
          displayLines.map((line, index) => (
            <WordLyricLine
              key={`${variant}-${index}`}
              line={line}
              secondary={variant === 'dual' && translationSync?.synced ? matchSecondaryLine(line, index, translationSync.lines) : undefined}
              index={index}
              active={index === active}
              past={index < active}
              now={index === active ? now : index < active ? Infinity : -Infinity}
              onSeek={seekLine}
            />
          ))
        )
          : !t ? <p className="muted">{tr('Включите трек, чтобы увидеть текст.', 'Play a track to see lyrics.')}</p>
          : !current?.data && !current?.error ? <div className="lyrics-empty lyrics-loading" role="status"><span className="lyrics-loading-line" /><span className="lyrics-loading-line" /><span className="lyrics-loading-line" /><p>{tr('Ищем текст…', 'Searching lyrics…')}</p></div>
          : current.error ? <div className="lyrics-empty"><p>{current.error}</p><button className="btn btn-ghost btn-sm" onClick={() => load(t.id)}><ArrowClockwise size={15} /> {tr('Повторить', 'Retry')}</button></div>
          : current.data!.status === 'none' && !current.data!.wordLines ? <div className="lyrics-empty"><p>{tr('Текст для этой песни не найден.', 'No lyrics found for this track.')}</p><button className="btn btn-ghost btn-sm" onClick={() => load(t.id, true)}><ArrowClockwise size={15} /> {tr('Поискать снова', 'Search again')}</button></div>
          : current.data!.status === 'plain' ? <><p className="caption muted">{tr('Текст без синхронизации', 'Unsynced lyrics')}</p><div className="lyrics-plain">{current.data!.plain}</div></>
          : lines.map((line, index) => <WordLyricLine key={index} line={line} index={index}
              active={index === active} past={index < active} now={index === active ? now : index < active ? Infinity : -Infinity} onSeek={seekLine} />)}
        {data && (data.status !== 'none' || data.wordLines?.length) && <p className="caption muted lyrics-source">
          {data.wordLines?.length ? tr('Текст распознан локально (Whisper)', 'Transcribed locally (Whisper)') : ({ file: tr('Файл рядом с треком', 'Local file sidecar'), tag: tr('Теги аудиофайла', 'Audio file tags'), edit: tr('Ваша редакция', 'Your edit'), lrclib: 'LRCLIB', 'lyrics.ovh': 'Lyrics.ovh', yandex: tr('Яндекс Музыка', 'Yandex Music'), netease: 'NetEase Cloud Music' }[data.source ?? 'lrclib'])}
          {data.matched && !data.wordLines?.length ? ` · ${data.matched.artist} — ${data.matched.title}` : ''}
          {(data.status === 'synced' && !data.wordLines?.length && data.lines.some(line => line.text && !line.words?.length)) || variant !== 'original'
            ? ` · ${tr('Приблизительная подсветка слов', 'Estimated word timing')}` : ''}
        </p>}
      </div>
      {t && editing === recording && <LyricsEditor track={t} data={data} onClose={() => setEditing(undefined)} onSave={saved => {
        setState({ id: recording, data: saved }); setEditing(undefined);
      }} />}
    </aside>
  );
}
