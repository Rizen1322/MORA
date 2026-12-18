import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ArrowLeft, ArrowSquareOut, BookmarkSimple, Check, Clock, Heart, ListPlus, MagnifyingGlass, Play, Plus, Shuffle, SpinnerGap, ThumbsDown } from '@phosphor-icons/react';
import type { CatalogAlbum, CatalogAlbumPage as AlbumData, CatalogArtist, CatalogArtistPage as ArtistData, CatalogArtistRef, CatalogSearchResult, CatalogSearchType, CatalogTrack } from '@automix/core';
import { api } from '../lib/api.ts';
import { fmtTime, fmtTotal, tracksWord } from '../lib/format.ts';
import { catalogAlbumHref, catalogArtistHref, go, searchHref, useRoute } from '../lib/router.ts';
import { controller, useApp } from '../store/app.ts';
import { catalogPlayer, useCatalogPlayback } from '../store/catalog.ts';
import { SearchControls, SearchEmpty } from '../components/SearchControls.tsx';
import { Cover } from '../components/common.tsx';
import { AlbumBooklet } from '../components/AlbumBooklet.tsx';
import { catalogBookletKey } from '../lib/album-booklet.ts';
import { TrackList, react } from '../components/TrackList.tsx';
import type { ReactionSync } from '../lib/api.ts';
import { create } from 'zustand';
import type { PlayContext } from '../audio/controller.ts';
import { Radio } from '@phosphor-icons/react';
import { LikeAllButton, likeLibraryTrack } from '../components/LikeAll.tsx';
import { startArtistRadio } from '../lib/radio.ts';
import { useCatalogResource, type CatalogCacheEntry } from '../lib/catalog-resource.ts';
import { tr, useT } from '../i18n/index.ts';
import { TrackActionsMenu, useRecentSearches } from './Search.tsx';
import { roomTrackFromCatalog } from '../lib/room-client.ts';
import { useOptionalListenRoom } from '../components/ListenRoomProvider.tsx';
import { useRoomStore } from '../store/room.ts';
import '../styles/catalog.css';

const SAVED_KEY = 'automix.catalog.artists';
const useReactions = create<{ values: Record<string, { value: number; sync?: ReactionSync }> }>(() => ({ values: {} }));
const reactionRevisions = new Map<string, number>();
const reactionsInFlight = new Set<string>();
// Background retries on the server end with a library event; pick up their final status for unimported songs.
async function refreshReactionSync() {
  const waiting = Object.entries(useReactions.getState().values).filter(([id, r]) => !reactionsInFlight.has(id) && (r.sync?.status === 'pending' || r.sync?.status === 'error'));
  if (!waiting.length) return;
  try {
    const items = new Map((await api.reactionSync()).items.map((item) => [item.externalId, item]));
    useReactions.setState((s) => {
      const values = { ...s.values };
      for (const [id] of waiting) { const item = items.get(id); if (item && !reactionsInFlight.has(id)) values[id] = { value: item.value, sync: item.sync }; }
      return { values };
    });
  } catch { /* next library event retries */ }
}
useApp.subscribe((s, prev) => { if (s.tracks !== prev.tracks) void refreshReactionSync(); });
async function catalogReact(track: CatalogTrack, value: number) {
  const known = catalogPlayer.known(track), local = known ? useApp.getState().tracks.get(known) : undefined;
  if (local) { await react(local, value); return; }
  const previous = useReactions.getState().values[track.externalId];
  const revision = (reactionRevisions.get(track.externalId) ?? 0) + 1;
  reactionRevisions.set(track.externalId, revision);
  const update = (next: { value: number; sync?: ReactionSync }) => useReactions.setState((s) => ({ values: { ...s.values, [track.externalId]: next } }));
  update({ value, sync: { status: 'pending' } });
  reactionsInFlight.add(track.externalId);
  try {
    const result = await api.catalogReact(track.externalId, value);
    if (reactionRevisions.get(track.externalId) !== revision) return;
    update(result);
    if (result.sync?.status === 'error' || result.sync?.status === 'pending') useApp.getState().toast(result.sync.error ?? tr('Реакция сохранена. Отправка в Яндекс продолжится автоматически.', 'Reaction saved. Sending to Yandex will continue automatically.'), result.sync.status === 'error' ? 'error' : 'info');
  } catch (e) {
    if (reactionRevisions.get(track.externalId) !== revision) return;
    update(previous ?? { value: track.reaction ?? 0 }); useApp.getState().toast((e as Error).message, 'error');
  } finally {
    if (reactionRevisions.get(track.externalId) === revision) reactionsInFlight.delete(track.externalId);
  }
}
/** "Like all" on a catalog page: imported songs keep their library reaction, the rest are liked in the catalog. */
function CatalogLikeAll({ tracks }: { tracks: CatalogTrack[] }) {
  const library = useApp((s) => s.tracks);
  const reactions = useReactions((s) => s.values);
  const local = (track: CatalogTrack) => { const known = catalogPlayer.known(track); return known ? library.get(known) : undefined; };
  const like = async (track: CatalogTrack) => {
    const t = local(track);
    if (t) { await likeLibraryTrack(t); return; }
    const result = await api.catalogReact(track.externalId, 1);
    reactionRevisions.set(track.externalId, (reactionRevisions.get(track.externalId) ?? 0) + 1);
    useReactions.setState((s) => ({ values: { ...s.values, [track.externalId]: result } }));
  };
  return <LikeAllButton items={tracks} reaction={(track) => local(track)?.reaction ?? reactions[track.externalId]?.value ?? track.reaction ?? 0} like={like} />;
}
function stored<T>(key: string): T[] { try { const v = JSON.parse(localStorage.getItem(key) ?? '[]'); return Array.isArray(v) ? v.slice(0, 24) : []; } catch { return []; } }
function persist(key: string, value: unknown): void { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private browsing/full storage */ } }
function unique<T>(items: T[], id: (item: T) => string): T[] { return [...new Map(items.map((item) => [id(item), item])).values()]; }
function albumKind(type: string): string { return type === 'single' ? tr('Сингл', 'Single') : type === 'compilation' ? tr('Сборник', 'Compilation') : tr('Альбом', 'Album'); }
function shuffled<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [result[i], result[j]] = [result[j], result[i]]; }
  return result;
}

