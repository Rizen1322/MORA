import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowBendDownRight, ArrowClockwise, ArrowSquareOut, Clock, DotsThree, DownloadSimple, Heart, ListPlus, Play, Plus, Radio, SpinnerGap, Swap } from '@phosphor-icons/react';
import { useIntentWarmup } from '../lib/intent-warmup.ts';
import { startRadio } from '../lib/radio.ts';
import { asCatalog, ensurePublic, SOURCE_LABEL } from '../lib/public-tracks.ts';
import { SearchControls, SearchEmpty } from '../components/SearchControls.tsx';
import { LyricSearchResults } from '../components/LyricSearchResults.tsx';
import { VersionTags } from '../components/VersionTags.tsx';
import { api, type PublicSource, type PublicTrack, type Track } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { publicAlbumHref, publicTrackArtistLinks, useRoute } from '../lib/router.ts';
import { controller, useApp } from '../store/app.ts';
import { isYandexConnected } from '../lib/yandex-connection.ts';
import { publicPlayer, usePublicPlayback } from '../store/catalog.ts';
import { Cover, Menu } from '../components/common.tsx';
import { react } from '../components/TrackList.tsx';
import { TrackMenu } from '../components/TrackMenu.tsx';
import { openVersionPanel } from '../components/VersionPanel.tsx';
import { roomTrackFromLibrary, roomTrackFromPublic } from '../lib/room-client.ts';
import { useOptionalListenRoom } from '../components/ListenRoomProvider.tsx';
import { useRoomStore } from '../store/room.ts';
import { useT } from '../i18n/index.ts';

type Filter = 'all' | PublicSource | 'local' | 'lyrics';
const REMOTE: PublicSource[] = ['ytmusic', 'youtube', 'soundcloud'];
const FILTERS: [Filter, string, string][] = [['all', 'Все', 'All'], ['ytmusic', 'YouTube Music', 'YouTube Music'], ['youtube', 'YouTube', 'YouTube'], ['soundcloud', 'SoundCloud', 'SoundCloud'], ['local', 'Моя музыка', 'My library'], ['lyrics', 'По строке', 'By lyrics']];
const RECENT_KEY = 'mora.search.recent';
const LEGACY_CATALOG_RECENT_KEY = 'automix.catalog.searches';
interface Slot { status: 'loading' | 'done' | 'error'; items: PublicTrack[]; displayedQuery: string; error?: string }

