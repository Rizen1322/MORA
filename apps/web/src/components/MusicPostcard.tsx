import { useEffect, useRef, useState } from 'react';
import { Check, DownloadSimple, Play, Stop } from '@phosphor-icons/react';
import { api, type Track } from '../lib/api.ts';
import { audioData, clipSeconds, clipStart, fetchClip, postcardFile } from '../lib/music-postcard.ts';
import { fmtTime } from '../lib/format.ts';
import { controller } from '../store/app.ts';
import { useT } from '../i18n/index.ts';
import { Modal } from './common.tsx';
import paperCss from './postcard-paper.css?inline';
import './postcard-paper.css';
import './MusicPostcard.css';

const papers = ['ivory', 'night', 'rose'] as const;
type Line = { text: string; time?: number };

function useArtwork(src: string | null) {
  const [image, setImage] = useState<string | null | undefined>(src ? undefined : null);
  useEffect(() => {
    if (!src) { setImage(null); return; }
    setImage(undefined);
    const cover = new Image();
    const timeout = setTimeout(() => setImage(null), 8000);
    cover.onerror = () => { clearTimeout(timeout); setImage(null); };
    cover.crossOrigin = 'anonymous';
    cover.referrerPolicy = 'no-referrer';
    cover.onload = () => {
      clearTimeout(timeout);
      const canvas = document.createElement('canvas');
      const side = Math.min(cover.naturalWidth, cover.naturalHeight);
      canvas.width = canvas.height = Math.min(720, side);
      canvas.getContext('2d')?.drawImage(cover, (cover.naturalWidth-side)/2, (cover.naturalHeight-side)/2, side, side, 0, 0, canvas.width, canvas.height);
      setImage(canvas.toDataURL('image/jpeg', 0.9));
    };
    cover.src = src;
    return () => { clearTimeout(timeout); cover.onload = cover.onerror = null; };
  }, [src]);
  return image;
}