const searchCache = new Map<string, CatalogCacheEntry<CatalogSearchResult>>();
const artistCache = new Map<string, CatalogCacheEntry<ArtistData>>();
const albumCache = new Map<string, CatalogCacheEntry<AlbumData>>();
const yandexAccount = (state: ReturnType<typeof useApp.getState>) => {
  const provider = state.providers.find((entry) => entry.id === 'yandex');
  return provider?.status === 'connected' ? provider.account ?? '' : null;
};
useApp.subscribe((state, prev) => {
  if (state.providers === prev.providers || yandexAccount(state) === yandexAccount(prev)) return;
  searchCache.clear();
  artistCache.clear();
  albumCache.clear();
});

function useResource<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>, cache: Map<string, CatalogCacheEntry<T>>, retainPrefix?: string) {
  const scope = useApp(yandexAccount);
  return useCatalogResource(key, load, cache, { scope, retainPrefix });
}

function ConnectionCard() {
  const { tr } = useT();
  return <div className="catalog-empty"><MagnifyingGlass size={32} /><h2>{tr('Весь каталог — в одном поиске', 'The whole catalog in one search')}</h2>
    <p>{tr('Подключите Яндекс Музыку, чтобы находить артистов, открывать альбомы и слушать их с AutoMix. Поиск по вашей медиатеке доступен без подключения.', 'Connect Yandex Music to find artists, browse albums, and play them with AutoMix. Searching your local library works without connecting.')}</p>
    <a className="btn btn-primary" href="#/sources">{tr('Подключить Яндекс Музыку', 'Connect Yandex Music')}</a></div>;
}
function Failure({ message, retry }: { message: string; retry: () => void }) {
  const { tr } = useT();
  return <div className="catalog-error" role="alert"><p>{message}</p><button className="btn btn-ghost btn-sm" onClick={retry}>{tr('Попробовать снова', 'Try again')}</button><a href="#/sources">{tr('Проверить подключение', 'Check connection')}</a></div>;
}
function Skeleton({ profile = false }: { profile?: boolean }) {
  const { tr } = useT();
  return <div className="catalog-skeleton" role="status"><span className="sr-only">{tr(`Загружаю ${profile ? 'страницу' : 'каталог'}…`, `Loading ${profile ? 'page' : 'catalog'}…`)}</span>
    {profile && <div className="catalog-skeleton-hero" aria-hidden="true" />}
    <div className="catalog-card-grid" aria-hidden="true">{Array.from({ length: 6 }, (_, i) => <div className="catalog-skeleton-card" key={i}><div /><span /><span /></div>)}</div></div>;
}
function ArtistLinks({ artists, fallback }: { artists: CatalogArtistRef[]; fallback?: string }) {
  if (!artists.length) return <>{fallback}</>;
  return <>{artists.map((artist, i) => <span key={artist.id}>{i > 0 && ', '}<a href={catalogArtistHref(artist.id)}>{artist.name}</a></span>)}</>;
}
function CatalogNav() {
  const { tr } = useT();
  return <div className="catalog-nav"><button className="icon-btn" aria-label={tr('Назад', 'Back')} onClick={() => history.length > 1 ? history.back() : go('/yandex')}><ArrowLeft size={21} /></button>
    <a href="#/yandex"><MagnifyingGlass size={17} />{tr('Поиск', 'Search')}</a><span>{tr('Яндекс Музыка', 'Yandex Music')}</span></div>;
}
function Section({ title, children, action, reveal = false }: { title: string; children: ReactNode; action?: ReactNode; reveal?: boolean }) {
  return <section className={reveal ? 'catalog-section discovery-result-arrival' : 'catalog-section'}><div className="catalog-section-heading"><h2>{title}</h2>{action}</div>{children}</section>;
}
function ArtistCard({ artist, onVisit }: { artist: CatalogArtistRef; onVisit?: () => void }) {
  const { tr } = useT();
  return <a className="catalog-card artist" href={catalogArtistHref(artist.id)} onClick={onVisit}>
    <Cover url={artist.imageUrl} seed={artist.id} round /><h3>{artist.name}</h3><p>{tr('Исполнитель', 'Artist')}</p></a>;
}
function AlbumCard({ album, onVisit }: { album: CatalogAlbum; onVisit?: () => void }) {
  return <a className="catalog-card" href={catalogAlbumHref(album.id)} onClick={onVisit}>
    <Cover url={album.imageUrl} seed={album.id} /><h3>{album.title}</h3><p>{album.year ? `${album.year} · ` : ''}{albumKind(album.type)}</p>
    <p className="catalog-card-artists">{album.artists.map((a) => a.name).join(', ')}</p></a>;
}