function readRecent(key: string): string[] {
  try { const v = JSON.parse(localStorage.getItem(key) ?? '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 12) : []; } catch { return []; }
}

export function useRecentSearches() {
  const [recent, setRecent] = useState(() => [...new Set([...readRecent(RECENT_KEY), ...readRecent(LEGACY_CATALOG_RECENT_KEY)])].slice(0, 12));
  const save = (next: string[]) => {
    setRecent(next);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      localStorage.removeItem(LEGACY_CATALOG_RECENT_KEY);
    } catch { /* storage unavailable */ }
  };
  const remember = (query: string) => {
    const value = query.trim();
    if (value) save([value, ...recent.filter((x) => x !== value)].slice(0, 12));
  };
  return { recent, remember, clear: () => save([]) };
}

export function SearchPage() {
  const { t, tr, language } = useT();
  const isEn = language === 'en';
  const preparation = usePublicPlayback();
  const route = useRoute();
  const routeQuery = route.query.get('q') ?? '';
  const initial = route.query.get('src') as Filter;
  const routeFilter = FILTERS.some(([f]) => f === initial) ? initial : 'all';
  const [query, setQuery] = useState(routeQuery);
  const [filter, setFilter] = useState<Filter>(routeFilter);
  const lyricsMode = filter === 'lyrics';
  const [settled, setSettled] = useState(query.trim());
  const [slots, setSlots] = useState<Partial<Record<PublicSource, Slot>>>({});
  const { recent, remember, clear } = useRecentSearches();
  const controllers = useRef(new Map<PublicSource, AbortController>());
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const yandex = useApp(isYandexConnected);
  const tracks = useApp((s) => s.tracks), order = useApp((s) => s.order);
  const hidden = useApp(s => s.hiddenTracks);

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { setQuery(routeQuery); setSettled(routeQuery.trim()); setFilter(routeFilter); }, [route.query]);
  useEffect(() => { const t = setTimeout(() => setSettled(query.trim()), 220); return () => clearTimeout(t); }, [query]);

  const run = (src: PublicSource, q: string) => {
    controllers.current.get(src)?.abort();
    const ctl = new AbortController();
    controllers.current.set(src, ctl);
    setSlots((s) => ({ ...s, [src]: { displayedQuery: q, items: [], status: 'loading' } }));
    api.publicSearch(src, q, ctl.signal)
      .then((r) => { if (!ctl.signal.aborted) setSlots((s) => ({ ...s, [src]: { status: 'done', items: r.items, displayedQuery: q } })); })
      .catch((e) => { if (!ctl.signal.aborted) setSlots((s) => ({ ...s, [src]: { status: 'error', items: [], displayedQuery: q, error: (e as Error).message } })); });
  };

  useEffect(() => {
    for (const c of controllers.current.values()) c.abort();
    controllers.current.clear();
    history.replaceState(null, '', `#/search?${new URLSearchParams({ q: settled, src: filter })}`);
    if (!settled) { setSlots({}); return; }
    for (const src of filter === 'all' ? REMOTE : REMOTE.includes(filter as PublicSource) ? [filter as PublicSource] : []) run(src, settled);
  }, [settled, filter]);
  useEffect(() => () => { for (const c of controllers.current.values()) c.abort(); }, []);

  const local = useMemo(() => {
    const parts = settled.toLocaleLowerCase('ru').replace(/ё/g, 'е').split(/\s+/).filter(Boolean);
    if (!parts.length || (filter !== 'all' && filter !== 'local')) return [] as Track[];
    const matches: Track[] = [];
    for (const id of order) {
      const t = tracks.get(id);
      if (!t || hidden.has(t.id)) continue;
      const text = `${t.title} ${t.artist} ${t.album}`.toLocaleLowerCase('ru').replace(/ё/g, 'е');
      if (parts.every(p => text.includes(p))) matches.push(t);
    }
    return matches;
  }, [settled, filter, order, tracks, hidden]);

  const limit = filter === 'all' ? 6 : 50;
  const localShown = filter === 'all' ? local.slice(0, 4) : local;
  const sources = filter === 'all' ? REMOTE : REMOTE.filter((src) => src === filter);
  const sections = settled ? sources.map((src) => {
    const current = slots[src];
    const slot: Slot = current?.displayedQuery === settled ? current : { status: 'loading', items: [], displayedQuery: settled };
    return { src, slot, items: slot.items.slice(0, limit) };
  }) : [];
  const waiting = query.trim() !== settled || sections.some(({ slot }) => slot.status === 'loading');
  const noMatches = !!settled && !waiting && !local.length && sections.every(({ slot }) => slot.status === 'done' && !slot.items.length);

  const playPublic = (src: PublicSource, i: number) => {
    const slot = slots[src]!;
    remember(slot.displayedQuery);
    void publicPlayer.play(slot.items.map(asCatalog), i, { type: 'search', label: `${SOURCE_LABEL[src]} · ${slot.displayedQuery}` });
  };
  const playLocal = (i: number) => { remember(settled); void controller.playTracks(localShown.map((t) => t.id), i, { type: 'search', label: settled }); };
  const moveResultFocus = (event: KeyboardEvent) => {
    if (query.trim() !== settled || event.nativeEvent.isComposing) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') return;
    const items = [...results.current?.querySelectorAll<HTMLButtonElement>('button[data-search-result]:enabled') ?? []];
    if (!items.length) return;
    const inField = event.target === input.current;
    const index = items.indexOf(event.target as HTMLButtonElement);
    if (!inField && index < 0) return;
    if (event.key === 'Enter') {
      if (inField) { event.preventDefault(); items[0].click(); }
      return;
    }
    const next = event.key === 'ArrowDown' ? items[index + 1] : index === 0 ? input.current : items[index - 1];
    if (next) { event.preventDefault(); next.focus(); }
  };
  const updateQuery = (value: string) => {
    setQuery(value);
    if (!value.trim()) setSettled('');
  };
  const changeFilter = (f: Filter) => { setFilter(f); setSettled(query.trim()); };

  return <div className="main-inner search-page" onKeyDown={moveResultFocus}>
    <h1 className="page-title">{t('nav.search')}</h1>
    <SearchControls query={query} input={input} placeholder={lyricsMode ? tr('Введите строчку песни', 'Enter a lyric you remember') : tr('Исполнитель, трек или ссылка', 'Artist, track, or link')}
      label={lyricsMode ? tr('Поиск по текстам песен', 'Search song lyrics') : t('titlebar.search')} resultsId="search-results" maxLength={200} onQuery={updateQuery} onCommit={() => setSettled(query.trim())}
      filterLabel={tr('Где искать', 'Where to search')} selectedFilter={filter}
      filters={FILTERS.map(([f, ruLabel, enLabel]) => <button key={f} type="button" aria-pressed={filter === f}
        onClick={() => changeFilter(f)}>{isEn ? enLabel : ruLabel}</button>)}
      destination={yandex && !lyricsMode ? { href: `#/yandex?${new URLSearchParams({ q: query, type: 'all' })}`, label: tr('Яндекс Музыка', 'Yandex Music') } : undefined} />
    {preparation.phase === 'starting' && <div role="status" className="setting"><span>{tr(`Подготавливаем «${preparation.title}»…`, `Preparing "${preparation.title}"…`)}</span><button className="btn btn-ghost btn-sm" onClick={() => publicPlayer.cancel()}>{t('common.cancel')}</button></div>}
    {preparation.error && <div role="alert" className="setting"><span className="error-text">{preparation.error}</span><button className="btn btn-ghost btn-sm" onClick={() => publicPlayer.dismissError()}>{tr('Закрыть', 'Dismiss')}</button></div>}
    {!lyricsMode && !query.trim() && <section className="search-recent">
      {recent.length > 0 ? <>
        <div className="search-section-head"><h2>{tr('Недавно искали', 'Recent searches')}</h2><button className="btn btn-ghost btn-sm" onClick={clear}>{tr('Очистить', 'Clear')}</button></div>
        <div className="search-recent-list">{recent.map((r) => <button key={r} onClick={() => setQuery(r)}><Clock size={15} aria-hidden="true" />{r}</button>)}</div>
      </> : <SearchEmpty title={tr('Найдите музыку', 'Find music')}
        detail={tr('Введите название трека, имя исполнителя или вставьте ссылку.', 'Enter a track title, an artist name, or paste a link.')} />}
    </section>}

    {lyricsMode ? <div id="search-results" ref={results} role="region" aria-label={tr('Результаты по текстам', 'Lyrics results')}>
      <LyricSearchResults query={query.trim() === settled ? settled : ''} pendingInput={query.trim() !== settled} />
    </div> : <>
    <p className="sr-only" role="status">{waiting ? tr('Ищем музыку…', 'Searching for music…')
      : settled ? tr('Поиск завершён', 'Search complete') : ''}</p>
    <div id="search-results" ref={results} role="region" aria-label={tr('Результаты', 'Results')} aria-busy={waiting}>
      {noMatches && <SearchEmpty title={tr('Ничего не нашлось', 'Nothing found')}
        detail={tr('Проверьте название или попробуйте имя исполнителя.', 'Check the title or try the artist name.')}
        action={filter !== 'all' ? <button className="btn btn-ghost" onClick={() => changeFilter('all')}>{tr('Искать во всех источниках', 'Search all sources')}</button> : undefined} />}
      {localShown.length > 0 && <section className="search-section">
        <div className="search-section-head"><h2>{tr('Моя музыка', 'My library')}</h2>{filter === 'all' && local.length > 4 && <button className="btn btn-ghost btn-sm" onClick={() => changeFilter('local')}>{tr(`Все ${local.length}`, `All ${local.length}`)}</button>}</div>
        {localShown.map((t, i) => <LocalRow key={t.id} t={t} onPlay={() => playLocal(i)} />)}
      </section>}
      {!noMatches && sections.map(({ src, slot, items }) => <section className="search-section" key={src} aria-busy={slot.status === 'loading'}>
        <div className="search-section-head"><h2>{SOURCE_LABEL[src]}</h2>
          {filter === 'all' && slot.items.length > limit && <button className="btn btn-ghost btn-sm" onClick={() => changeFilter(src)}>{tr(`Ещё ${slot.items.length - limit}`, `${slot.items.length - limit} more`)}</button>}</div>
        {slot.status === 'loading' && !items.length && <div className="search-skeleton" aria-hidden="true">{Array.from({ length: 3 }, (_, i) => <i key={i} />)}</div>}
        {slot.status === 'error' && <div className="search-error" role="alert"><span>{slot.error}</span><button className="btn btn-ghost btn-sm" onClick={() => run(src, settled)}><ArrowClockwise size={15} /> {tr('Повторить', 'Retry')}</button></div>}
        {slot.status === 'done' && !items.length && <p className="muted small">{tr('Ничего не нашлось.', 'Nothing found.')}</p>}
        {items.length > 0 && <div className="discovery-result-arrival" key={slot.displayedQuery}>
          {items.map((t, i) => <PublicRow key={t.externalId} t={t} id={`${src}:${t.externalId}`} active={false} onPlay={() => playPublic(src, i)} />)}
        </div>}
      </section>)}
    </div>
    </>}
  </div>;
}

