import { useEffect, useRef, useState } from 'react';
import { BookOpen, CaretLeft, CaretRight, Images, Play, Trash, X } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { fmtTime, fmtTotal, tracksWord } from '../lib/format.ts';
import {
  albumBookletScans, bookletScanTypes, buildBookletPages, maxBookletScanBytes, maxBookletScans,
  type BookletPage, type BookletScan, type BookletTrack,
} from '../lib/album-booklet.ts';
import { Cover, Modal } from './common.tsx';
import './AlbumBooklet.css';

interface AlbumBookletProps {
  albumKey: string;
  title: string;
  artist: string;
  cover: string | null;
  year?: number | null;
  edition?: string;
  description?: string | null;
  descriptionSource?: string;
  tracks: BookletTrack[];
  currentId?: string;
  onPlay: (index: number) => void;
}

const narrowScreen = '(max-width: 700px)';

export function AlbumBooklet(props: AlbumBookletProps) {
  const { tr } = useT();
  const [openedAlbum, setOpenedAlbum] = useState<string>();
  const open = openedAlbum === props.albumKey;
  return <>
    <button type="button" className="btn btn-ghost" aria-haspopup="dialog"
      onClick={() => setOpenedAlbum(props.albumKey)}>
      <BookOpen size={19} aria-hidden />{tr('Буклет', 'Booklet')}
    </button>
    {open && <BookletReader key={props.albumKey} {...props} onClose={() => setOpenedAlbum(undefined)} />}
  </>;
}