function catalogCoverUrl(track: CatalogTrack, localCover?: string | null): string | null {
  if (track.coverUrl) return track.coverUrl;
  if (localCover) return localCover;
  if (!track.artist || !track.title) return null;
  const params = new URLSearchParams({ artist: track.artist, title: track.title });
  if (track.album) params.set('album', track.album);
  return `/api/catalog/yandex/cover-fallback?${params}`;
}

function CatalogTracks({ tracks, label, artwork = true, albums = true, queueTracks = tracks, context = { type: 'search', label }, onPlay }: { tracks: CatalogTrack[]; label: string; artwork?: boolean; albums?: boolean; queueTracks?: CatalogTrack[]; context?: PlayContext; onPlay?: () => void }) {
  const { tr } = useT();
  const roomCtx = useOptionalListenRoom();
  const inRoom = useRoomStore((s) => Boolean(s.room && s.membership));
  const preparation = useCatalogPlayback();
  const library = useApp((s) => s.tracks);
  const player = useApp(useShallow((s) => ({ queue: s.player.queue, index: s.player.index })));
  const reactions = useReactions((s) => s.values);
  const current = player.queue[player.index]?.trackId;
  const play = (track: CatalogTrack) => { onPlay?.(); void catalogPlayer.play(queueTracks, queueTracks.indexOf(track), context); };
  const enqueueTrack = (track: CatalogTrack) => {
    if (inRoom && roomCtx) {
      void roomCtx.enqueueToRoom(roomTrackFromCatalog(track, 'yandex')).then(async (ok) => {
        if (!ok || !roomCtx.isHost) return;
        const id = await catalogPlayer.ensure(track);
        controller.addToQueue([id]);
      }).catch((e) => useApp.getState().toast((e as Error).message, 'error'));
    } else {
      void catalogPlayer.enqueue(track);
    }
  };
  return <div className={`catalog-track-list ${artwork ? '' : 'no-art'} ${albums ? '' : 'no-album'}`} role="list" aria-label={label}>
    {tracks.map((track, i) => {
      const known = catalogPlayer.known(track), busy = preparation.pending.includes(track.externalId);
      const available = track.playable || !!known;
      const active = known && current === known;
      const local = known ? library.get(known) : null;
      const reaction = local?.reaction ?? reactions[track.externalId]?.value ?? track.reaction ?? 0;
      const sync = local?.reactionSync ?? reactions[track.externalId]?.sync;
      return <div className={`catalog-track ${available ? '' : 'unavailable'} ${active ? 'playing' : ''}`} role="listitem" key={track.externalId}>
        <button className="catalog-track-play" aria-label={tr(`Слушать: ${track.title}`, `Play: ${track.title}`)} disabled={!available || preparation.phase === 'starting' && preparation.externalId === track.externalId}
          onClick={() => play(track)}>
          <span className="catalog-track-number">{i + 1}</span><Play size={18} weight="fill" /></button>
        {artwork && <Cover url={catalogCoverUrl(track, local?.coverUrl)} seed={track.externalId} size={42} />}
        <div className="catalog-track-name"><button disabled={!available} onClick={() => play(track)}>{track.title}</button>
          <div className="catalog-track-meta">{track.explicit && <abbr title={tr('Ненормативная лексика', 'Explicit')} className="catalog-explicit">E</abbr>}<span><ArtistLinks artists={track.artists} fallback={track.artist} /></span><span className="catalog-mobile-time"> · {fmtTime(track.duration)}</span></div>
          {busy ? <span className="catalog-track-state">{tr('Подготавливается…', 'Preparing…')}</span> : !available ? <span className="catalog-track-state">{tr('Недоступно', 'Unavailable')}</span> : sync?.status === 'pending' ? <span className="catalog-track-state">{tr('Отправляю реакцию в Яндекс…', 'Sending reaction to Yandex…')}</span>
            : sync?.status === 'error' ? <span className="catalog-track-state error" title={sync.error}>{tr('Яндекс не принял реакцию · повторю автоматически', 'Yandex did not accept reaction · will retry automatically')}</span>
            : local && local.analysis.status !== 'done' ? <span className="catalog-track-state">{tr('Анализ в фоне', 'Analyzing in background')}</span> : null}
        </div>
        {albums && <div className="catalog-track-album">{track.albumId ? <a href={catalogAlbumHref(track.albumId)}>{track.album}</a> : track.album}</div>}
        <span className="catalog-track-duration">{fmtTime(track.duration)}</span>
        <div className="catalog-track-actions"><button className={`icon-btn ${reaction > 0 ? 'liked' : ''}`} aria-pressed={reaction > 0} aria-label={reaction > 0 ? tr(`Убрать лайк: ${track.title}`, `Unlike: ${track.title}`) : tr(`Нравится: ${track.title}`, `Like: ${track.title}`)} title={sync?.status === 'pending' ? tr('Отправляется в Яндекс', 'Sending to Yandex') : sync?.status === 'error' ? sync.error : tr('Нравится · Яндекс Музыка', 'Like · Yandex Music')} onClick={() => void catalogReact(track, reaction > 0 ? 0 : 1)}><Heart size={18} weight={reaction > 0 ? 'fill' : 'regular'} /></button>
          <button className={`icon-btn catalog-dislike ${reaction < 0 ? 'liked' : ''}`} aria-pressed={reaction < 0} aria-label={reaction < 0 ? tr(`Убрать дизлайк: ${track.title}`, `Remove dislike: ${track.title}`) : tr(`Не нравится: ${track.title}`, `Dislike: ${track.title}`)} title={tr('Не нравится · Яндекс Музыка', 'Dislike · Yandex Music')} onClick={() => void catalogReact(track, reaction < 0 ? 0 : -1)}><ThumbsDown size={18} weight={reaction < 0 ? 'fill' : 'regular'} /></button>
          <button className="icon-btn catalog-save-button" aria-label={known ? tr(`В медиатеке: ${track.title}`, `In library: ${track.title}`) : tr(`Добавить в медиатеку: ${track.title}`, `Add to library: ${track.title}`)} title={known ? tr('В медиатеке', 'In library') : tr('Добавить в медиатеку', 'Add to library')} disabled={!!known || busy || !available} onClick={() => void catalogPlayer.save(track)}>
          {busy ? <SpinnerGap className="catalog-spin" size={18} /> : known ? <Check size={18} /> : <Plus size={18} />}</button>
          <button className="icon-btn catalog-queue-button" aria-label={tr(`${inRoom ? 'В очередь комнаты' : 'В очередь'}: ${track.title}`, `${inRoom ? 'Add to room queue' : 'Queue'}: ${track.title}`)} title={inRoom ? tr('Добавить в очередь комнаты', 'Add to room queue') : tr('Добавить в очередь', 'Add to queue')} disabled={busy || !available} onClick={() => enqueueTrack(track)}><ListPlus size={19} /></button>
          <TrackActionsMenu className="catalog-options" title={track.title}>
            <button role="menuitem" disabled={busy || !available} onClick={() => enqueueTrack(track)}><ListPlus size={19} />{inRoom ? tr('Добавить в очередь комнаты', 'Add to room queue') : tr('Добавить в очередь', 'Add to queue')}</button>
            <button role="menuitem" disabled={!!known || busy || !available} onClick={() => void catalogPlayer.save(track)}><Plus size={19} />{known ? tr('Уже в медиатеке', 'Already in library') : tr('Добавить в медиатеку', 'Add to library')}</button>
            <button role="menuitem" onClick={() => void catalogReact(track, reaction < 0 ? 0 : -1)}><ThumbsDown size={19} weight={reaction < 0 ? 'fill' : 'regular'} />{reaction < 0 ? tr('Убрать дизлайк', 'Remove dislike') : tr('Не нравится', 'Dislike')}</button>
          </TrackActionsMenu></div>
      </div>;
    })}
  </div>;
}