function LocalRow({ t, onPlay }: { t: Track; onPlay: () => void }) {
  const { tr } = useT();
  const roomCtx = useOptionalListenRoom();
  const inRoom = useRoomStore((s) => Boolean(s.room && s.membership));
  const current = useApp((s) => s.player.queue[s.player.index]?.trackId);
  const toast = useApp((s) => s.toast);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu({ x: r.right - 220, y: r.bottom + 4 });
  };
  const queueLocal = () => {
    if (inRoom && roomCtx) {
      void roomCtx.enqueueToRoom(roomTrackFromLibrary(t)).then((ok) => {
        if (ok && roomCtx.isHost) controller.addToQueue([t.id]);
      });
    } else {
      controller.addToQueue([t.id]);
      toast(tr('Добавлено в очередь', 'Added to queue'));
    }
  };
  return <div className={`search-row ${current === t.id ? 'playing' : ''}`}>
    <button className="search-row-main" data-search-result="" onClick={onPlay} aria-label={`${tr('Слушать', 'Play')}: ${t.title}`}>
      <Cover url={t.coverUrl} seed={t.album || t.id} size={44} />
      <span className="search-row-text"><strong>{t.title}</strong><span className="muted small">{t.artist} · {tr('В медиатеке', 'In library')}</span></span>
    </button>
    <span className="search-row-time tnum">{fmtTime(t.duration)}</span>
    <div className="search-row-actions">
      <button className={`icon-btn ${t.reaction > 0 ? 'liked' : ''}`} aria-pressed={t.reaction > 0} aria-label={tr('Нравится', 'Like')} onClick={() => void react(t, t.reaction > 0 ? 0 : 1)}><Heart size={18} weight={t.reaction > 0 ? 'fill' : 'regular'} /></button>
      <button className="icon-btn search-row-queue" aria-label={`${inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('В очередь', 'Add to queue')}: ${t.title}`} title={inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('В очередь', 'Add to queue')} disabled={t.status !== 'ok'} onClick={queueLocal}><ListPlus size={18} /></button>
      <button className="icon-btn" aria-label={`${tr('Действия', 'Actions')}: ${t.title}`} aria-haspopup="menu" aria-expanded={!!menu} onClick={openMenu}><DotsThree size={20} weight="bold" /></button>
    </div>
    {menu && <TrackMenu track={t} x={menu.x} y={menu.y} onClose={() => setMenu(null)} onPlay={onPlay} />}
  </div>;
}

