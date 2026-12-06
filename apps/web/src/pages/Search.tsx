import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowBendDownRight, ArrowClockwise, ArrowSquareOut, Clock, DotsThree, DownloadSimple, Heart, ListPlus, MagnifyingGlass, Play, Plus, Radio, SpinnerGap, Swap, X } from '@phosphor-icons/react';
import { useIntentWarmup } from '../lib/intent-warmup.ts';
import { startRadio } from '../lib/radio.ts';
import { asCatalog, ensurePublic, SOURCE_LABEL } from '../lib/public-tracks.ts';
import { VersionTags } from '../components/VersionTags.tsx';
import { api, type PublicSource, type PublicTrack, type Track } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { publicAlbumHref, publicTrackArtistLinks, useRoute } from '../lib/router.ts';
import { controller, useApp } from '../store/app.ts';
import { publicPlayer, usePublicPlayback } from '../store/catalog.ts';
import { Cover, Menu } from '../components/common.tsx';
import { react } from '../components/TrackList.tsx';
import { TrackMenu } from '../components/TrackMenu.tsx';
import { openVersionPanel } from '../components/VersionPanel.tsx';
import { roomTrackFromLibrary, roomTrackFromPublic } from '../lib/room-client.ts';
import { useOptionalListenRoom } from '../components/ListenRoomProvider.tsx';
import { useRoomStore } from '../store/room.ts';
import { useT } from '../i18n/index.ts';

