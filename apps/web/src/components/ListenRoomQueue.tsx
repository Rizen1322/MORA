import { useEffect, useMemo, useState } from 'react';
import { ArrowUp, MagnifyingGlass, MusicNote, Play, Playlist, Plus, Shuffle, Trash } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { api, type ListenRoomNextTrack, type ListenRoomQueueItem, type PublicSource } from '../lib/api.ts';
import { desktop } from '../lib/desktop.ts';
import { normalizeRoomSearch, resolveLocalRoomCover, roomTrackFromLibrary, roomTrackFromPublic, roomTrackLink, type RoomTrack, type RoomTrackLink } from '../lib/room-client.ts';
import { useApp } from '../store/app.ts';
import { isYandexConnected } from '../lib/yandex-connection.ts';
import { Cover } from './common.tsx';
import '../styles/listen-room.css';

type Source = 'all' | 'library' | 'yandex' | PublicSource;
type SearchHit = RoomTrack & { coverUrl: string | null };
const LIMIT = 12;
const publicSources = { ytmusic: 'YouTube Music', youtube: 'YouTube', soundcloud: 'SoundCloud' } as const;

export function ListenRoomQueue({
  queue,
  upcoming = [],
  busy,
  canPlay,
  isHost = false,
  memberId,
  startingQueue,
  onAdd,
  onAddLink,
  onPlay,
  onAddCurrent,
  onRemove,
  onPromote,
  onShuffle,
  onClear,
  canControlQueue = false,
}: {
  queue: ListenRoomQueueItem[];
  upcoming?: ListenRoomNextTrack[];
  busy: boolean;
  canPlay: boolean;
  isHost?: boolean;
  memberId?: string;
  startingQueue: boolean;
  onAdd: (track: RoomTrack) => void;
  onAddLink: (link: RoomTrackLink) => void;
  onPlay: (index: number) => void;
  onAddCurrent?: () => void;
  onRemove?: (itemId: string) => void;
  onPromote?: (itemId: string) => void;
  onShuffle?: () => void;
  onClear?: () => void;
  canControlQueue?: boolean;
}) {
  const { tr } = useT();
  const order = useApp((s) => s.order);
  const tracks = useApp((s) => s.tracks);
  const yandex = useApp(isYandexConnected);
  const [query, setQuery] = useState('');
  const [selectedSource, setSource] = useState<Source>('all');
  const showYandex = !desktop || yandex;
  const source = selectedSource === 'yandex' && !showYandex ? 'all' : selectedSource;
  const [remote, setRemote] = useState<{ key: string; hits: SearchHit[]; error: boolean }>();
  const search = query.trim();
  const link = useMemo(() => roomTrackLink(search), [search]);
  const key = `${source}:${search}`;
  const canSearch = (link?.provider ?? source) !== 'yandex' || yandex;

  const local = useMemo(() => {
    if ((source !== 'library' && source !== 'all') || link) return [];
    const words = normalizeRoomSearch(search).split(' ').filter(Boolean);
    const hits: SearchHit[] = [];
    for (const id of order) {
      const track = tracks.get(id);
      if (!track || track.status !== 'ok') continue;
      const text = normalizeRoomSearch(`${track.title} ${track.artist} ${track.album}`);
      if (words.length && !words.every((word) => text.includes(word))) continue;
      hits.push({ ...roomTrackFromLibrary(track), coverUrl: track.coverUrl });
      if (hits.length >= (source === 'all' ? 6 : LIMIT)) break;
    }
    return hits;
  }, [order, search, source, tracks, link]);

  useEffect(() => {
    if (source === 'library' || search.length < 2 || !canSearch || link) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      const remoteSource: PublicSource = source === 'all' ? 'ytmusic' : (source as PublicSource);
      const pending: Promise<SearchHit[]> = source === 'yandex'
        ? api.catalogSearch(search, 'track', 0, abort.signal).then(({ tracks }) => tracks.filter((item) => item.playable).slice(0, LIMIT).map((item) => ({
          trackId: item.libraryTrackId ?? `yandex:${item.externalId}`,
          title: item.title, artist: item.artist, source: 'yandex', externalId: item.externalId, coverUrl: item.coverUrl,
        })))
        : api.publicSearch(remoteSource, search, abort.signal).then(({ items }) => items.filter((item) => item.playable).slice(0, LIMIT).map((item) => ({
          ...roomTrackFromPublic(item), coverUrl: item.coverUrl,
        })));
      void pending.then((hits) => {
        if (abort.signal.aborted) return;
        setRemote({ key, error: false, hits });
      }).catch(() => {
        if (!abort.signal.aborted) setRemote({ key, hits: [], error: true });
      });
    }, 300);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [canSearch, key, search, source, link]);

  const remoteMatch = remote?.key === key ? remote : undefined;
  const hits = useMemo(() => {
    if (source === 'library') return local;
    const remoteHits = canSearch && search.length >= 2 ? remoteMatch?.hits ?? [] : [];
    if (source !== 'all') return remoteHits;
    const seen = new Set(local.map((h) => `${h.title.toLowerCase()}|${h.artist.toLowerCase()}`));
    return [...local, ...remoteHits.filter((h) => !seen.has(`${h.title.toLowerCase()}|${h.artist.toLowerCase()}`))].slice(0, LIMIT);
  }, [canSearch, local, remoteMatch?.hits, search.length, source]);

  const message = !canSearch ? tr('Подключите Яндекс Музыку в разделе «Источники».', 'Connect Yandex Music under Sources.')
    : source !== 'library' && search.length < 2 && local.length === 0 ? tr('Введите минимум 2 символа для поиска треков.', 'Type at least 2 characters to search tracks.')
    : source !== 'library' && search.length >= 2 && !remoteMatch && local.length === 0 ? tr('Ищем треки…', 'Searching for tracks…')
    : remoteMatch?.error && local.length === 0 ? tr('Поиск недоступен. Попробуйте ещё раз.', 'Search is unavailable. Try again.')
    : tr('Треки не найдены.', 'No tracks found.');
  const playLabel = tr('Играть очередь', 'Play queue');

  return (
    <section className="listen-room-queue" aria-label={tr('Очередь комнаты', 'Room queue')}>
      <header className="listen-room-queue-head">
        <div className="listen-room-queue-title">
          <Playlist size={19} weight="duotone" />
          <h3>{tr('Очередь комнаты', 'Room queue')}</h3>
          <span className="room-count-pill">{queue.length}</span>
        </div>
        <div className="listen-room-actions">
          {onAddCurrent && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onAddCurrent}>
              <Plus size={15} /> {tr('Текущий трек', 'Current track')}
            </button>
          )}
          {canPlay && queue.length > 0 && (
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || startingQueue} onClick={() => onPlay(0)}>
              <Play size={14} weight="fill" /> {playLabel}
            </button>
          )}
          {canControlQueue && queue.length > 1 && onShuffle && (
            <button type="button" className="room-tool-btn" disabled={busy} onClick={onShuffle} title={tr('Перемешать очередь', 'Shuffle queue')} aria-label={tr('Перемешать очередь', 'Shuffle queue')}>
              <Shuffle size={15} />
            </button>
          )}
          {isHost && queue.length > 0 && onClear && (
            <button type="button" className="room-tool-btn" disabled={busy} onClick={onClear} title={tr('Очистить очередь', 'Clear queue')} aria-label={tr('Очистить очередь', 'Clear queue')}>
              <Trash size={15} />
            </button>
          )}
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
            <MagnifyingGlass size={16} />
            <input
              type="search"
              aria-label={tr('Найти трек для комнаты', 'Find a track for the room')}
              placeholder={tr('Трек, артист или ссылка', 'Track, artist or link')}
              value={query}
              onChange={(event) => {
                const next = event.target.value;
                setQuery(next);
                const nextLink = roomTrackLink(next);
                if (nextLink) setSource(nextLink.provider);
              }}
            />
          </form>
          <div className="listen-room-sources" role="tablist" aria-label={tr('Источник поиска', 'Search source')}>
            <button type="button" className="room-source-tab" aria-pressed={source === 'all'} onClick={() => setSource('all')}>{tr('Везде', 'All')}</button>
            <button type="button" className="room-source-tab" aria-pressed={source === 'library'} onClick={() => setSource('library')}>{tr('Медиатека', 'Library')}</button>
            {showYandex && <button type="button" className="room-source-tab" aria-pressed={source === 'yandex'} onClick={() => setSource('yandex')}>{tr('Яндекс', 'Yandex')}</button>}
            {Object.entries(publicSources).map(([id, label]) => (
              <button key={id} type="button" className="room-source-tab" aria-pressed={source === id} onClick={() => setSource(id as PublicSource)}>{label}</button>
            ))}
          </div>
          {link && canSearch ? (
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onAddLink(link)}>
              <Plus size={15} /> {tr('Добавить по ссылке', 'Add from link')}
            </button>
          ) : hits.length ? (
            <ul className="listen-room-tracks">
              {hits.map((track) => (
                <li key={track.trackId} className="listen-room-track">
                  <Cover url={track.coverUrl} seed={track.trackId} size={40} />
                  <div className="listen-room-track-text">
                    <strong title={track.title}>{track.title}</strong>
                    <span>{track.artist}</span>
                  </div>
                  <div className="listen-room-track-btns">
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={busy}
                      aria-label={tr(`Добавить «${track.title}»`, `Add “${track.title}”`)}
                      title={tr('Добавить в очередь', 'Add to queue')}
                      onClick={() => onAdd(track)}
                    >
                      <Plus size={17} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="listen-room-message" role="status">{message}</p>
          )}
        </div>

        <div className="listen-room-upcoming">
          {queue.length ? (
            <ol className="listen-room-tracks" aria-label={tr('Треки в очереди', 'Queued tracks')}>
              {queue.map((track, index) => {
                const canRemove = !!onRemove && (isHost || (memberId && (!track.addedById || track.addedById === memberId)));
                return (
                  <li key={track.id} className="listen-room-track">
                    <Cover url={resolveLocalRoomCover(track, tracks)} seed={track.trackId} size={40} />
                    <div className="listen-room-track-text">
                      <strong title={track.title}>{track.title}</strong>
                      <span>{[track.artist, track.addedBy, track.source === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music')
                        : track.source === 'youtube' || track.source === 'soundcloud' ? publicSources[track.source] : ''].filter(Boolean).join(' · ')}</span>
                    </div>
                    <div className="listen-room-track-btns is-reveal">
                      {canPlay && (
                        <button type="button" className="icon-btn" disabled={busy || startingQueue}
                          aria-label={tr(`Играть с «${track.title}»`, `Play from “${track.title}”`)} onClick={() => onPlay(index)}>
                          <Play size={15} weight="fill" />
                        </button>
                      )}
                      {canControlQueue && index > 0 && onPromote && (
                        <button type="button" className="icon-btn" disabled={busy}
                          aria-label={tr(`Поставить «${track.title}» следующим`, `Play "${track.title}" next`)} title={tr('Следующим в очереди', 'Play next in queue')}
                          onClick={() => onPromote(track.id)}>
                          <ArrowUp size={15} />
                        </button>
                      )}
                      {canRemove && (
                        <button type="button" className="icon-btn" disabled={busy}
                          aria-label={tr(`Удалить «${track.title}»`, `Remove “${track.title}”`)} title={tr('Удалить из очереди', 'Remove from queue')}
                          onClick={() => onRemove(track.id)}>
                          <Trash size={15} />
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          ) : upcoming.length ? (
            <div className="listen-room-live-upcoming">
              <div className="listen-room-live-upcoming-head">{tr('Далее в эфире (волна хоста)', 'Up next on air (host wave)')}</div>
              <ol className="listen-room-tracks" aria-label={tr('Следующие треки волны', 'Upcoming wave tracks')}>
                {upcoming.map((track, idx) => (
                  <li key={`${track.title}-${track.artist}-${idx}`} className="listen-room-track is-live-preview">
                    <Cover url={resolveLocalRoomCover(track, tracks)} seed={`${track.title}-${track.artist}`} size={40} />
                    <div className="listen-room-track-text">
                      <strong title={track.title}>{track.title}</strong>
                      <span>{[track.artist, track.source === 'yandex' ? tr('Яндекс Музыка', 'Yandex Music')
                        : track.source === 'youtube' || track.source === 'soundcloud' ? publicSources[track.source] : ''].filter(Boolean).join(' · ')}</span>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          ) : (
            <div className="listen-room-empty">
              <MusicNote size={24} weight="duotone" />
              <p>{tr('Очередь пока пуста', 'The queue is empty')}</p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