export function TrackActionsMenu({ title, className = '', children }: { title: string; className?: string; children: ReactNode }) {
  const { tr } = useT();
  const trigger = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const close = useCallback(() => {
    setPosition(null);
    trigger.current?.focus({ preventScroll: true });
  }, []);
  return <div className={className}>
    <button type="button" ref={trigger} className="icon-btn" aria-label={`${tr('Действия', 'Actions')}: ${title}`} aria-haspopup="menu" aria-expanded={!!position}
      onClick={(event) => {
        if (position) { close(); return; }
        const rect = event.currentTarget.getBoundingClientRect();
        setPosition({ x: rect.right - 230, y: rect.bottom + 4 });
      }}><DotsThree size={20} weight="bold" /></button>
    {position && <Menu {...position} onClose={close}>{children}</Menu>}
  </div>;
}

export function PublicRow({ t, id, active, onPlay, compact = false }: { t: PublicTrack; id: string; active: boolean; onPlay: () => void; compact?: boolean }) {
  const { tr } = useT();
  const roomCtx = useOptionalListenRoom();
  const inRoom = useRoomStore((s) => Boolean(s.room && s.membership));
  const warmup = useIntentWarmup(t.audioProvider, t.externalId, active);
  const prep = usePublicPlayback();
  const tracks = useApp((s) => s.tracks);
  const current = useApp((s) => s.player.queue[s.player.index]?.trackId);
  const toast = useApp((s) => s.toast);
  const known = publicPlayer.known(asCatalog(t));
  const lib = known ? tracks.get(known) : undefined;
  const busy = prep.pending.includes(`${t.audioProvider}:${t.externalId}`);
  const credits = publicTrackArtistLinks(t);
  const albumLink = t.source === 'ytmusic' && /^MPRE[\w-]{6,80}$/.test(t.albumId ?? '') ? publicAlbumHref(t.albumId!) : null;
  const withTrack = (fn: (track: Track) => unknown) => { void ensurePublic(t).then(fn).catch((e) => toast((e as Error).message, 'error')); };
  const queuePublic = (playNext = false) => {
    if (inRoom && roomCtx) {
      void roomCtx.enqueueToRoom(roomTrackFromPublic(t), { playNext }).then(async (ok) => {
        if (!ok || !roomCtx.isHost) return;
        const ensured = await publicPlayer.ensure(asCatalog(t));
        controller.addToQueue([ensured], playNext);
      }).catch((e) => toast((e as Error).message, 'error'));
    } else {
      void publicPlayer.enqueue(asCatalog(t), playNext);
    }
  };
  return <div {...warmup} id={`sr-${id}`} className={`search-row ${active ? 'selected' : ''} ${known && current === known ? 'playing' : ''}`}>
    <div className="search-row-main">
      <button className="search-row-art" data-search-result="" onClick={onPlay} aria-label={`${tr('Слушать', 'Play')}: ${t.title}`} disabled={!t.playable}><Cover url={t.coverUrl} seed={t.externalId} size={44} />{busy ? <SpinnerGap size={20} className="spin" /> : <Play size={18} weight="fill" />}</button>
      <span className="search-row-text"><strong><button className="ellipsis public-track-title" onClick={onPlay} disabled={!t.playable}>{t.title}</button><VersionTags labels={t.labels} explicit={t.explicit} /></strong>
        <span className="muted small ellipsis public-track-credits">{credits.map((credit, index) => <span key={credit.href}>{index > 0 && ', '}<a href={credit.href}>{credit.name}</a></span>)}{t.album && <> · {albumLink ? <a href={albumLink}>{t.album}</a> : t.album}</>}{!compact && ` · ${SOURCE_LABEL[t.source]}`}{t.kind === 'video' ? ` · ${tr('видео', 'video')}` : ''}{busy ? ` · ${tr('готовим трек…', 'preparing…')}` : ''}</span></span>
    </div>
    <span className="search-row-time tnum">{t.duration ? fmtTime(t.duration) : ''}</span>
    <div className="search-row-actions">
      <button className={`icon-btn ${lib && lib.reaction > 0 ? 'liked' : ''}`} aria-pressed={!!lib && lib.reaction > 0} aria-label={`${tr('Нравится', 'Like')}: ${t.title}`} onClick={() => withTrack((x) => react(x, x.reaction > 0 ? 0 : 1))}><Heart size={18} weight={lib && lib.reaction > 0 ? 'fill' : 'regular'} /></button>
      {!compact && <button className="icon-btn search-row-queue" aria-label={`${inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('В очередь', 'Add to queue')}: ${t.title}`} title={inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('В очередь', 'Add to queue')} onClick={() => queuePublic(false)}><ListPlus size={18} /></button>}
      <TrackActionsMenu title={t.title}>
        {((t.source === 'ytmusic' && /^UC[\w-]{22}$/.test(t.artistId ?? '')) || (t.source === 'soundcloud' && /^\d{1,20}$/.test(t.artistId ?? ''))) && credits[0] && <a role="menuitem" href={credits[0].href}>{tr('Открыть исполнителя', 'Open artist')}</a>}
        {albumLink && <a role="menuitem" href={albumLink}>{tr('Открыть альбом', 'Open album')}</a>}
        <button role="menuitem" onClick={() => queuePublic(true)}><ArrowBendDownRight size={17} /> {inRoom ? tr('Следующим в комнате', 'Play next in room') : tr('Играть следующим', 'Play next')}</button>
        <button role="menuitem" onClick={() => queuePublic(false)}><ListPlus size={17} /> {inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('Добавить в очередь', 'Add to queue')}</button>
        <button role="menuitem" disabled={!!lib?.saved} onClick={() => withTrack(async (x) => { await api.saveTrack(x.id); useApp.getState().upsertTrack({ ...x, saved: true }); toast(tr(`«${x.title}» в медиатеке`, `"${x.title}" saved to library`), 'success'); })}><Plus size={17} /> {lib?.saved ? tr('Уже в медиатеке', 'Already in library') : tr('Сохранить в медиатеку', 'Save to library')}</button>
        <button role="menuitem" disabled={!!lib?.pinned} onClick={() => void api.download({ provider: t.audioProvider, externalId: t.externalId, title: t.title }).then(() => toast(tr('Скачиваем — прогресс в «Загрузках»', 'Downloading — see progress in Downloads'))).catch((e) => toast((e as Error).message, 'error'))}><DownloadSimple size={17} /> {lib?.pinned ? tr('Скачано', 'Downloaded') : tr('Скачать', 'Download')}</button>
        <button role="menuitem" onClick={() => void startRadio({ title: t.title, artist: t.artist })}><Radio size={17} /> {tr('Радио по треку', 'Track radio')}</button>
        <button role="menuitem" onClick={() => openVersionPanel({ title: t.title, artist: t.artist, duration: t.duration })}><Swap size={17} /> {tr('Найти другую версию', 'Find another version')}</button>
        {t.pageUrl && <a role="menuitem" href={t.pageUrl} target="_blank" rel="noreferrer noopener"><ArrowSquareOut size={17} /> {tr('Открыть в', 'Open in')} {SOURCE_LABEL[t.source]}</a>}
      </TrackActionsMenu>
    </div>
  </div>;
}