type Filter = 'all' | PublicSource | 'local';
const REMOTE: PublicSource[] = ['ytmusic', 'youtube', 'soundcloud'];
const FILTERS: [Filter, string, string][] = [['all', 'Все', 'All'], ['ytmusic', 'YouTube Music', 'YouTube Music'], ['youtube', 'YouTube', 'YouTube'], ['soundcloud', 'SoundCloud', 'SoundCloud'], ['local', 'Моя музыка', 'My library']];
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
  const [settled, setSettled] = useState(query.trim());
  const [slots, setSlots] = useState<Partial<Record<PublicSource, Slot>>>({});
  const { recent, remember, clear } = useRecentSearches();
  const [selected, setSelected] = useState<string | null>(null);
  const controllers = useRef(new Map<PublicSource, AbortController>());
  const input = useRef<HTMLInputElement>(null);
  const providers = useApp((s) => s.providers);
  const yandex = providers.find((p) => p.id === 'yandex')?.status === 'connected';
  const tracks = useApp((s) => s.tracks), order = useApp((s) => s.order);
  const hidden = useApp(s => s.hiddenTracks);

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { setQuery(routeQuery); setSettled(routeQuery.trim()); setFilter(routeFilter); }, [route.query]);
  useEffect(() => { const t = setTimeout(() => setSettled(query.trim()), 220); return () => clearTimeout(t); }, [query]);

  const run = (src: PublicSource, q: string) => {
    controllers.current.get(src)?.abort();
    const ctl = new AbortController();
    controllers.current.set(src, ctl);
    setSlots((s) => ({ ...s, [src]: { displayedQuery: q, items: [], ...s[src], status: 'loading', error: undefined } }));
    api.publicSearch(src, q, ctl.signal)
      .then((r) => { if (!ctl.signal.aborted) setSlots((s) => ({ ...s, [src]: { status: 'done', items: r.items, displayedQuery: q } })); })
      .catch((e) => { if (!ctl.signal.aborted) setSlots((s) => ({ ...s, [src]: { status: 'error', items: [], displayedQuery: q, error: (e as Error).message } })); });
  };

  useEffect(() => {
    for (const c of controllers.current.values()) c.abort();
    controllers.current.clear();
    setSelected(null);
    history.replaceState(null, '', `#/search?${new URLSearchParams({ q: settled, src: filter })}`);
    if (!settled) { setSlots({}); return; }
    for (const src of filter === 'all' ? REMOTE : REMOTE.includes(filter as PublicSource) ? [filter as PublicSource] : []) run(src, settled);
  }, [settled, filter]);
  useEffect(() => () => { for (const c of controllers.current.values()) c.abort(); }, []);

  const local = useMemo(() => {
    const parts = settled.toLocaleLowerCase('ru').replace(/ё/g, 'е').split(/\s+/).filter(Boolean);
    if (!parts.length || (filter !== 'all' && filter !== 'local')) return [] as Track[];
    return order.map((id) => tracks.get(id)!).filter((t) => t && !hidden.has(t.id)
      && parts.every((p) => `${t.title} ${t.artist} ${t.album}`.toLocaleLowerCase('ru').replace(/ё/g, 'е').includes(p)));
  }, [settled, filter, order, tracks, hidden]);

  // One flat list for the keyboard, in the same fixed section order as on screen.
  const limit = filter === 'all' ? 6 : 50;
  const localShown = filter === 'all' ? local.slice(0, 4) : local;
  const sections = REMOTE.filter((s) => settled && slots[s] && (filter === 'all' || filter === s))
    .map((s) => ({ src: s, slot: slots[s]!, items: slots[s]!.items.slice(0, limit) }));
  const keys = [...localShown.map((t) => `local:${t.id}`),
    ...sections.flatMap(({ src, slot, items }) => slot.displayedQuery === settled ? items.filter((t) => t.playable).map((t) => `${src}:${t.externalId}`) : [])];

  const playPublic = (src: PublicSource, i: number) => {
    const slot = slots[src]!;
    remember(slot.displayedQuery);
    void publicPlayer.play(slot.items.map(asCatalog), i, { type: 'search', label: `${SOURCE_LABEL[src]} · ${slot.displayedQuery}` });
  };
  const playLocal = (i: number) => { remember(settled); void controller.playTracks(localShown.map((t) => t.id), i, { type: 'search', label: settled }); };
  const activate = (key: string) => {
    const [src, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    if (src === 'local') playLocal(localShown.findIndex((t) => t.id === id));
    else playPublic(src as PublicSource, slots[src as PublicSource]!.items.findIndex((t) => t.externalId === id));
  };
  const onKey = (e: KeyboardEvent) => {
    if (query.trim() !== settled || e.nativeEvent.isComposing) return;
    if (!keys.length || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter')) return;
    if (e.key === 'Enter') { e.preventDefault(); activate(selected && keys.includes(selected) ? selected : keys[0]); return; }
    e.preventDefault();
    const i = selected ? keys.indexOf(selected) : -1;
    const next = keys[Math.max(0, Math.min(keys.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    setSelected(next);
    document.getElementById(`sr-${next}`)?.scrollIntoView({ block: 'nearest' });
  };

  return <div className="main-inner search-page">
    <h1 className="page-title">{t('nav.search')}</h1>
    <form className="search-bar" role="search" onSubmit={(e) => { e.preventDefault(); setSettled(query.trim()); }}>
      <MagnifyingGlass size={22} aria-hidden="true" />
      <input ref={input} type="search" maxLength={200} placeholder={tr('Исполнитель, трек или ссылка', 'Artist, track, or link')} aria-label={t('titlebar.search')} value={query}
        onChange={(e) => setQuery(e.target.value)} onKeyDown={onKey} aria-controls="search-results" aria-activedescendant={selected ? `sr-${selected}` : undefined} />
      {query && <button type="button" className="icon-btn" aria-label={tr('Очистить', 'Clear')} onClick={() => { setQuery(''); setSettled(''); input.current?.focus(); }}><X size={18} /></button>}
    </form>
    {preparation.phase === 'starting' && <div role="status" className="setting"><span>{tr(`Подготавливаем «${preparation.title}»…`, `Preparing "${preparation.title}"…`)}</span><button className="btn btn-ghost btn-sm" onClick={() => publicPlayer.cancel()}>{t('common.cancel')}</button></div>}
    {preparation.error && <div role="alert" className="setting"><span className="error-text">{preparation.error}</span><button className="btn btn-ghost btn-sm" onClick={() => publicPlayer.dismissError()}>{tr('Закрыть', 'Dismiss')}</button></div>}
    <div className="search-filters" role="group" aria-label={tr('Где искать', 'Where to search')}>
      {yandex && <a className="chip" href={`#/yandex?${new URLSearchParams({ q: query, type: 'all' })}`}>{tr('Яндекс Музыка', 'Yandex Music')}</a>}
      {FILTERS.map(([f, ruLabel, enLabel]) => <button key={f} className={`chip ${filter === f ? 'on' : ''}`} aria-pressed={filter === f} onClick={() => { setFilter(f); setSettled(query.trim()); }}>{isEn ? enLabel : ruLabel}</button>)}
    </div>

    {!settled && <section className="search-recent">
      {recent.length > 0 ? <>
        <div className="search-section-head"><h2>{tr('Недавно искали', 'Recent searches')}</h2><button className="btn btn-ghost btn-sm" onClick={clear}>{tr('Очистить', 'Clear')}</button></div>
        <div className="search-recent-list">{recent.map((r) => <button key={r} onClick={() => setQuery(r)}><Clock size={15} aria-hidden="true" />{r}</button>)}</div>
      </> : <p className="muted">{tr('Найдите любую песню: результаты YouTube Music, YouTube и SoundCloud играют сразу, без аккаунта. Ссылку на трек тоже можно вставить.', 'Find any track: YouTube Music, YouTube, and SoundCloud results play right away without an account. You can also paste a link.')}</p>}
    </section>}

    <div id="search-results" role="listbox" aria-label={tr('Результаты', 'Results')}>
      {localShown.length > 0 && <section className="search-section">
        <div className="search-section-head"><h2>{tr('Моя музыка', 'My library')}</h2>{filter === 'all' && local.length > 4 && <button className="btn btn-ghost btn-sm" onClick={() => setFilter('local')}>{tr(`Все ${local.length}`, `All ${local.length}`)}</button>}</div>
        {localShown.map((t, i) => <LocalRow key={t.id} t={t} id={`local:${t.id}`} active={selected === `local:${t.id}`} onPlay={() => playLocal(i)} />)}
      </section>}
      {settled && filter === 'local' && !local.length && <p className="muted">{tr('В вашей музыке ничего не нашлось.', 'Nothing found in your library.')}</p>}
      {sections.map(({ src, slot, items }) => <section className="search-section" key={src} aria-busy={slot.status === 'loading'}>
        <div className="search-section-head"><h2>{SOURCE_LABEL[src]}</h2>
          {filter === 'all' && slot.items.length > limit && <button className="btn btn-ghost btn-sm" onClick={() => setFilter(src)}>{tr(`Ещё ${slot.items.length - limit}`, `${slot.items.length - limit} more`)}</button>}</div>
        {slot.status === 'loading' && !items.length && <div className="search-skeleton" aria-hidden="true">{Array.from({ length: 3 }, (_, i) => <i key={i} />)}</div>}
        {slot.status === 'error' && <div className="search-error" role="alert"><span>{slot.error}</span><button className="btn btn-ghost btn-sm" onClick={() => run(src, settled)}><ArrowClockwise size={15} /> {tr('Повторить', 'Retry')}</button></div>}
        {slot.status === 'done' && !items.length && <p className="muted small">{tr('Ничего не нашлось.', 'Nothing found.')}</p>}
        {items.map((t, i) => <PublicRow key={t.externalId} t={t} id={`${src}:${t.externalId}`} active={selected === `${src}:${t.externalId}`} onPlay={() => playPublic(src, i)} />)}
      </section>)}
    </div>
  </div>;
}

function LocalRow({ t, id, active, onPlay }: { t: Track; id: string; active: boolean; onPlay: () => void }) {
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
  return <div id={`sr-${id}`} role="option" aria-selected={active} className={`search-row ${active ? 'selected' : ''} ${current === t.id ? 'playing' : ''}`}>
    <button className="search-row-main" onClick={onPlay} aria-label={`${tr('Слушать', 'Play')}: ${t.title}`}>
      <Cover url={t.coverUrl} seed={t.album || t.id} size={44} />
      <span className="search-row-text"><strong>{t.title}</strong><span className="muted small">{t.artist} · {tr('В медиатеке', 'In library')}</span></span>
    </button>
    <span className="search-row-time tnum">{fmtTime(t.duration)}</span>
    <div className="search-row-actions">
      <button className={`icon-btn ${t.reaction > 0 ? 'liked' : ''}`} aria-pressed={t.reaction > 0} aria-label={tr('Нравится', 'Like')} onClick={() => void react(t, t.reaction > 0 ? 0 : 1)}><Heart size={18} weight={t.reaction > 0 ? 'fill' : 'regular'} /></button>
      <button className="icon-btn" aria-label={`${inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('В очередь', 'Add to queue')}: ${t.title}`} title={inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('В очередь', 'Add to queue')} disabled={t.status !== 'ok'} onClick={queueLocal}><ListPlus size={18} /></button>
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
  return <div {...warmup} id={`sr-${id}`} role="option" aria-selected={active} className={`search-row ${active ? 'selected' : ''} ${known && current === known ? 'playing' : ''}`}>
    <div className="search-row-main">
      <button className="search-row-art" onClick={onPlay} aria-label={`${tr('Слушать', 'Play')}: ${t.title}`} disabled={!t.playable}><Cover url={t.coverUrl} seed={t.externalId} size={44} />{busy ? <SpinnerGap size={20} className="spin" /> : <Play size={18} weight="fill" />}</button>
      <span className="search-row-text"><strong><button className="ellipsis public-track-title" onClick={onPlay} disabled={!t.playable}>{t.title}</button><VersionTags labels={t.labels} explicit={t.explicit} /></strong>
        <span className="muted small ellipsis public-track-credits">{credits.map((credit, index) => <span key={credit.href}>{index > 0 && ', '}<a href={credit.href}>{credit.name}</a></span>)}{t.album && <> · {albumLink ? <a href={albumLink}>{t.album}</a> : t.album}</>}{!compact && ` · ${SOURCE_LABEL[t.source]}`}{t.kind === 'video' ? ` · ${tr('видео', 'video')}` : ''}{busy ? ` · ${tr('готовим трек…', 'preparing…')}` : ''}</span></span>
    </div>
    <span className="search-row-time tnum">{t.duration ? fmtTime(t.duration) : ''}</span>
    <div className="search-row-actions">
      <button className={`icon-btn ${lib && lib.reaction > 0 ? 'liked' : ''}`} aria-pressed={!!lib && lib.reaction > 0} aria-label={`${tr('Нравится', 'Like')}: ${t.title}`} onClick={() => withTrack((x) => react(x, x.reaction > 0 ? 0 : 1))}><Heart size={18} weight={lib && lib.reaction > 0 ? 'fill' : 'regular'} /></button>
      {!compact && <button className="icon-btn" aria-label={`${inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('В очередь', 'Add to queue')}: ${t.title}`} title={inRoom ? tr('В очередь комнаты', 'Add to room queue') : tr('В очередь', 'Add to queue')} onClick={() => queuePublic(false)}><ListPlus size={18} /></button>}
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