type Scope = CatalogSearchType | 'local';
const SCOPES: [Scope, string, string][] = [['all', 'Всё', 'All'], ['track', 'Треки', 'Tracks'], ['artist', 'Исполнители', 'Artists'], ['album', 'Альбомы', 'Albums'], ['local', 'Медиатека', 'Library']];
function mergeSearch(base: CatalogSearchResult, more: CatalogSearchResult): CatalogSearchResult {
  return { ...more, best: base.best, artists: unique([...base.artists, ...more.artists], (x) => x.id), albums: unique([...base.albums, ...more.albums], (x) => x.id), tracks: unique([...base.tracks, ...more.tracks], (x) => x.externalId) };
}

/** Yandex Music catalog search (optional source; needs a connected account). */
export function YandexSearchPage() {
  const { tr } = useT();
  const route = useRoute();
  const initialScope = route.query.get('type') as Scope;
  const [query, setQuery] = useState(route.query.get('q') ?? '');
  const [scope, setScope] = useState<Scope>(SCOPES.some(([s]) => s === initialScope) ? initialScope : 'all');
  const [settled, setSettled] = useState(query.trim());
  const { recent, remember: rememberQuery, clear } = useRecentSearches();
  const [saved] = useState(() => stored<CatalogArtist>(SAVED_KEY).filter((a) => a && typeof a.id === 'string' && typeof a.name === 'string'));
  const [more, setMore] = useState<{ key: string; result: CatalogSearchResult } | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const providers = useApp((s) => s.providers), tracks = useApp((s) => s.tracks);
  const hidden = useApp(s => s.hiddenTracks);
  const connected = providers.find((p) => p.id === 'yandex')?.status === 'connected';
  const routeQuery = route.query.get('q') ?? '';
  useEffect(() => { searchRef.current?.focus(); }, []);
  useEffect(() => { setQuery(routeQuery); setSettled(routeQuery.trim()); setScope(SCOPES.some(([v]) => initialScope === v) ? initialScope : 'all'); }, [routeQuery, initialScope]);
  useEffect(() => { const timer = setTimeout(() => setSettled(query.trim()), 220); return () => clearTimeout(timer); }, [query]);
  const prefix = `search:${scope}:`;
  const key = connected && scope !== 'local' ? settled ? prefix + settled : 'home' : null;
  const keyRef = useRef(key); keyRef.current = key;
  useEffect(() => { setMoreBusy(false); setMoreError(null); }, [key]);
  const resource = useResource(key, (signal) => settled ? api.catalogSearch(settled, scope as CatalogSearchType, 0, signal) : api.catalogHome(signal), searchCache, prefix);
  const result = resource.data ? more && more.key === resource.dataKey ? mergeSearch(resource.data, more.result) : resource.data : null;
  const shownQuery = resource.dataKey?.startsWith(prefix) ? resource.dataKey.slice(prefix.length) : '';
  const waiting = scope !== 'local' && (query.trim() !== settled || resource.loading);
  const local = useMemo(() => [...tracks.values()].filter((t) => t.saved !== false && !hidden.has(t.id)
    && query.trim().toLowerCase().split(/\s+/).every((part) => `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(part))), [tracks, query, hidden]);
  const remember = () => rememberQuery(shownQuery);
  const moveResultFocus = (event: KeyboardEvent) => {
    if (waiting || event.nativeEvent.isComposing || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
    const items = [...resultsRef.current?.querySelectorAll<HTMLElement>('.catalog-track-play:enabled, .track-art-play:enabled, a.catalog-card, a.catalog-best, .catalog-best button:enabled') ?? []];
    const index = items.indexOf(event.target as HTMLElement);
    if (event.target !== searchRef.current && index < 0) return;
    const next = items[index + (event.key === 'ArrowDown' ? 1 : -1)] ?? (index === 0 && event.key === 'ArrowUp' ? searchRef.current : null);
    if (next) { event.preventDefault(); next.focus(); }
  };
  const updateQuery = (q: string) => {
    setQuery(q);
    if (!q.trim()) setSettled('');
    history.replaceState(null, '', searchHref(q, scope));
  };
  const changeScope = (s: Scope) => {
    if (s === scope) return;
    setScope(s);
    setSettled(query.trim());
    setMoreError(null);
    go(`/yandex?${new URLSearchParams({ q: query, type: s })}`);
  };
  const moreResults = async () => {
    if (!result || !key || scope === 'local' || waiting || resource.dataKey !== key) return;
    setMoreBusy(true); setMoreError(null); const requested = key;
    try {
      const page = await api.catalogSearch(settled, scope, result.page + 1);
      if (keyRef.current === requested) setMore({ key: requested, result: more?.key === requested ? mergeSearch(more.result, page) : page });
    } catch (e) { if (keyRef.current === requested) setMoreError((e as Error).message); }
    finally { if (keyRef.current === requested) setMoreBusy(false); }
  };
  const bestArtist = result?.best?.type === 'artist' ? result.artists.find((a) => a.id === result.best!.id) : undefined;
  const bestAlbum = result?.best?.type === 'album' ? result.albums.find((a) => a.id === result.best!.id) : undefined;
  const bestTrack = result?.best?.type === 'track' ? result.tracks.find((a) => a.externalId === result.best!.id) : undefined;
  const hasResults = !!result && !!(result.tracks.length + result.artists.length + result.albums.length);
  return <div className="main-inner catalog-page catalog-search-page" onKeyDown={moveResultFocus}>
    <h1 className="page-title">{tr('Яндекс Музыка', 'Yandex Music')}</h1>
    <SearchControls query={query} input={searchRef} placeholder={tr('Трек, исполнитель или альбом', 'Track, artist, or album')}
      label={scope === 'local' ? tr('Поиск в медиатеке', 'Search library') : tr('Поиск в Яндекс Музыке', 'Search Yandex Music')}
      resultsId="catalog-search-results" maxLength={300}
      onQuery={updateQuery} onCommit={() => { rememberQuery(query); setSettled(query.trim()); }}
      filterLabel={tr('Тип результатов', 'Result type')} selectedFilter={scope}
      filters={SCOPES.map(([id, label, enLabel]) => <button key={id} type="button" aria-pressed={scope === id}
        onClick={() => changeScope(id)}>{tr(label, enLabel)}</button>)}
      destination={{ href: `#/search?${new URLSearchParams({ q: query })}`, label: tr('Другие источники', 'Other sources') }} />
    <p className="sr-only" role="status">{waiting ? tr('Ищем в Яндекс Музыке…', 'Searching Yandex Music…')
      : shownQuery && !resource.error ? tr('Поиск завершён', 'Search complete') : ''}</p>
    {!query && recent.length > 0 && <section className="catalog-recent"><div className="catalog-section-heading"><h2>{tr('Недавно искали', 'Recent searches')}</h2><button onClick={clear}>{tr('Очистить', 'Clear')}</button></div><div>{recent.map((q) => <button key={q} onClick={() => { updateQuery(q); setSettled(q.trim()); }}><Clock size={15} />{q}</button>)}</div></section>}
    <div id="catalog-search-results" ref={resultsRef} role="region" aria-label={tr('Результаты', 'Results')} aria-busy={waiting}>
    {scope === 'local' ? <Section title={query ? `${tr('В медиатеке', 'In library')} · ${local.length}` : tr('Ваша музыка', 'Your music')}><TrackList tracks={local} emptyText={tr('В медиатеке ничего не нашлось', 'Nothing found in your library')} onPlay={(i) => { rememberQuery(query); void controller.playTracks(local.map((t) => t.id), i, { type: 'search', label: query || tr('Медиатека', 'Library') }); }} /></Section>
      : !connected ? providers.length ? <ConnectionCard /> : <Skeleton />
      : resource.error ? <Failure message={resource.error} retry={resource.retry} />
      : (!result || waiting && !hasResults) ? <Skeleton />
      : !hasResults && query ? <SearchEmpty title={tr('Ничего не нашлось', 'Nothing found')}
        detail={tr('Проверьте название или попробуйте имя исполнителя.', 'Check the title or try an artist name.')}
        action={<button className="btn btn-ghost" onClick={() => changeScope('local')}>{tr('Искать в медиатеке', 'Search library')}</button>} />
      : !hasResults && !saved.length ? <SearchEmpty title={tr('Найдите музыку в каталоге', 'Find music in the catalog')}
        detail={tr('Введите название трека, имя исполнителя или название альбома.', 'Enter a track title, an artist name, or an album title.')} />
      : <>
        {shownQuery && scope === 'all' && (bestArtist || bestAlbum || bestTrack) && <Section key={result.best?.id} reveal title={tr('Лучшее совпадение', 'Top result')}>
          {bestArtist ? <a className="catalog-best" href={catalogArtistHref(bestArtist.id)} onClick={remember}><Cover url={bestArtist.imageUrl} seed={bestArtist.id} round size={104} /><div><span>{tr('Исполнитель', 'Artist')}</span><h3>{bestArtist.name}</h3><span>{tr('Открыть страницу →', 'Open page →')}</span></div></a>
            : bestAlbum ? <a className="catalog-best" href={catalogAlbumHref(bestAlbum.id)} onClick={remember}><Cover url={bestAlbum.imageUrl} seed={bestAlbum.id} size={104} /><div><span>{albumKind(bestAlbum.type)}</span><h3>{bestAlbum.title}</h3><span>{bestAlbum.artists.map((a) => a.name).join(', ')}</span></div></a>
            : bestTrack && <div className="catalog-best"><Cover url={catalogCoverUrl(bestTrack, (() => { const id = catalogPlayer.known(bestTrack); return id ? useApp.getState().tracks.get(id)?.coverUrl : null; })())} seed={bestTrack.externalId} size={104} /><div><span>{tr('Трек', 'Track')}</span><h3>{bestTrack.title}</h3><span>{bestTrack.artist}</span><button className="btn btn-primary btn-sm" onClick={() => { remember(); void catalogPlayer.play(result.tracks, result.tracks.indexOf(bestTrack), { type: 'search', label: shownQuery }); }}><Play size={15} weight="fill" />{tr('Слушать', 'Play')}</button></div></div>}
        </Section>}
        {!query && saved.length > 0 && <Section title={tr('Сохранённые исполнители', 'Saved artists')}><div className="catalog-card-grid">{saved.map((a) => <ArtistCard key={a.id} artist={a} />)}</div></Section>}
        {(scope === 'track' || !shownQuery || scope === 'all') && result.tracks.length > 0 && <Section title={shownQuery ? tr('Треки', 'Tracks') : tr('Ваши любимые треки', 'Your favorite tracks')} action={scope === 'all' && shownQuery && result.hasMore.tracks ? <button onClick={() => changeScope('track')}>{tr('Больше треков', 'More tracks')}</button> : undefined}><CatalogTracks tracks={result.tracks} label={shownQuery ? tr(`Поиск «${shownQuery}»`, `Search "${shownQuery}"`) : tr('Любимые треки Яндекса', 'Yandex favorite tracks')} onPlay={remember} /></Section>}
        {(scope === 'all' || scope === 'artist') && result.artists.length > 0 && <Section title={shownQuery ? tr('Исполнители', 'Artists') : tr('Исполнители из вашей коллекции', 'Artists from your collection')} action={scope === 'all' && shownQuery ? <button onClick={() => changeScope('artist')}>{tr('Показать всех', 'Show all')}</button> : undefined}><div className="catalog-card-grid">{(scope === 'all' ? result.artists.slice(0, 8) : result.artists).map((a) => <ArtistCard key={a.id} artist={a} onVisit={remember} />)}</div></Section>}
        {(scope === 'all' || scope === 'album') && result.albums.length > 0 && <Section title={tr('Альбомы и синглы', 'Albums & singles')} action={scope === 'all' && shownQuery ? <button onClick={() => changeScope('album')}>{tr('Показать все', 'Show all')}</button> : undefined}><div className="catalog-card-grid">{(scope === 'all' ? result.albums.slice(0, 8) : result.albums).map((a) => <AlbumCard key={a.id} album={a} onVisit={remember} />)}</div></Section>}
        {scope !== 'all' && result.hasMore[scope === 'track' ? 'tracks' : scope === 'artist' ? 'artists' : 'albums'] && <button className="btn btn-ghost catalog-load-more" onClick={() => void moreResults()} disabled={moreBusy || waiting}>{moreBusy ? tr('Загружаю…', 'Loading…') : tr('Показать ещё', 'Show more')}</button>}
        {moreError && <Failure message={moreError} retry={() => void moreResults()} />}
      </>}
    </div>
  </div>;
}

export function CatalogArtistPage() {
  const { tr, language } = useT();
  const { parts } = useRoute(); const id = parts[2] ?? '';
  const resource = useResource<ArtistData>(`artist:${id}`, (signal) => api.catalogArtist(id, 0, signal), artistCache);
  const [saved, setSaved] = useState(() => stored<CatalogArtist>(SAVED_KEY).filter((a) => a && typeof a.id === 'string' && typeof a.name === 'string'));
  const [showTracks, setShowTracks] = useState(false);
  const [allTracks, setAllTracks] = useState<{ id: string; tracks: CatalogTrack[]; page: number; total: number; hasMore: boolean } | null>(null);
  const [loadingTracks, setLoadingTracks] = useState(false);
  const [tracksError, setTracksError] = useState<string | null>(null);
  const tracksAbortRef = useRef<AbortController | null>(null);
  const [more, setMore] = useState<{ id: string; albums: CatalogAlbum[]; page: number; hasMore: boolean } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const idRef = useRef(id); idRef.current = id;
  useEffect(() => {
    tracksAbortRef.current?.abort();
    setShowTracks(false);
    setLoadingTracks(false);
    setTracksError(null);
    setBusy(false);
    setError(null);
    return () => tracksAbortRef.current?.abort();
  }, [id]);
  const data = resource.data;
  const moreHere = more?.id === id ? more : null;
  const allTracksHere = allTracks?.id === id ? allTracks : null;
  const albums = unique([...(data?.albums ?? []), ...(moreHere?.albums ?? [])], (a) => a.id);
  const loadAllTracks = async (startPage = 0, maxPages = 10) => {
    tracksAbortRef.current?.abort();
    const ctl = new AbortController();
    tracksAbortRef.current = ctl;
    const requested = id;
    setLoadingTracks(true);
    setTracksError(null);
    let acc = startPage > 0 && allTracksHere ? [...allTracksHere.tracks] : [];
    try {
      for (let step = 0; step < maxPages; step++) {
        const page = startPage + step;
        const res = await api.catalogArtistTracks(requested, page, 50, ctl.signal);
        if (ctl.signal.aborted || idRef.current !== requested) return;
        acc = unique([...acc, ...res.tracks], (t) => t.externalId);
        setAllTracks({ id: requested, tracks: acc, page: res.page, total: res.total, hasMore: res.hasMore });
        if (!res.hasMore || res.tracks.length === 0) break;
      }
    } catch (e) {
      if (!ctl.signal.aborted && idRef.current === requested) setTracksError((e as Error).message);
    } finally {
      if (!ctl.signal.aborted && idRef.current === requested) setLoadingTracks(false);
    }
  };
  const toggleShowAllTracks = () => {
    if (showTracks) {
      setShowTracks(false);
      return;
    }
    setShowTracks(true);
    if (!allTracksHere) void loadAllTracks(0);
  };
  const displayedTracks = data
    ? showTracks
      ? (allTracksHere ? unique([...allTracksHere.tracks, ...data.popularTracks], (t) => t.externalId) : data.popularTracks)
      : data.popularTracks.slice(0, 5)
    : [];
  const moreAlbums = async () => {
    setBusy(true); setError(null); const requested = id;
    try { const next = await api.catalogArtist(id, (moreHere?.page ?? 0) + 1); if (idRef.current === requested) setMore({ id, albums: unique([...(moreHere?.albums ?? []), ...next.albums], (a) => a.id), page: next.page, hasMore: next.hasMoreAlbums }); }
    catch (e) { if (idRef.current === requested) setError((e as Error).message); }
    finally { if (idRef.current === requested) setBusy(false); }
  };
  const toggleSaved = () => { if (!data) return; const next = saved.some((a) => a.id === id) ? saved.filter((a) => a.id !== id) : [data.artist, ...saved].slice(0, 24); setSaved(next); persist(SAVED_KEY, next); };
  const play = (shuffle = false) => {
    const sourceTracks = showTracks && allTracksHere ? displayedTracks : data?.popularTracks ?? [];
    if (!sourceTracks.length) return;
    const tracks = shuffle ? shuffled(sourceTracks) : sourceTracks;
    void catalogPlayer.play(tracks, 0, { type: 'artist', id, label: data!.artist.name });
  };
  return <div className="main-inner catalog-page"><CatalogNav />{resource.loading ? <Skeleton profile /> : resource.error ? <Failure message={resource.error} retry={resource.retry} /> : data && <>
    <header className="catalog-hero artist"><Cover url={data.artist.imageUrl} seed={id} round /><div className="catalog-hero-content"><p className="catalog-eyebrow">{tr('Исполнитель', 'Artist')}</p><h1>{data.artist.name}</h1>
      {data.artist.listeners != null && <p className="muted">{data.artist.listeners.toLocaleString(language === 'en' ? 'en-US' : 'ru-RU')} {tr('слушателей в месяц', 'monthly listeners')}</p>}
      {data.artist.genres.length > 0 && <p className="catalog-genres">{data.artist.genres.slice(0, 4).join(' · ')}</p>}
      <div className="catalog-hero-actions catalog-artist-actions">
        <div className="catalog-play-actions">
          <button className="btn btn-primary" disabled={!data.popularTracks.some((t) => t.playable)} onClick={() => play()}><Play size={19} weight="fill" />{tr('Слушать', 'Play')}</button>
          <button className="btn btn-ghost" aria-label={tr('Слушать исполнителя вперемешку', 'Shuffle artist')} disabled={!data.popularTracks.length} onClick={() => play(true)}><Shuffle size={19} /></button>
        </div>
        <button className="btn btn-ghost" onClick={() => void startArtistRadio(data.artist.name, data.popularTracks, data.artist.id)}><Radio size={19} />{tr('Радио артиста', 'Artist radio')}</button>
        <div className="catalog-artist-library-actions">
          <button className="btn btn-ghost" onClick={toggleSaved} aria-label={tr('Сохранить исполнителя', 'Save artist')} aria-pressed={saved.some((a) => a.id === id)}><BookmarkSimple size={19} weight={saved.some((a) => a.id === id) ? 'fill' : 'regular'} />{saved.some((a) => a.id === id) ? tr('Сохранён', 'Saved') : tr('Сохранить', 'Save')}</button>
          {data.popularTracks.length > 0 && <CatalogLikeAll tracks={showTracks && allTracksHere ? displayedTracks : data.popularTracks} />}
        </div>
      </div>
    </div></header>
    <Section title={showTracks ? tr('Все треки', 'All tracks') : tr('Популярное', 'Popular')}>{data.popularTracks.length ? <><CatalogTracks tracks={displayedTracks} label={data.artist.name} queueTracks={showTracks ? displayedTracks : data.popularTracks} context={{ type: 'artist', id, label: data.artist.name }} />{showTracks && loadingTracks && <p className="muted">{tr('Загружаю треки…', 'Loading tracks…')}</p>}{showTracks && tracksError && <Failure message={tracksError} retry={() => void loadAllTracks(allTracksHere ? allTracksHere.page + 1 : 0)} />}{showTracks && allTracksHere?.hasMore && !loadingTracks && <button className="btn btn-ghost catalog-load-more" onClick={() => void loadAllTracks(allTracksHere.page + 1)}>{tr('Загрузить ещё', 'Load more')}</button>}<button className="catalog-text-button" onClick={toggleShowAllTracks}>{showTracks ? tr('Свернуть', 'Collapse') : tr('Показать все треки', 'Show all tracks')}</button></> : <p className="muted">{tr('У этого исполнителя пока нет доступных треков.', 'This artist has no available tracks yet.')}</p>}</Section>
    {albums.length > 0 && <Section title={tr('Дискография', 'Discography')}><div className="catalog-card-grid">{albums.map((album) => <AlbumCard key={album.id} album={album} />)}</div>
      {(moreHere?.hasMore ?? data.hasMoreAlbums) && <button className="btn btn-ghost catalog-load-more" disabled={busy} onClick={() => void moreAlbums()}>{busy ? tr('Загружаю…', 'Loading…') : tr('Ещё релизы', 'More releases')}</button>}{error && <Failure message={error} retry={() => void moreAlbums()} />}</Section>}
    {data.artist.description && <Section title={tr('Об исполнителе', 'About')}><p className="catalog-biography">{data.artist.description}</p><a className="catalog-external" href={`https://music.yandex.ru/artist/${encodeURIComponent(id)}`} target="_blank" rel="noreferrer noopener">{tr('Страница на Яндекс Музыке', 'Page on Yandex Music')} <ArrowSquareOut size={15} /></a></Section>}
    {data.similarArtists.length > 0 && <Section title={tr('Вам также могут понравиться', 'Fans also like')}><div className="catalog-card-grid">{data.similarArtists.map((a) => <ArtistCard key={a.id} artist={a} />)}</div></Section>}
  </>}</div>;
}

export function CatalogAlbumPage() {
  const { tr } = useT();
  const currentId = useApp(s => s.player.queue[s.player.index]?.trackId);
  const { parts } = useRoute(); const id = parts[2] ?? '';
  const resource = useResource<AlbumData>(`album:${id}`, (signal) => api.catalogAlbum(id, signal), albumCache);
  const data = resource.data;
  const play = (shuffle = false) => {
    if (!data) return; const tracks = shuffle ? shuffled(data.tracks) : data.tracks;
    void catalogPlayer.play(tracks, 0, { type: 'album', id, label: data.album.title });
  };
  const discs = data ? [...new Set(data.tracks.map((t) => t.disc ?? 1))] : [];
  return <div className="main-inner catalog-page"><CatalogNav />{resource.loading ? <Skeleton profile /> : resource.error ? <Failure message={resource.error} retry={resource.retry} /> : data && <>
    <header className="catalog-hero album"><Cover url={data.album.imageUrl} seed={id} /><div className="catalog-hero-content"><p className="catalog-eyebrow">{albumKind(data.album.type)}</p><h1>{data.album.title}</h1>
      <div className="catalog-album-by"><ArtistLinks artists={data.album.artists} /></div><p className="muted">{data.album.year ? `${data.album.year} · ` : ''}{tracksWord(data.tracks.length)} · {fmtTotal(data.tracks.reduce((sum, t) => sum + t.duration, 0))}</p>
      <div className="catalog-hero-actions"><button className="btn btn-primary" disabled={!data.tracks.some((t) => t.playable)} onClick={() => play()}><Play size={19} weight="fill" />{tr('Слушать альбом', 'Play album')}</button><button className="btn btn-ghost" disabled={!data.tracks.some((t) => t.playable)} onClick={() => play(true)}><Shuffle size={19} />{tr('Вперемешку', 'Shuffle')}</button>{data.tracks.length > 0 && <CatalogLikeAll tracks={data.tracks} />}
        <AlbumBooklet albumKey={catalogBookletKey('yandex', id)} title={data.album.title}
          artist={data.album.artists.map(artist => artist.name).join(', ')} cover={data.album.imageUrl}
          year={data.album.year} edition={albumKind(data.album.type)} description={data.description}
          descriptionSource={tr('Яндекс Музыка', 'Yandex Music')}
          currentId={data.tracks.find(track => currentId && catalogPlayer.known(track) === currentId)?.externalId}
          tracks={data.tracks.map(track => ({ ...track, id: track.externalId, number: track.position,
            playable: track.playable || !!catalogPlayer.known(track) }))}
          onPlay={index => void catalogPlayer.play(data.tracks, index, { type: 'album', id, label: data.album.title })} />
      </div>
    </div></header>
    {!data.album.available && <p className="catalog-availability">{tr('Часть записей этого релиза может быть недоступна для вашего аккаунта.', 'Some tracks in this release may be unavailable for your account.')}</p>}
    <Section title={tr('Треки', 'Tracks')}>{data.tracks.length === 0 ? <p className="muted">{tr('Список треков пока недоступен.', 'Tracklist is not available yet.')}</p> : discs.map((disc) => <div key={disc}>{discs.length > 1 && <h3 className="catalog-disc">{tr('Диск', 'Disc')} {disc}</h3>}<CatalogTracks tracks={data.tracks.filter((t) => (t.disc ?? 1) === disc)} label={data.album.title} queueTracks={data.tracks} context={{ type: 'album', id, label: data.album.title }} artwork={false} albums={false} /></div>)}</Section>
    {data.description && <p className="catalog-biography">{data.description}</p>}
    <a className="catalog-external" href={`https://music.yandex.ru/album/${encodeURIComponent(id)}`} target="_blank" rel="noreferrer noopener">{tr('Открыть на Яндекс Музыке', 'Open on Yandex Music')} <ArrowSquareOut size={15} /></a>
  </>}</div>;
}
