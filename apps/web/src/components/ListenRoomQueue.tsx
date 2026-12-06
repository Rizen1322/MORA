import { useEffect, useMemo, useState } from 'react';
import { MagnifyingGlass, MusicNote, Play, Playlist, Plus } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { api, type ListenRoomQueueItem, type PublicSource } from '../lib/api.ts';
import { normalizeRoomSearch, roomTrackFromLibrary, roomTrackFromPublic, roomTrackLink, type RoomTrack, type RoomTrackLink } from '../lib/room-client.ts';
import { useApp } from '../store/app.ts';
import { Cover } from './common.tsx';
import '../styles/listen-room.css';

type Source = 'library' | 'yandex' | PublicSource;
type SearchHit = RoomTrack & { coverUrl: string | null };
const LIMIT = 12;
const publicSources = { ytmusic: 'YouTube Music', youtube: 'YouTube', soundcloud: 'SoundCloud' } as const;

export function ListenRoomQueue({ queue, busy, canPlay, startingQueue, onAdd, onAddLink, onPlay, onAddCurrent }: {
  queue: ListenRoomQueueItem[];
  busy: boolean;
  canPlay: boolean;
  startingQueue: boolean;
  onAdd: (track: RoomTrack) => void;
  onAddLink: (link: RoomTrackLink) => void;
  onPlay: (index: number) => void;
  onAddCurrent?: () => void;
}) {
  const { tr } = useT();
  const order = useApp((s) => s.order);
  const tracks = useApp((s) => s.tracks);
  const yandex = useApp((s) => s.providers.some((p) => p.id === 'yandex' && p.status === 'connected'));
  const [query, setQuery] = useState('');
  const [source, setSource] = useState<Source>('library');
  const [remote, setRemote] = useState<{ key: string; hits: SearchHit[]; error: boolean }>();
  const search = query.trim();
  const link = useMemo(() => roomTrackLink(search), [search]);
  const key = `${source}:${search}`;
  const canSearch = (link?.provider ?? source) !== 'yandex' || yandex;

  const local = useMemo(() => {
    if (source !== 'library' || link) return [];
    const words = normalizeRoomSearch(search).split(' ').filter(Boolean);
    const hits: SearchHit[] = [];
    for (const id of order) {
      const track = tracks.get(id);
      if (!track || track.status !== 'ok') continue;
      const text = normalizeRoomSearch(`${track.title} ${track.artist} ${track.album}`);
      if (words.length && !words.every((word) => text.includes(word))) continue;
      hits.push({ ...roomTrackFromLibrary(track), coverUrl: track.coverUrl });
      if (hits.length >= LIMIT) break;
    }
    return hits;
  }, [order, search, source, tracks, link]);

  useEffect(() => {
    if (source === 'library' || search.length < 2 || !canSearch || link) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      const pending: Promise<SearchHit[]> = source === 'yandex'
        ? api.catalogSearch(search, 'track', 0, abort.signal).then(({ tracks }) => tracks.filter((item) => item.playable).slice(0, LIMIT).map((item) => ({
          trackId: item.libraryTrackId ?? `yandex:${item.externalId}`,
          title: item.title, artist: item.artist, source: 'yandex', externalId: item.externalId, coverUrl: item.coverUrl,
        })))
        : api.publicSearch(source, search, abort.signal).then(({ items }) => items.filter((item) => item.playable).slice(0, LIMIT).map((item) => ({
          ...roomTrackFromPublic(item), coverUrl: item.coverUrl,
        })));
      void pending.then((hits) => {
        if (abort.signal.aborted) return;
        setRemote({ key, error: false, hits });
      }).catch(() => {
        if (!abort.signal.aborted) setRemote({ key, hits: [], error: true });
      });
    }, 250);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [canSearch, key, search, source, link]);

  const remoteMatch = remote?.key === key ? remote : undefined;
  const hits = source === 'library' ? local : canSearch && search.length >= 2 ? remoteMatch?.hits ?? [] : [];
  const message = !canSearch ? tr('Подключите Яндекс Музыку в разделе «Источники».', 'Connect Yandex Music under Sources.')
    : source !== 'library' && search.length < 2 ? tr('Введите хотя бы два символа.', 'Enter at least two characters.')
    : source !== 'library' && !remoteMatch ? tr('Ищем треки…', 'Searching for tracks…')
    : remoteMatch?.error ? tr('Поиск недоступен. Попробуйте ещё раз.', 'Search is unavailable. Try again.')
    : tr('Треки не найдены.', 'No tracks found.');
  const playLabel = tr('Играть очередь', 'Play queue');

  return (
    <section className="listen-room-queue" aria-label={tr('Общая очередь', 'Shared queue')}>
      <header className="listen-room-queue-head">
        <div className="listen-room-queue-title">
          <Playlist size={22} />
          <h3>{tr('Общая очередь', 'Shared queue')}</h3>
          <span className="listen-room-count">{queue.length}</span>
        </div>
        <div className="listen-room-actions">
          {onAddCurrent && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onAddCurrent}>
            <Plus size={16} /> {tr('Добавить текущий трек', 'Add current track')}
          </button>}
          {canPlay && queue.length > 0 && <button type="button" className="btn btn-primary btn-sm" disabled={busy || startingQueue} onClick={() => onPlay(0)}>
            <Play size={15} weight="fill" /> {playLabel}
          </button>}
        </div>
      </header>

      <div className="listen-room-columns">
        <div className="listen-room-picker">
          <form className="listen-room-search" role="search" onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            if (link && canSearch) onAddLink(link);
            else if (!link && hits[0]) onAdd(hits[0]);
          }}>
            <MagnifyingGlass size={18} />
            <input type="search" aria-label={tr('Найти трек для комнаты', 'Find a track for the room')} placeholder={tr('Трек, исполнитель или ссылка', 'Track, artist or link')}
              value={query} onChange={(event) => {
                const next = event.target.value;
                setQuery(next);
                const nextLink = roomTrackLink(next);
                if (nextLink) setSource(nextLink.provider);
              }} />
          </form>
          <div className="listen-room-sources" role="group" aria-label={tr('Источник поиска', 'Search source')}>
            <button type="button" className="chip" aria-pressed={source === 'library'} onClick={() => setSource('library')}>{tr('Медиатека', 'Library')}</button>
            <button type="button" className="chip" aria-pressed={source === 'yandex'} onClick={() => setSource('yandex')}>{tr('Яндекс Музыка', 'Yandex Music')}</button>
            {Object.entries(publicSources).map(([id, label]) => (
              <button key={id} type="button" className="chip" aria-pressed={source === id} onClick={() => setSource(id as PublicSource)}>{label}</button>
            ))}
          </div>
          {link && canSearch ? <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
            onClick={() => onAddLink(link)}><Plus size={16} /> {tr('Добавить по ссылке', 'Add from link')}</button>
            : hits.length ? <ul className="listen-room-tracks">
            {hits.map((track) => (
              <li key={track.trackId} className="listen-room-track">
                <Cover url={track.coverUrl} seed={track.trackId} size={36} />
                <div className="listen-room-track-text"><strong title={track.title}>{track.title}</strong><span>{track.artist}</span></div>
                <button type="button" className="icon-btn" disabled={busy}
                  aria-label={tr(`Добавить «${track.title}»`, `Add “${track.title}”`)}
                  title={tr('Добавить в очередь', 'Add to queue')} onClick={() => onAdd(track)}><Plus size={19} /></button>
              </li>
            ))}
          </ul> : <p className="listen-room-message" role="status">{message}</p>}
        </div>
        <div className="listen-room-upcoming">
          {queue.length ? <ol className="listen-room-tracks" aria-label={tr('Треки в очереди', 'Queued tracks')}>
            {queue.map((track, index) => (
              <li key={track.id} className="listen-room-track">
                <Cover url={tracks.get(track.trackId)?.coverUrl} seed={track.trackId} size={36} />
                <div className="listen-room-track-text"><strong title={track.title}>{track.title}</strong>
                  <span>{[track.artist, track.addedBy, track.source === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music')
                    : track.source === 'youtube' || track.source === 'soundcloud' ? publicSources[track.source] : ''].filter(Boolean).join(' · ')}</span>
                </div>
                {canPlay && <button type="button" className="icon-btn" disabled={busy || startingQueue}
                  aria-label={tr(`Играть с «${track.title}»`, `Play from “${track.title}”`)} onClick={() => onPlay(index)}><Play size={17} weight="fill" /></button>}
              </li>
            ))}
          </ol> : <div className="listen-room-empty"><MusicNote size={25} /><p>{tr('Очередь пока пуста', 'The queue is empty')}</p></div>}
        </div>
      </div>
    </section>
  );
}
