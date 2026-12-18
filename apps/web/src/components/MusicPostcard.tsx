import { useEffect, useRef, useState } from 'react';
import { Check, DownloadSimple, Play, Stop } from '@phosphor-icons/react';
import { api, type Track } from '../lib/api.ts';
import { audioData, clipSeconds, clipStart, fetchClip, postcardFile } from '../lib/music-postcard.ts';
import { fmtTime } from '../lib/format.ts';
import { controller } from '../store/app.ts';
import { desktop } from '../lib/desktop.ts';
import { useT } from '../i18n/index.ts';
import { Modal } from './common.tsx';
import paperCss from './postcard-paper.css?inline';
import './postcard-paper.css';
import './MusicPostcard.css';
import { postcardFrame } from '../lib/postcard-frame.ts';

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
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [video, setVideo] = useState(false);
  const artwork = useRef<HTMLElement>(null);
  const lyricsRequest = useRef<AbortController | null>(null);
  const clip = useRef<{ abort: AbortController; wav?: Blob; context?: AudioContext; source?: AudioBufferSourceNode; buffer?: AudioBuffer } | null>(null);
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
    setNotice('');
    return () => {
      current.abort.abort();
      current.source?.stop();
      void current.context?.close();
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
    if (!current || busy || saving) return;
    const { signal } = current.abort;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      if (!save && !playing) {
        // Resume on the button gesture, before any network request.
        current.context ??= new AudioContext();
        if (current.context.state === 'suspended') await current.context.resume();
        if (signal.aborted) return;
      }
      current.wav ??= await fetchClip(track.id, start, signal);
      if (signal.aborted) return;
      if (save) {
        const src = await audioData(current.wav);
        if (signal.aborted || !artwork.current) return;
        if (video && desktop?.savePostcardVideo) {
          setSaving(true);
          const frame = await postcardFrame(artwork.current, paperCss);
          if (signal.aborted) return;
          const saved = await desktop.savePostcardVideo(track.title, frame, src);
          if (saved && !signal.aborted) setNotice(tr('Видео сохранено.', 'Video saved.'));
          return;
        }
        const html = postcardFile(artwork.current.outerHTML, paperCss, src, track.sourceUrl, language === 'en');
        if (desktop?.savePostcard) {
          setSaving(true);
          const saved = await desktop.savePostcard(track.title, html);
          if (saved && !signal.aborted) setNotice(tr('Открытка сохранена.', 'Postcard saved.'));
          return;
        }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
        a.download = 'MORA - ' + track.title.replace(/[<>:"/\\|?*]/g, '_').slice(0, 80) + '.html';
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
        setNotice(tr('Проверьте загрузки браузера.', 'Check your browser downloads.'));
        return;
      }
      if (playing) {
        current.source?.stop();
        current.source = undefined;
        setPlaying(false);
      } else if (current.context) {
        const context = current.context;
        current.buffer ??= await context.decodeAudioData(await current.wav.arrayBuffer());
        if (signal.aborted) return;
        const source = context.createBufferSource();
        source.buffer = current.buffer;
        const gain = context.createGain();
        gain.gain.value = controller.state.muted ? 0 : controller.state.volume;
        source.connect(gain).connect(context.destination);
        source.onended = () => {
          source.disconnect();
          gain.disconnect();
          if (!signal.aborted && current.source === source) {
            current.source = undefined;
            setPlaying(false);
          }
        };
        if (['playing', 'loading', 'buffering'].includes(controller.state.status)) controller.pause();
        current.source = source;
        source.start();
        setPlaying(true);
      }
    } catch (reason) {
      if (signal.aborted) return;
      if (!current.wav) setError(tr('Не удалось загрузить фрагмент. Проверьте доступность трека.', 'Could not load the clip. Check track availability.'));
      else if (save) setError(typeof reason === 'string' ? reason : tr('Не удалось сохранить открытку.', 'Could not save the postcard.'));
      else setError(tr('Не удалось воспроизвести фрагмент. Открытку можно сохранить.', 'Preview failed. You can still save the postcard.'));
    } finally {
      if (save) setSaving(false);
      if (!signal.aborted) setBusy(false);
    }
  }

  return <Modal title={tr('Музыкальная открытка', 'Music postcard')} className="music-postcard" onClose={onClose}
    actions={<>
      <button className="btn btn-ghost" onClick={onClose}>{tr('Закрыть', 'Close')}</button>
      <button className="btn btn-primary" disabled={busy || saving || cover === undefined} onClick={() => void useClip(true)}>
        <DownloadSimple size={18} /> {saving ? tr('Сохранение…', 'Saving…') : busy ? tr('Готовим звук…', 'Preparing…') : cover === undefined ? tr('Загрузка…', 'Loading…') : tr('Сохранить', 'Save')}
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
        {desktop?.savePostcardVideo && <div className="mp-format" role="group" aria-label={tr('Формат файла', 'File format')}>
          <button disabled={busy} aria-pressed={!video} onClick={() => { setVideo(false); setNotice(''); }}>HTML</button>
          <button disabled={busy} aria-pressed={video} onClick={() => { setVideo(true); setNotice(''); }}>MP4</button>
        </div>}
        <small>{video ? tr('Видео 4:5 с открыткой и выбранным фрагментом трека.', '4:5 video with your postcard and selected audio.')
          : tr('HTML со звуком. Открывается в браузере без интернета.', 'HTML with sound. Opens offline in a browser.')}</small>
        {error && <span role="alert">{error}</span>}
        {notice && <span role="status">{notice}</span>}
      </div>
    </div>
  </Modal>;
}