export function MusicPostcard({ track, onClose }: { track: Track; onClose: () => void }) {
  const { tr, language } = useT();
  const cover = useArtwork(track.coverUrl || track.remoteCoverUrl || null);
  const [start, setStart] = useState(() => clipStart(track.duration, controller.currentEntry?.trackId === track.id ? Math.floor(controller.state.position) : 0));
  const [paper, setPaper] = useState<typeof papers[number]>('ivory');
  const [quote, setQuote] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<Line[]>();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState('');
  const artwork = useRef<HTMLElement>(null);
  const lyricsRequest = useRef<AbortController | null>(null);
  const clip = useRef<{ abort: AbortController; audio?: HTMLAudioElement } | null>(null);
  const end = Math.min(track.duration || clipSeconds, start + clipSeconds);
  const range = fmtTime(start) + ' – ' + fmtTime(end);
  const labels = [tr('Бумага', 'Ivory'), tr('Ночь', 'Midnight'), tr('Роза', 'Rose')];

  useEffect(() => () => { lyricsRequest.current?.abort(); }, []);
  useEffect(() => {
    const current: NonNullable<typeof clip.current> = { abort: new AbortController() };
    clip.current = current;
    setBusy(false);
    setPlaying(false);
    setError('');
    return () => {
      current.abort.abort();
      current.audio?.pause();
    };
  }, [track.id, start]);

  async function loadLyrics() {
    const request = new AbortController();
    lyricsRequest.current = request;
    setLoading(true);
    try {
      const lyrics = await api.lyrics(track.id, false, request.signal);
      const synced = lyrics.lines.length ? lyrics.lines : lyrics.wordLines;
      const options = synced?.length
        ? synced.map(line => ({ text: line.text, time: Math.max(0, line.t - (lyrics.offsetMs ?? 0) / 1000) }))
        : lyrics.plain.split(/\r?\n/).map(text => ({ text }));
      if (!request.signal.aborted) setLines(options.filter(line => line.text.trim()));
    } catch { if (!request.signal.aborted) setLines([]); }
    finally { if (!request.signal.aborted) setLoading(false); }
  }

  async function useClip(save: boolean) {
    const current = clip.current;
    if (!current || busy) return;
    const { signal } = current.abort;
    setError('');
    setBusy(true);
    try {
      if (!current.audio) {
        const src = await audioData(await fetchClip(track.id, start, signal));
        if (signal.aborted) return;
        current.audio = new Audio(src);
        current.audio.onended = () => { if (!signal.aborted) setPlaying(false); };
      }
      const audio = current.audio;
      if (save && artwork.current) {
        const html = postcardFile(artwork.current.outerHTML, paperCss, audio.src, track.sourceUrl, language === 'en');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
        a.download = 'MORA - ' + track.title.replace(/[<>:"/\\|?*]/g, '_').slice(0, 80) + '.html';
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      } else if (playing) {
        audio.pause();
        setPlaying(false);
      } else {
        if (['playing', 'loading', 'buffering'].includes(controller.state.status)) controller.pause();
        audio.volume = controller.state.volume;
        audio.muted = controller.state.muted;
        audio.currentTime = 0;
        await audio.play();
        if (!signal.aborted) setPlaying(true);
      }
    } catch {
      if (!signal.aborted) setError(tr('Не удалось подготовить звук. Попробуйте ещё раз.', 'Could not prepare audio. Please try again.'));
    } finally { if (!signal.aborted) setBusy(false); }
  }

  return <Modal title={tr('Музыкальная открытка', 'Music postcard')} className="music-postcard" onClose={onClose}
    actions={<>
      <button className="btn btn-ghost" onClick={onClose}>{tr('Закрыть', 'Close')}</button>
      <button className="btn btn-primary" disabled={busy || cover === undefined} onClick={() => void useClip(true)}>
        <DownloadSimple size={18} /> {busy ? tr('Готовим звук…', 'Preparing…') : cover === undefined ? tr('Загрузка…', 'Loading…') : tr('Сохранить', 'Save')}
      </button>
    </>}>
    <div className="mp-editor">
      <article ref={artwork} className={'mp-paper mp-' + paper}>
        <div className="mp-postmark"><b>MORA</b><span>{range}</span></div>
        <div className="mp-sleeve">{cover ? <img alt="" src={cover} /> : <span>{track.artist.slice(0, 1)}</span>}</div>
        <div className="mp-title">{track.title}</div>
        <div className="mp-artist">{track.artist}</div>
        {quote.trim() && <div className="mp-quote">«{quote.trim()}»</div>}
        {note.trim() && <div className="mp-message">{note.trim()}</div>}
      </article>
      <div className="mp-fields">
        <div className="mp-row">{tr('Оформление', 'Paper')}
          <div className="mp-swatches">{papers.map((p, i) => <button key={p} className={'mp-' + p} aria-label={labels[i]}
            aria-pressed={p === paper} title={labels[i]} onClick={() => setPaper(p)}>{p === paper && <Check size={18} />}</button>)}</div>
        </div>
        <div>
          <div className="mp-row"><button className="btn btn-ghost" disabled={busy} onClick={() => void useClip(false)}>
            {playing ? <Stop weight="fill" /> : <Play weight="fill" />}{playing ? tr('Стоп', 'Stop') : tr('Послушать', 'Preview')}
          </button><span>{range}</span></div>
          <input type="range" min={0} max={Math.max(0, track.duration - clipSeconds)} step="any" value={start}
            disabled={track.duration <= clipSeconds} aria-label={tr('Начало фрагмента', 'Clip start')} aria-valuetext={fmtTime(start)}
            onChange={e => setStart(clipStart(track.duration, Math.round(+e.target.value * 10) / 10))} />
        </div>
        <div>
          <div className="mp-row"><label htmlFor="mp-line">{tr('Строка', 'Lyric')}</label>
            {!lines && <button className="mp-load" disabled={loading} onClick={() => void loadLyrics()}>
              {loading ? '…' : tr('Выбрать из текста', 'Choose from lyrics')}</button>}</div>
          {lines && (lines.length ? <select aria-label={tr('Строки песни', 'Lyrics')} value="" onChange={e => {
            const line = lines[Number(e.target.value)];
            setQuote(line.text.slice(0, 120));
            if (line.time !== undefined) setStart(clipStart(track.duration, line.time));
          }}><option disabled value="">{tr('Выбрать строку', 'Choose a line')}</option>
            {lines.map((l, i) => <option value={i} key={i}>{l.time !== undefined ? fmtTime(l.time) + ' · ' : ''}{l.text}</option>)}</select>
            : <small>{tr('Текст недоступен. Впишите строку сами.', 'Lyrics unavailable. Type your own line.')}</small>)}
          <input id="mp-line" maxLength={120} value={quote} onChange={e => setQuote(e.target.value)} placeholder={tr('Любимая строчка', 'A favorite lyric')} />
        </div>
        <label>{tr('Послание', 'Message')}<textarea rows={3} maxLength={220} value={note} onChange={e => setNote(e.target.value)}
          placeholder={tr('Слушаю и думаю о тебе…', 'Thinking of you…')} /></label>
        <small>{tr('HTML со звуком. Открывается в браузере без интернета.', 'HTML with sound. Opens offline in a browser.')}</small>
        {error && <span role="alert">{error}</span>}
      </div>
    </div>
  </Modal>;
}
