import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ArrowClockwise, Crosshair, Minus, PencilSimple, Plus, X } from '@phosphor-icons/react';
import { api, type Lyrics } from '../lib/api.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { useReducedMotion } from './common.tsx';
import { estimateLyricWords, WordLyricLine } from './WordLyricLine.tsx';
import { LyricsEditor } from './LyricsEditor.tsx';

/**
 * Synced lyrics: the current line is highlighted and followed; a click seeks.
 * Scrolling by hand pauses following until "К текущей строке". The offset is
 * saved for this recording. Display only: AutoMix never uses these timings.
 */
export function LyricsPanel({ embedded = false, onClose }: { embedded?: boolean; onClose?: () => void } = {}) {
  const setPanel = useApp((s) => s.setPanel);
  const { trackId, position } = useApp(useShallow((s) => ({
    trackId: s.player.queue[s.player.index]?.trackId,
    position: s.player.position,
  })));
  const ready=useApp(s=>s.lyricsReady);
  const t = trackOf(trackId);
  const recording = `${t?.id ?? ''}/${t?.binding?.assetId ?? ''}`;
  const reduced = useReducedMotion();
  const [state, setState] = useState<{ id: string; data?: Lyrics; error?: string } | null>(null);
  const [offset, setOffset] = useState(0);
  const seekLine=useCallback((time:number)=>{setFollow(true);controller.seek(Math.max(0,time-offset));},[offset]);
  const [follow, setFollow] = useState(true);
  const [editing, setEditing] = useState<string>();
  const [variant, setVariant] = useState<'original' | 'translation' | 'romanized'>('original');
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
  useEffect(()=>{
    if(t&&ready&&(ready.trackId===t.id||ready.trackId===t.binding?.assetId))load(t.id);
  },[ready]);

  const current = state?.id === recording ? state : null;
  const data = current?.data;
  const duration = t?.duration ?? 0;
  const lines = useMemo(() => data?.wordLines?.length ? data.wordLines : data?.status === 'synced'
    ? data.lines.map((line, index) => estimateLyricWords(line, data.lines[index + 1]?.t, duration)) : [], [data, duration]);
  const now = position + offset;
  let active = -1;
  for (let i = 0; i < lines.length && lines[i].t <= now; i++) active = i;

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
    <aside className={embedded ? 'lyrics-panel lyrics-stage' : 'queue-panel lyrics-panel'} aria-label="Текст песни">
      <div className="queue-head">
        <div><h2 className="section-title">Текст</h2>{!embedded && <p className="caption dim queue-subtitle ellipsis">{t ? `${t.artist} — ${t.title}` : 'Ничего не играет'}</p>}</div>
        <div className="playlist-refresh-actions">
          {t && <button className="btn btn-ghost btn-sm" aria-label="Редактировать текст" disabled={!current?.data && !current?.error}
            onClick={() => setEditing(recording)}><PencilSimple size={17} />Редактировать</button>}
          <button className="icon-btn" aria-label={embedded ? 'Вернуться к обложке' : 'Закрыть'} onClick={() => onClose ? onClose() : setPanel(null)}><X size={20} /></button>
        </div>
      </div>
      {(data?.translation || data?.romanized) && <select className="select" aria-label="Версия текста" value={variant} onChange={event => setVariant(event.target.value as typeof variant)}>
        <option value="original">Оригинал</option>{data.translation && <option value="translation">Перевод</option>}{data.romanized && <option value="romanized">Романизация</option>}
      </select>}
      {current?.data?.status === 'synced' && <div className="lyrics-tools">
        <button className="icon-btn" aria-label="Текст раньше на 0,25 с" onClick={() => shift(0.25)}><Minus size={16} /></button>
        <span className="small tnum" title="Сдвиг сохраняется для этой записи">сдвиг {offset > 0 ? '+' : ''}{offset.toFixed(2).replace('.', ',')} с</span>
        <button className="icon-btn" aria-label="Текст позже на 0,25 с" onClick={() => shift(-0.25)}><Plus size={16} /></button>
      </div>}
      {!follow && lines.length > 0 && <button className="btn btn-ghost btn-sm lyrics-follow" onClick={() => setFollow(true)}><Crosshair size={15} /> К текущей строке</button>}
      <div className="queue-scroll lyrics-scroll" ref={box}
        onWheel={() => setFollow(false)} onTouchMove={() => setFollow(false)}
        onKeyDown={(e) => { if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(e.key)) setFollow(false); }}
        onScroll={() => { if (!programmatic.current && document.activeElement === box.current) setFollow(false); }} tabIndex={0}>
        {variant !== 'original' && data?.[variant] ? <div className="lyrics-plain">{data[variant]!.replace(/^\[[^\]]+\]/gm, '')}</div>
          : !t ? <p className="muted">Включите трек, чтобы увидеть текст.</p>
          : !current?.data && !current?.error ? <div className="lyrics-empty lyrics-loading" role="status"><span className="lyrics-loading-line" /><span className="lyrics-loading-line" /><span className="lyrics-loading-line" /><p>Ищем текст…</p></div>
          : current.error ? <div className="lyrics-empty"><p>{current.error}</p><button className="btn btn-ghost btn-sm" onClick={() => load(t.id)}><ArrowClockwise size={15} /> Повторить</button></div>
          : current.data!.status === 'none' && !current.data!.wordLines ? <div className="lyrics-empty"><p>Текст для этой песни не найден.</p><button className="btn btn-ghost btn-sm" onClick={() => load(t.id, true)}><ArrowClockwise size={15} /> Поискать снова</button></div>
          : current.data!.status === 'plain' ? <><p className="caption muted">Текст без синхронизации</p><div className="lyrics-plain">{current.data!.plain}</div></>
          : lines.map((line,index)=><WordLyricLine key={index} line={line} index={index}
              active={index===active} past={index<active} now={index===active?now:index<active?Infinity:-Infinity} onSeek={seekLine}/>)}
        {data && (data.status !== 'none' || data.wordLines?.length) && <p className="caption muted lyrics-source">
          {data.wordLines?.length ? 'Текст распознан локально (Whisper)' : ({ file: 'Файл рядом с треком', tag: 'Теги аудиофайла', edit: 'Ваша редакция', lrclib: 'LRCLIB', 'lyrics.ovh': 'Lyrics.ovh', yandex: 'Яндекс Музыка', netease: 'NetEase Cloud Music' }[data.source ?? 'lrclib'])}
          {data.matched && !data.wordLines?.length ? ` · ${data.matched.artist} — ${data.matched.title}` : ''}
          {data.status === 'synced' && !data.wordLines?.length && data.lines.some(line => line.text && !line.words?.length)
            ? ' · Приблизительная подсветка слов' : ''}
        </p>}
      </div>
      {t && editing === recording && <LyricsEditor track={t} data={data} onClose={() => setEditing(undefined)} onSave={saved => {
        setState({ id: recording, data: saved }); setEditing(undefined);
      }} />}
    </aside>
  );
}