function BookletReader({ onClose, ...album }: AlbumBookletProps & { onClose: () => void }) {
  const { tr } = useT();
  const [page, setPage] = useState(0);
  const [singlePage, setSinglePage] = useState(() => matchMedia(narrowScreen).matches);
  const [scans, setScans] = useState<BookletScan[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  const spreadRef = useRef<HTMLDivElement>(null);
  const nextButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const query = matchMedia(narrowScreen);
    const change = () => setSinglePage(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);

  useEffect(() => {
    let active = true;
    void albumBookletScans(album.albumKey).then(
      stored => { if (active) setScans(stored); },
      () => { if (active) setError(tr('Не удалось загрузить сканы с этого устройства.', 'Could not load scans from this device.')); },
    ).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [album.albumKey, tr]);

  const pages = buildBookletPages(album.tracks, album.description, scans);
  const step = singlePage ? 1 : 2;
  const first = Math.floor(Math.min(page, pages.length - 1) / step) * step;
  const last = Math.min(first + step, pages.length);
  const goTo = (index: number) => {
    setPage(Math.max(0, Math.min(index, pages.length - 1)));
    if (spreadRef.current) spreadRef.current.scrollTop = 0;
  };
  const save = async (update: (stored: BookletScan[]) => BookletScan[], reveal = false) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await albumBookletScans(album.albumKey, update);
      setScans(next);
      if (reveal || next.length < scans.length) nextButtonRef.current?.focus({ preventScroll: true });
      if (reveal) {
        setPage(pages.length - scans.length + next.length - 1);
        if (spreadRef.current) spreadRef.current.scrollTop = 0;
      }
    } catch (reason) {
      setError(reason instanceof RangeError
        ? tr(`В буклете может быть до ${maxBookletScans} сканов.`, `A booklet can hold up to ${maxBookletScans} scans.`)
        : tr('Не удалось сохранить сканы на этом устройстве.', 'Could not save scans on this device.'));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const addScans = (files: File[]) => {
    if (!files.length) return;
    if (files.some(file => !bookletScanTypes.includes(file.type) || !file.size || file.size > maxBookletScanBytes)) {
      setError(tr('Выберите изображения JPEG, PNG или WebP до 20 МБ каждое.', 'Choose JPEG, PNG or WebP images up to 20 MB each.'));
      return;
    }
    const additions = files.map(file => ({ id: crypto.randomUUID(), name: file.name, image: file }));
    void save(stored => [...stored, ...additions], true);
  };

  const moveScan = (id: string, offset: number) => void save(stored => {
    const index = stored.findIndex(scan => scan.id === id);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= stored.length) return stored;
    const reordered = [...stored];
    [reordered[index], reordered[target]] = [reordered[target]!, reordered[index]!];
    return reordered;
  });

  return <Modal title={tr('Буклет альбома', 'Album booklet')} className="album-booklet" onClose={onClose}>
    <div className="album-booklet-layout" onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target as HTMLElement;
      if (target.closest('input, textarea, select, [contenteditable]')) return;
      const destination = { ArrowLeft: first - step, ArrowRight: first + step, Home: 0, End: pages.length - 1 }[event.key];
      if (destination === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      goTo(destination);
    }}>
      <div className="album-booklet-toolbar">
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => inputRef.current?.click()}>
          <Images size={18} aria-hidden />{tr('Добавить сканы', 'Add scans')}
        </button>
        <input ref={inputRef} type="file" accept={bookletScanTypes.join(',')} multiple hidden
          onChange={event => { addScans(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
        <button type="button" className="btn btn-ghost album-booklet-icon" onClick={onClose} aria-label={tr('Закрыть буклет', 'Close booklet')}>
          <X size={20} aria-hidden />
        </button>
      </div>
      {error && <p className="album-booklet-error" role="alert">{error}</p>}
      <div className="album-booklet-spread" ref={spreadRef}>
        {pages.slice(first, last).map((current, position) => <section key={current.kind === 'scan' ? current.scan.id : first + position}
          className={`album-booklet-leaf album-booklet-${current.kind}`}
          aria-label={tr(`Страница ${first + position + 1}`, `Page ${first + position + 1}`)}>
          <BookletLeaf page={current} album={album} scanControls={current.kind === 'scan' && <div className="album-booklet-scan-actions">
            <button type="button" className="btn btn-ghost album-booklet-icon"
              disabled={busy || current.scan.id === scans[0]?.id}
              onClick={() => moveScan(current.scan.id, -1)} aria-label={tr('Переместить скан раньше', 'Move scan earlier')}>
              <CaretLeft size={17} aria-hidden />
            </button>
            <button type="button" className="btn btn-ghost album-booklet-icon"
              disabled={busy || current.scan.id === scans.at(-1)?.id}
              onClick={() => moveScan(current.scan.id, 1)} aria-label={tr('Переместить скан позже', 'Move scan later')}>
              <CaretRight size={17} aria-hidden />
            </button>
            <button type="button" className="btn btn-ghost album-booklet-icon" disabled={busy}
              onClick={() => void save(stored => stored.filter(scan => scan.id !== current.scan.id))}
              aria-label={tr('Удалить скан из буклета', 'Remove scan from booklet')}>
              <Trash size={17} aria-hidden />
            </button>
          </div>} />
        </section>)}
      </div>
      <nav className="album-booklet-pagination" aria-label={tr('Страницы буклета', 'Booklet pages')}>
        <button type="button" className="btn btn-ghost" aria-disabled={first === 0} onClick={() => first > 0 && goTo(first - step)}>
          <CaretLeft size={17} aria-hidden />{tr('Назад', 'Previous')}
        </button>
        <span aria-live="polite" aria-atomic="true">{first + 1 === last ? last : `${first + 1}–${last}`} / {pages.length}</span>
        <button ref={nextButtonRef} type="button" className="btn btn-ghost" aria-disabled={last === pages.length} onClick={() => last < pages.length && goTo(last)}>
          {tr('Далее', 'Next')}<CaretRight size={17} aria-hidden />
        </button>
      </nav>
    </div>
  </Modal>;
}

function BookletLeaf({ page, album, scanControls }: { page: BookletPage; album: AlbumBookletProps; scanControls: React.ReactNode }) {
  const { tr } = useT();
  switch (page.kind) {
    case 'cover': return <>
      {album.cover && <Cover className="album-booklet-art" url={album.cover} seed={album.title} />}
      <div className="album-booklet-cover-copy">
        {album.edition && <p className="album-booklet-kicker">{album.edition}</p>}
        <h3>{album.title}</h3>
        <p>{album.artist}</p>
        <p className="album-booklet-meta">{[album.year, tracksWord(album.tracks.length),
          fmtTotal(album.tracks.reduce((total, track) => total + track.duration, 0))].filter(Boolean).join(' · ')}</p>
      </div>
    </>;
    case 'tracks': {
      const longest = Math.max(1, ...album.tracks.map(track => track.duration));
      return <>
        <h3>{page.disc == null ? tr('Композиции', 'Tracks') : tr(`Диск ${page.disc}`, `Disc ${page.disc}`)}</h3>
        <ol>
          {page.tracks.map(({ track, index }) => <li key={index}>
            <button type="button" disabled={!track.playable} onClick={() => album.onPlay(index)}
              aria-current={album.currentId === track.id ? 'true' : undefined}
              aria-label={track.playable ? tr(`Воспроизвести ${track.title}`, `Play ${track.title}`) : track.title}>
              <span className="album-booklet-track-no">{track.number ?? index + 1}</span>
              <span className="album-booklet-track-copy">
                <strong>{track.title}</strong>
                <small>{track.artist}</small>
                <span className="album-booklet-duration-bar" style={{ width: `${100 * track.duration / longest}%` }} aria-hidden />
              </span>
              <span className="album-booklet-time">{fmtTime(track.duration)}</span>
              <Play size={14} weight={album.currentId === track.id ? 'fill' : 'regular'} aria-hidden />
            </button>
          </li>)}
        </ol>
      </>;
    }
    case 'description': return <>
      <h3>{tr('Об альбоме', 'About the album')}</h3>
      <p className="album-booklet-description-copy">{page.text}</p>
      {album.descriptionSource && <p className="album-booklet-meta">{album.descriptionSource}</p>}
    </>;
    case 'scan': return <>
      <BookletScanImage scan={page.scan} />
      {scanControls}
    </>;
  }
}

function BookletScanImage({ scan }: { scan: BookletScan }) {
  const { tr } = useT();
  const [image, setImage] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const url = URL.createObjectURL(scan.image);
    setImage(url);
    return () => URL.revokeObjectURL(url);
  }, [scan.image]);
  return <figure>
    {image && !failed && <img src={image} alt={tr(`Скан страницы: ${scan.name}`, `Scanned page: ${scan.name}`)} onError={() => setFailed(true)} />}
    {failed && <p role="status">{tr('Не удалось открыть изображение.', 'Could not open this image.')}</p>}
    <figcaption>{scan.name}</figcaption>
  </figure>;
}
