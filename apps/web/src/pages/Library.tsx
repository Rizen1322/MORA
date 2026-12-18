import { hasTrackArtist, trackArtists } from '../lib/artists.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Heart, PushPin, MagnifyingGlass, Play, Shuffle, Plus, ArrowUpRight, Stack, Radio, Copy, Sparkle, Waveform, Trash, CheckCircle } from '@phosphor-icons/react';
import { LikeAllTracks } from '../components/LikeAll.tsx';
import { AlbumBooklet } from '../components/AlbumBooklet.tsx';
import { localBookletKey } from '../lib/album-booklet.ts';
import { startArtistRadio } from '../lib/radio.ts';
import { api, type AnalysisBatchStatus, type FuzzyDuplicateGroup, type SmartPlaylistPreset, type SmartRules, type Track } from '../lib/api.ts';
import { fmtTotal, tracksWord } from '../lib/format.ts';
import { albumHref, artistHref, go, searchHref, useRoute } from '../lib/router.ts';
import { controller, useApp } from '../store/app.ts';
import { isYandexConnected } from '../lib/yandex-connection.ts';
import { desktop } from '../lib/desktop.ts';
import { Cover, Modal, PromptModal, Switch } from '../components/common.tsx';
import { SleeveScene } from '../components/SleeveScene.tsx';
import { ImportActions } from '../components/ImportActions.tsx';
import { TrackList, type SortKey } from '../components/TrackList.tsx';
import { roomTrackFromLibrary } from '../lib/room-client.ts';
import { useOptionalListenRoom } from '../components/ListenRoomProvider.tsx';
import { useRoomStore } from '../store/room.ts';
import { useT } from '../i18n/index.ts';

type Filter = 'liked' | 'nodislike' | 'analyzed' | 'beat' | 'issues';
type EnergyBand = 'chill' | 'mid' | 'high' | '';

function BatchAnalysisBanner({ onShowIssues }: { onShowIssues: () => void }) {
  const { tr } = useT();
  const analysisTick = useApp((s) => s.analysisTick);
  const toast = useApp((s) => s.toast);
  const [status, setStatus] = useState<AnalysisBatchStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = () => {
    void api.analysisStatus().then(setStatus).catch(() => {});
  };

  useEffect(() => {
    refresh();
  }, [analysisTick]);

  useEffect(() => {
    if (!status || (status.running === 0 && status.queued === 0)) return;
    const timer = setInterval(refresh, 2500);
    return () => clearInterval(timer);
  }, [status?.running, status?.queued]);

  if (!status || status.total === 0) return null;
  const active = status.running > 0 || status.queued > 0;
  const missing = Math.max(0, status.total - status.done);
  const pct = status.total > 0 ? Math.round((status.done / status.total) * 100) : 0;

  const start = async (mode: 'missing' | 'all' | 'errors') => {
    setBusy(true);
    try {
      const res = await api.startBatchAnalysis(mode);
      toast(res.scheduled > 0 ? tr(`Запущен анализ: ${res.scheduled} треков`, `Analysis started: ${res.scheduled} tracks`) : tr('Все треки уже проанализированы', 'All tracks are already analyzed'), 'info');
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="batch-banner" role="region" aria-label={tr('Статус анализа медиатеки', 'Library analysis status')}>
      <Waveform size={18} style={{ color: 'var(--accent-soft)' }} aria-hidden="true" />
      <div style={{ minWidth: 160 }}>
        <div className="small" style={{ fontWeight: 600 }}>
          {tr('Проанализировано', 'Analyzed')} {status.done} / {status.total}
        </div>
        <div className="caption dim">
          {active
            ? tr(`В работе: ${status.running} · в очереди: ${status.queued}`, `Running: ${status.running} · queued: ${status.queued}`)
            : missing > 0
              ? tr(`Ожидают анализа: ${missing}`, `Pending analysis: ${missing}`)
              : tr('Вся медиатека готова к AutoMix', 'Entire library ready for AutoMix')}
          {status.error > 0 && (
            <>
              {' · '}
              <button
                type="button"
                className="link"
                style={{ fontSize: 'inherit', padding: 0 }}
                onClick={onShowIssues}
              >
                {tr('ошибок', 'errors')}: {status.error}
              </button>
            </>
          )}
        </div>
      </div>
      <div className="batch-banner-progress" aria-hidden="true">
        <i style={{ width: `${pct}%` }} />
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {status.error > 0 && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void start('errors')}>
            {tr('Повторить ошибки', 'Retry failed')} ({status.error})
          </button>
        )}
        {missing > 0 && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void start('missing')}>
            {tr('Доанализировать', 'Analyze missing')} ({missing})
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void start('all')}>
          {tr('Проанализировать всё', 'Reanalyze all')}
        </button>
      </div>
    </div>
  );
}

function DuplicatesModal({ onClose }: { onClose: () => void }) {
  const { tr } = useT();
  const toast = useApp((s) => s.toast);
  const [exact, setExact] = useState<{ hash: string; count: number; tracks: Track[] }[]>([]);
  const [fuzzy, setFuzzy] = useState<FuzzyDuplicateGroup[]>([]);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState('');

  const load = () => {
    setLoading(true);
    setError('');
    api.duplicates()
      .then((res) => {
        setExact(res.groups ?? []);
        const fg = res.fuzzyGroups ?? [];
        setFuzzy(fg);
        const init: Record<string, string> = {};
        for (const g of fg) init[g.key] = g.recommendedKeepId;
        setChoices(init);
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, []);

  const mergeExact = async (hash: string) => {
    setBusyKey(hash);
    try {
      const res = await api.mergeDuplicates({ hash });
      controller.remapTracks(res.mapping);
      await useApp.getState().loadLibrary();
      toast(tr('Точные дубликаты объединены', 'Exact duplicates merged'), 'success');
      load();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const mergeFuzzy = async (group: FuzzyDuplicateGroup) => {
    const keepId = choices[group.key] ?? group.recommendedKeepId;
    const removeIds = group.tracks.map((t) => t.id).filter((id) => id !== keepId);
    if (!removeIds.length) return;
    setBusyKey(group.key);
    try {
      const res = await api.mergeDuplicates({ keepId, removeIds });
      controller.remapTracks(res.mapping);
      await useApp.getState().loadLibrary();
      toast(tr('Похожие дубликаты объединены', 'Similar duplicates merged'), 'success');
      load();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const formatQuality = (t: Track) => {
    const parts: string[] = [];
    if (t.codec) parts.push(t.codec.toUpperCase());
    if (t.bitrate) parts.push(`${Math.round(t.bitrate / 1000)} kbps`);
    if (t.sampleRate) parts.push(`${(t.sampleRate / 1000).toFixed(1)} kHz`);
    return parts.join(' · ') || t.provider;
  };

  return (
    <Modal title={tr('Поиск дубликатов', 'Find duplicates')} onClose={onClose} actions={<button className="btn btn-ghost" onClick={onClose}>{tr('Закрыть', 'Close')}</button>}>
      {loading ? (
        <p className="muted" role="status">{tr('Ищем одинаковые и похожие треки…', 'Scanning for exact and similar tracks…')}</p>
      ) : error ? (
        <p role="alert" style={{ color: 'var(--danger)' }}>{error}</p>
      ) : exact.length === 0 && fuzzy.length === 0 ? (
        <p className="muted" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <CheckCircle size={18} style={{ color: 'var(--ok)' }} /> {tr('Дубликатов не найдено.', 'No duplicates found.')}
        </p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {exact.map((g) => (
            <div key={g.hash} className="dup-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong className="small">{tr('Совпадение по файлу', 'Exact file match')} ({g.count})</strong>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busyKey === g.hash}
                  onClick={() => void mergeExact(g.hash)}
                >
                  {busyKey === g.hash ? tr('Объединяем…', 'Merging…') : tr('Объединить', 'Merge')}
                </button>
              </div>
              {g.tracks.map((t) => (
                <div key={t.id} className="dup-track-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="t-title ellipsis" style={{ fontSize: 13 }}>{t.title}</div>
                    <div className="caption muted ellipsis">{t.artist} · {formatQuality(t)}</div>
                  </div>
                </div>
              ))}
            </div>
          ))}
          {fuzzy.map((g) => {
            const keepId = choices[g.key] ?? g.recommendedKeepId;
            return (
              <div key={g.key} className="dup-group">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <strong className="small">{tr('Похожие версии', 'Similar versions')} ({g.tracks.length})</strong>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busyKey === g.key}
                    onClick={() => void mergeFuzzy(g)}
                  >
                    {busyKey === g.key ? tr('Объединяем…', 'Merging…') : tr('Оставить выбранный', 'Keep selected')}
                  </button>
                </div>
                {g.tracks.map((t) => {
                  const recommended = t.id === g.recommendedKeepId;
                  return (
                    <label key={t.id} className="dup-track-row" style={{ cursor: 'pointer' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                        <input
                          type="radio"
                          name={`dup-${g.key}`}
                          checked={keepId === t.id}
                          onChange={() => setChoices({ ...choices, [g.key]: t.id })}
                        />
                        <div style={{ minWidth: 0 }}>
                          <div className="t-title ellipsis" style={{ fontSize: 13 }}>{t.title}</div>
                          <div className="caption muted ellipsis">{t.artist} · {formatQuality(t)}</div>
                        </div>
                      </div>
                      {recommended && <span className="tag ok">{tr('Рекомендуем оставить', 'Recommended')}</span>}
                    </label>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </Modal>
  );
}

function matches(t: Track, q: string): boolean {
  if (!q) return true;
  const hay = `${t.title} ${t.artist} ${t.album} ${t.genre}`.toLowerCase().replace(/ё/g, 'е');
  return q
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

export function sortTracks(list: Track[], key: SortKey, dir: 1 | -1): Track[] {
  const s = [...list];
  const cmp = (a: Track, b: Track): number => {
    switch (key) {
      case 'title':
        return a.title.localeCompare(b.title, 'ru');
      case 'artist':
        return a.artist.localeCompare(b.artist, 'ru') || a.title.localeCompare(b.title, 'ru');
      case 'album':
        return a.album.localeCompare(b.album, 'ru') || (a.discNo ?? 0) - (b.discNo ?? 0) || (a.trackNo ?? 0) - (b.trackNo ?? 0);
      case 'duration':
        return a.duration - b.duration;
      case 'bpm':
        return (a.analysis.bpm ?? 0) - (b.analysis.bpm ?? 0);
      case 'plays':
        return a.playCount - b.playCount;
      case 'updated':
        return (a.updatedAt ?? a.addedAt) - (b.updatedAt ?? b.addedAt);
      case 'skipRate': {
        const rate = (t: Track) => t.skipCount / Math.max(1, t.playCount + t.skipCount);
        return rate(a) - rate(b);
      }
      case 'added':
      default:
        return a.addedAt - b.addedAt;
    }
  };
  s.sort((a, b) => cmp(a, b) * dir);
  return s;
}

export function LibraryPage() {
  const { tr, language } = useT();
  const isEn = language === 'en';
  const { parts, query } = useRoute();
  const tab = parts[1] ?? 'playlists';
  const group = query.get('group') ?? '';
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string>();
  const [playlist, setPlaylist] = useState('');
  const [savingHidden, setSavingHidden] = useState(false);
  const playlists = useApp(state => state.playlists);
  const blocked = useApp(state => state.hiddenTracks);
  const blacklist = tab === 'blacklist';
  const facet = tab === 'genres' ? 'genre' : tab === 'folders' ? 'folder' : null;
  const setBlockedTracks = async (ids: string[]) => {
    setSavingHidden(true);
    try {
      await useApp.getState().setTracksHidden(ids, !blacklist);
      setSelected(new Set()); setAnchor(undefined);
    } catch (error) {
      useApp.getState().toast((error as Error).message, 'error');
    } finally { setSavingHidden(false); }
  };
  const order = useApp((s) => s.order);
  const map = useApp((s) => s.tracks);
  const loaded = useApp((s) => s.loaded);
  const tracks = useMemo(() => order.map(id => map.get(id)!).filter(Boolean), [order, map]);
  const all = useMemo(() => blacklist ? tracks : tracks.filter(t =>
    t.sourceKind === 'linked' || t.sourceKind === 'managed' || t.pinned || t.reaction > 0), [tracks, blacklist]);
  const likedCount = all.filter(t => t.reaction > 0).length;
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'added', dir: -1 });
  const [filters, setFilters] = useState<Set<Filter>>(new Set());
  const [bpmMin, setBpmMin] = useState('');
  const [bpmMax, setBpmMax] = useState('');
  const [energyBand, setEnergyBand] = useState<EnergyBand>('');
  const [camelotFilter, setCamelotFilter] = useState('');
  const [dupsOpen, setDupsOpen] = useState(false);
  const retainedLiked = useRef<Set<string>>(new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (tab === 'search') searchRef.current?.focus();
  }, [tab]);

  const camelotOptions = useMemo(() => {
    const set = new Set<string>();
    for (const t of all) if (t.analysis.camelot) set.add(t.analysis.camelot);
    return [...set].sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b));
  }, [all]);

  const filtered = useMemo(() => {
    let l = all.filter(t => (blacklist ? blocked.has(t.id) : !blocked.has(t.id)) &&
      (!facet || !group || libraryFacet(t, facet).includes(group)) && matches(t, q));
    if (filters.has('liked')) {
      for (const t of l) if (t.reaction > 0) retainedLiked.current.add(t.id);
      l = l.filter((t) => t.reaction > 0 || retainedLiked.current.has(t.id));
    } else {
      retainedLiked.current.clear();
    }
    if (filters.has('nodislike')) l = l.filter((t) => t.reaction >= 0);
    if (filters.has('analyzed')) l = l.filter((t) => t.analysis.status === 'done');
    if (filters.has('beat')) l = l.filter((t) => !!t.analysis.bpm);
    if (filters.has('issues')) l = l.filter((t) => t.status !== 'ok' || t.analysis.status === 'error');
    const minB = bpmMin.trim() ? Number(bpmMin) : null;
    const maxB = bpmMax.trim() ? Number(bpmMax) : null;
    if (minB !== null && Number.isFinite(minB)) l = l.filter((t) => (t.analysis.bpm ?? 0) >= minB);
    if (maxB !== null && Number.isFinite(maxB)) l = l.filter((t) => !!t.analysis.bpm && t.analysis.bpm <= maxB);
    if (energyBand === 'chill') l = l.filter((t) => typeof t.analysis.energy === 'number' && t.analysis.energy < 0.4);
    else if (energyBand === 'mid') l = l.filter((t) => typeof t.analysis.energy === 'number' && t.analysis.energy >= 0.4 && t.analysis.energy < 0.7);
    else if (energyBand === 'high') l = l.filter((t) => typeof t.analysis.energy === 'number' && t.analysis.energy >= 0.7);
    if (camelotFilter) l = l.filter((t) => t.analysis.camelot === camelotFilter);
    return sortTracks(l, sort.key, sort.dir);
  }, [all, q, filters, bpmMin, bpmMax, energyBand, camelotFilter, sort, blacklist, blocked, facet, group]);
  useEffect(() => { setSelected(new Set()); setAnchor(undefined); }, [tab, group]);
  const visibleSelected = filtered.filter(t => selected.has(t.id)).map(t => t.id);
  const roomCtx = useOptionalListenRoom();
  const inRoom = useRoomStore((s) => Boolean(s.room && s.membership));
  const selection = selecting ? {
    ids: selected,
    toggle: (id: string, range: boolean) => {
      const a = anchor ? filtered.findIndex(t => t.id === anchor) : -1;
      const b = filtered.findIndex(t => t.id === id);
      const ids = range && a >= 0 ? filtered.slice(Math.min(a, b), Math.max(a, b) + 1).map(t => t.id) : [id];
      setSelected(previous => {
        const next = new Set(previous);
        for (const key of ids) { if (previous.has(id)) next.delete(key); else next.add(key); }
        return next;
      });
      setAnchor(id);
    },
    toggleAll: () => setSelected(previous => {
      const next = new Set(previous), remove = filtered.every(t => previous.has(t.id));
      for (const track of filtered) { if (remove) next.delete(track.id); else next.add(track.id); }
      return next;
    }),
  } : undefined;

  const activeFilterCount = filters.size + (bpmMin.trim() ? 1 : 0) + (bpmMax.trim() ? 1 : 0) + (energyBand ? 1 : 0) + (camelotFilter ? 1 : 0);

  const toggle = (f: Filter) => {
    const n = new Set(filters);
    if (n.has(f)) n.delete(f);
    else n.add(f);
    setFilters(n);
  };
  const onSort = (k: SortKey) => setSort((s) => (s.key === k ? { key: k, dir: (s.dir * -1) as 1 | -1 } : { key: k, dir: k === 'added' || k === 'plays' ? -1 : 1 }));
  const total = filtered.reduce((a, t) => a + t.duration, 0);
  const playableOk = filtered.filter((t) => t.status === 'ok');
  const playable = playableOk.some((t) => t.reaction >= 0) ? playableOk.filter((t) => t.reaction >= 0) : playableOk;

  return (
    <div className="main-inner library-studio collection-studio">
      <header className="library-masthead">
        <div className="library-masthead-copy"><h1 className="page-title">{isEn ? <>Your<br /><span>collection.</span></> : <>Ваша<br /><span>коллекция.</span></>}</h1><p className="studio-lead">{tr('Любимое и ваши плейлисты', 'Liked songs and your playlists')}</p><div className="stat-row">
        <span>{tab === 'playlists' ? tr(`Плейлисты · ${playlists.length}`, `Playlists · ${playlists.length}`) : tracksWord(all.length)}</span>
        <span>{tab === 'playlists' ? tr(`Любимое · ${likedCount}`, `Liked · ${likedCount}`) : fmtTotal(all.reduce((a, t) => a + t.duration, 0))}</span>
        </div></div>
        <SleeveScene tracks={all.filter(t => t.coverUrl).slice(0, 3)} />
      </header>
      <div className="tabs" style={{ marginTop: 16 }} role="tablist">
        {[
          ['playlists', tr('Плейлисты', 'Playlists')],
          ['tracks', tr('Сохранённые', 'Saved')],
          ['albums', tr('Альбомы', 'Albums')],
          ['artists', tr('Исполнители', 'Artists')],
          ['genres', tr('Жанры', 'Genres')],
          ['folders', tr('Папки', 'Folders')],
          ['blacklist', tr('Скрытые', 'Hidden')],
        ].map(([id, label]) => (
          <a key={id} role="tab" aria-selected={tab === id || (id === 'tracks' && tab === 'search')} className={`chip ${tab === id || (id === 'tracks' && tab === 'search') ? 'on' : ''}`} href={`#/library/${id}`}>
            {label}
          </a>
        ))}
      </div>
      {tab === 'playlists' ? <PlaylistShelf likedCount={likedCount} /> : loaded && all.length === 0 ? (
        <div className="empty" style={{ marginTop: 24 }}>
          <h2>{tr('Нет сохранённых треков', 'No saved tracks')}</h2>
          <p>{tr('Перетащите сюда файлы или папку, либо выберите их кнопками ниже.', 'Drop audio files or a folder here, or pick them below.')}</p>
          <ImportActions />
        </div>
      ) : tab === 'albums' ? (
        <><PotentialDuplicateNames tracks={all} kind="album" /><Albums all={all.filter(t => !blocked.has(t.id))} /></>
      ) : tab === 'artists' ? (
        <><PotentialDuplicateNames tracks={all} kind="artist" /><Artists all={all.filter(t => !blocked.has(t.id))} /></>
      ) : facet && !group ? (
        <LibraryGroups all={all.filter(t => !blocked.has(t.id))} facet={facet} />
      ) : (
        <>
          {facet && group && <a className="context-link" href={`#/library/${tab}`}>← {facet === 'genre' ? tr('Все жанры', 'All genres') : tr('Все папки', 'All folders')} · {group}</a>}
          <div className="toolbar">
            <label className="search">
              <MagnifyingGlass size={18} />
              <span className="sr-only">{tr('Поиск в коллекции', 'Search collection')}</span>
              <input ref={searchRef} type="search" placeholder={tr('Название, исполнитель, альбом, жанр', 'Title, artist, album, genre')} value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
            <select className="select" aria-label={tr('Сортировка', 'Sort by')} value={`${sort.key}:${sort.dir}`} onChange={(e) => {
              const [k, d] = e.target.value.split(':');
              setSort({ key: k as SortKey, dir: Number(d) as 1 | -1 });
            }}>
              <option value="added:-1">{tr('Сначала новые', 'Newest first')}</option>
              <option value="added:1">{tr('Сначала старые', 'Oldest first')}</option>
              <option value="updated:-1">{tr('Недавно изменённые', 'Recently updated')}</option>
              <option value="title:1">{tr('По названию', 'By title')}</option>
              <option value="artist:1">{tr('По исполнителю', 'By artist')}</option>
              <option value="album:1">{tr('По альбому', 'By album')}</option>
              <option value="bpm:1">{tr('По темпу', 'By tempo (BPM)')}</option>
              <option value="duration:1">{tr('По длительности', 'By duration')}</option>
              <option value="plays:-1">{tr('Чаще слушаю', 'Most played')}</option>
              <option value="skipRate:-1">{tr('Чаще пропускаю', 'Most skipped')}</option>
            </select>
            <button className="btn btn-primary btn-sm" disabled={!playable.length} onClick={() => void controller.playTracks(playable.map((t) => t.id), 0, { type: 'library', label: q ? `${tr('Поиск', 'Search')} «${q}»` : tr('Коллекция', 'Collection') })}>
              <Play size={16} weight="fill" /> {tr('Слушать', 'Play')}
            </button>
            <button
              className="btn btn-secondary btn-sm"
              disabled={!playable.length}
              onClick={() => {
                if (!controller.state.shuffle) controller.toggleShuffle();
                void controller.playTracks(playable.map((t) => t.id), Math.floor(Math.random() * playable.length), { type: 'library', label: tr('Коллекция', 'Collection') });
              }}
            >
              <Shuffle size={16} /> {tr('Вперемешку', 'Shuffle')}
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setDupsOpen(true)}>
              <Copy size={16} /> {tr('Дубликаты', 'Duplicates')}
            </button>
          </div>
          <BatchAnalysisBanner onShowIssues={() => setFilters(new Set(['issues']))} />
          <details className="studio-filters">
            <summary>{tr('Уточнить подборку', 'Refine selection')} {activeFilterCount > 0 && <span>{activeFilterCount}</span>}</summary>
            <div className="tabs" aria-label={tr('Фильтры', 'Filters')}>
              {(
                [
                  ['liked', tr('Любимое', 'Liked')],
                  ['nodislike', tr('Без «не нравится»', 'Hide disliked')],
                  ['analyzed', tr('Анализ готов', 'Analyzed')],
                  ['beat', tr('С ритмом', 'Has beat grid')],
                  ['issues', tr('Проблемы', 'Issues')],
                ] as [Filter, string][]
              ).map(([f, l]) => (
                <button key={f} className="chip" aria-pressed={filters.has(f)} onClick={() => toggle(f)} style={{ height: 28, fontSize: 12 }}>
                  {l}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginTop: 10 }}>
              <label className="caption muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                BPM:
                <input
                  type="number"
                  className="input"
                  placeholder={tr('от', 'min')}
                  value={bpmMin}
                  onChange={(e) => setBpmMin(e.target.value)}
                  style={{ width: 72, height: 30, padding: '0 8px', fontSize: 12 }}
                  aria-label={tr('Минимальный BPM', 'Min BPM')}
                />
                <span>–</span>
                <input
                  type="number"
                  className="input"
                  placeholder={tr('до', 'max')}
                  value={bpmMax}
                  onChange={(e) => setBpmMax(e.target.value)}
                  style={{ width: 72, height: 30, padding: '0 8px', fontSize: 12 }}
                  aria-label={tr('Максимальный BPM', 'Max BPM')}
                />
              </label>
              <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }} role="group" aria-label={tr('Энергия', 'Energy')}>
                {(
                  [
                    ['chill', tr('Спокойные', 'Chill')],
                    ['mid', tr('Средние', 'Mid')],
                    ['high', tr('Энергичные', 'Energetic')],
                  ] as const
                ).map(([band, label]) => (
                  <button
                    key={band}
                    type="button"
                    className="chip"
                    style={{ height: 28, fontSize: 12 }}
                    aria-pressed={energyBand === band}
                    onClick={() => setEnergyBand(energyBand === band ? '' : band)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {camelotOptions.length > 0 && (
                <select
                  className="select"
                  aria-label={tr('Тональность Camelot', 'Camelot key')}
                  value={camelotFilter}
                  onChange={(e) => setCamelotFilter(e.target.value)}
                  style={{ height: 30, fontSize: 12 }}
                >
                  <option value="">{tr('Все тональности', 'All keys')}</option>
                  {camelotOptions.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              )}
              {activeFilterCount > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setFilters(new Set());
                    setBpmMin('');
                    setBpmMax('');
                    setEnergyBand('');
                    setCamelotFilter('');
                  }}
                >
                  {tr('Сбросить фильтры', 'Reset filters')}
                </button>
              )}
            </div>
          </details>
          {dupsOpen && <DuplicatesModal onClose={() => setDupsOpen(false)} />}
          <div className="library-selection toolbar">
            <button type="button" className="btn btn-ghost btn-sm" aria-pressed={selecting} onClick={() => {
              setSelecting(!selecting); setSelected(new Set()); setAnchor(undefined);
            }}>{selecting ? tr('Готово', 'Done') : tr('Выбрать треки', 'Select tracks')}</button>
            {selecting && <><span className="caption muted">{tr('Выбрано', 'Selected')} {visibleSelected.length}</span>
              {!blacklist && <button className="btn btn-secondary btn-sm" disabled={!visibleSelected.length} onClick={() => {
                if (inRoom && roomCtx) {
                  const picks = visibleSelected.slice(0, 15).map((id) => useApp.getState().tracks.get(id)).filter((t): t is Track => !!t && t.status === 'ok');
                  void (async () => {
                    for (let i = 0; i < picks.length; i++) {
                      const ok = await roomCtx.enqueueToRoom(roomTrackFromLibrary(picks[i]), { silentToast: i < picks.length - 1 });
                      if (ok && roomCtx.isHost) controller.addToQueue([picks[i].id]);
                    }
                  })();
                } else {
                  controller.addToQueue(visibleSelected);
                }
              }}>{inRoom ? tr('В очередь комнаты', 'Queue in room') : tr('В очередь', 'Queue')}</button>}
              <button className="btn btn-secondary btn-sm" disabled={!visibleSelected.length || savingHidden} onClick={() => void setBlockedTracks(visibleSelected)}>
                {blacklist ? tr('Вернуть в медиатеку', 'Restore to library') : tr('Скрыть из медиатеки', 'Hide from library')}
              </button>
              {!blacklist && playlists.length > 0 && <><select className="select" aria-label={tr('Плейлист для выбранных треков', 'Playlist for selected tracks')} value={playlist} onChange={event => setPlaylist(event.target.value)}>
                <option value="">{tr('Выбрать плейлист', 'Choose playlist')}</option>{playlists.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select><button className="btn btn-secondary btn-sm" disabled={!playlist || !visibleSelected.length} onClick={() => void api.addToPlaylist(playlist, visibleSelected)
                .then(() => useApp.getState().toast(tr('Треки добавлены в плейлист', 'Tracks added to playlist'), 'success'))
                .catch(error => useApp.getState().toast((error as Error).message, 'error'))}>{tr('Добавить', 'Add')}</button></>}
            </>}
          </div>
          <p className="caption dim" style={{ margin: '10px 0 0' }}>
            {tracksWord(filtered.length)} · {fmtTotal(total)}
          </p>
          <TrackList
            tracks={filtered}
            selection={selection}
            sort={sort}
            onSort={onSort}
            numbered={false}
            emptyText={q ? tr(`По запросу «${q}» ничего не нашлось`, `No matches for "${q}"`) : tr('Нет треков с такими фильтрами', 'No tracks match these filters')}
            onPlay={(i) => void controller.playTracks(filtered.map((t) => t.id), i, { type: 'library', label: q ? `${tr('Поиск', 'Search')} «${q}»` : tr('Коллекция', 'Collection') })}
          />
        </>
      )}
    </div>
  );
}

function libraryFacet(track: Track, facet: 'genre' | 'folder'): string[] {
  if (facet === 'folder') return track.folder ? [track.folder] : [];
  const genres = track.genre?.split(/\s*;\s*/).filter(Boolean);
  return genres?.length ? genres : ['Без жанра'];
}

function LibraryGroups({ all, facet }: { all: Track[]; facet: 'genre' | 'folder' }) {
  const { tr } = useT();
  const groups = new Map<string, Track[]>();
  for (const track of all) for (const value of libraryFacet(track, facet)) {
    const items = groups.get(value) ?? [];
    items.push(track); groups.set(value, items);
  }
  return <section className="library-facet">
    {groups.size ? [...groups].sort(([a], [b]) => a.localeCompare(b, 'ru')).map(([name, tracks]) =>
      <button key={name} title={name} onClick={() => go(`/library/${facet === 'genre' ? 'genres' : 'folders'}?${new URLSearchParams({group: name})}`)}>
        <Cover url={tracks.find(t => t.coverUrl)?.coverUrl} seed={name} size={48} />
        <span><strong>{facet === 'folder' ? name.split(/[\\/]/).at(-1) || name : name}</strong><small>{tracksWord(tracks.length)}</small></span>
      </button>) : <p className="muted">{tr('Здесь появятся папки с локальными треками.', 'Folders with local tracks will appear here.')}</p>}
  </section>;
}

function PotentialDuplicateNames({ tracks, kind }: { tracks: Track[]; kind: 'artist' | 'album' }) {
  const { tr } = useT();
  const names = new Map<string, Set<string>>();
  const normalized = (name: string) => name.normalize('NFKD').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '');
  for (const track of tracks) for (const name of kind === 'artist' ? trackArtists(track).map(item => item.name) : [track.album]) {
    const key = normalized(name);
    if (!key || kind === 'album' && !track.artist) continue;
    const scoped = kind === 'album' ? normalized(track.albumArtist || track.artist) + '/' + key : key;
    const list = names.get(scoped) ?? new Set<string>();
    list.add(name); names.set(scoped, list);
  }
  const duplicates = [...names.values()].filter(group => group.size > 1);
  return duplicates.length ? <details className="studio-filters">
    <summary>{tr('Похожие названия', 'Similar names')} · {duplicates.length}</summary>
    <ul>{duplicates.slice(0, 30).map((group, i) => <li key={i}>{[...group].map((name, k) =>
      <span key={name}>{k > 0 ? ' / ' : ''}<a href={`#/search?${new URLSearchParams({q: name, src: 'local'})}`}>{name}</a></span>)}</li>)}</ul>
  </details> : null;
}

function Albums({ all }: { all: Track[] }) {
  const { tr } = useT();
  const albums = useMemo(() => {
    const m = new Map<string, Track[]>();
    for (const t of all) {
      if (!t.album) continue;
      const k = `${t.albumArtist || t.artist}\u0000${t.album}`;
      m.set(k, [...(m.get(k) ?? []), t]);
    }
    return [...m.entries()].sort((a, b) => a[1][0].album.localeCompare(b[1][0].album, 'ru'));
  }, [all]);
  if (!albums.length) return <p className="muted" style={{ marginTop: 24 }}>{tr('У треков нет сведений об альбомах.', 'No album metadata in tracks.')}</p>;
  return (
    <div className="grid" style={{ marginTop: 20 }}>
      {albums.map(([k, list]) => {
        const t = list.find((x) => x.coverUrl) ?? list[0];
        return (
          <a key={k} className="card" href={albumHref(t.albumArtist || t.artist, t.album)}>
            <Cover url={t.coverUrl} seed={t.album} />
            <div style={{ minWidth: 0 }}>
              <div className="card-title ellipsis">{t.album}</div>
              <div className="card-sub ellipsis">
                {t.year ? `${t.year} · ` : ''}
                {t.albumArtist || t.artist}
              </div>
            </div>
          </a>
        );
      })}
    </div>
  );
}

function Artists({ all }: { all: Track[] }) {
  const { tr } = useT();
  const artists = useMemo(() => {
    const m = new Map<string, Track[]>();
    for (const t of all) {
      const names = trackArtists(t).map(a => a.name);
      for (const name of names.length ? names : [tr('Неизвестный исполнитель', 'Unknown artist')]) {
        const list = m.get(name);
        if (list) list.push(t); else m.set(name, [t]);
      }
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], 'ru'));
  }, [all, tr]);
  return (
    <div className="grid" style={{ marginTop: 20 }}>
      {artists.map(([name, list]) => {
        const t = list.find((x) => x.coverUrl) ?? list[0];
        return (
          <a key={name} className="card" href={artistHref(name)}>
            <Cover url={t.coverUrl} seed={name} round />
            <div style={{ minWidth: 0, textAlign: 'center' }}>
              <div className="card-title ellipsis">{name}</div>
              <div className="card-sub">{tracksWord(list.length)}</div>
            </div>
          </a>
        );
      })}
    </div>
  );
}

export function CollectionHeader({ kind, title, sub, cover, seed, round, onPlay, onShuffle, children, disabled = false }: { kind: string; title: string; sub: string; cover: string | null; seed: string; round?: boolean; onPlay: () => void; onShuffle: () => void; children?: React.ReactNode; disabled?: boolean }) {
  const { tr } = useT();
  const liked = seed === 'liked-collection';
  return (
    <header className={`collection-masthead ${liked ? 'collection-loved' : ''}`}>
      <div className="page-head">
        <div className="collection-object">{liked ? <SleeveScene liked /> : <div className="collection-sleeve"><span className="collection-record" /><Cover url={cover} seed={seed} round={round} /></div>}</div>
        <div className="collection-copy" style={{ minWidth: 0 }}>
          <div className="studio-kicker">
            {kind}
          </div>
          <h1 className="page-title">{title}</h1>
          <p className="collection-tagline">{liked ? tr('То, что хочется слушать снова.', 'Tracks you want to replay.') : kind === 'Плейлист' || kind === 'Playlist' ? tr('Собрано вами. Звучит по-особенному.', 'Curated by you. Sounds unique.') : tr('Включите и останьтесь в моменте.', 'Press play and stay in the moment.')}</p>
          <div className="small muted">{sub}</div>
        </div>
      </div>
      <div className="toolbar">
        <button className="play-circle lg" aria-label={`${tr('Слушать', 'Play')}: ${title}`} onClick={onPlay} disabled={disabled}>
          <Play size={28} weight="fill" />
        </button>
        <button className="icon-btn" style={{ width: 48, height: 48 }} aria-label={tr('Слушать вперемешку', 'Shuffle')} onClick={onShuffle} disabled={disabled}>
          <Shuffle size={26} />
        </button>
        {children}
      </div>
    </header>
  );
}

function PlaylistShelf({ likedCount }: { likedCount: number }) {
  const pins = useApp(s => s.sidebarPlaylistIds);
  const togglePin = useApp(s => s.togglePlaylistPin);
  const { tr } = useT();
  const playlists = useApp((s) => s.playlists);
  const toast = useApp((s) => s.toast);
  const [creating, setCreating] = useState(false);
  const [presets, setPresets] = useState<SmartPlaylistPreset[]>([]);
  const [smartList, setSmartList] = useState<{ id: string; name: string; rules: SmartRules }[]>([]);
  const [busySmart, setBusySmart] = useState<string | null>(null);

  const loadSmart = () => {
    void api.smartPlaylistPresets().then((r) => setPresets(r.presets ?? [])).catch(() => {});
    void api.smartPlaylists().then((r) => setSmartList(r.playlists ?? [])).catch(() => {});
  };

  useEffect(() => {
    loadSmart();
  }, []);

  const createFromPreset = async (preset: SmartPlaylistPreset) => {
    setBusySmart(preset.id);
    try {
      const created = await api.saveSmartPlaylist({ name: preset.name, rules: preset.rules });
      loadSmart();
      const detail = await api.smartPlaylist(created.id);
      if (detail.tracks.length) {
        await controller.playTracks(detail.tracks, 0, { type: 'playlist', label: preset.name });
      } else {
        toast(tr(`Умный плейлист «${preset.name}» сохранён (подходящих треков пока нет)`, `Smart playlist "${preset.name}" saved (no matching tracks yet)`), 'info');
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusySmart(null);
    }
  };

  const playSmart = async (id: string, name: string) => {
    setBusySmart(id);
    try {
      const detail = await api.smartPlaylist(id);
      if (!detail.tracks.length) {
        toast(tr(`В «${name}» пока нет подходящих треков`, `No matching tracks in "${name}" yet`), 'info');
        return;
      }
      await controller.playTracks(detail.tracks, 0, { type: 'playlist', label: name });
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusySmart(null);
    }
  };

  return (
    <section className="playlist-shelf" aria-label={tr('Мои плейлисты', 'My playlists')}>
      <div className="section-head">
        <div>
          <h2 className="section-title">{tr('Собрано вами', 'Curated by you')}</h2>
          <p className="small muted">{tr('Нажмите на булавку, чтобы закрепить плейлист на боковой панели.', 'Use the pin to keep a playlist in the sidebar.')}</p>
        </div>
        <button className="btn btn-primary" onClick={() => setCreating(true)}>
          <Plus size={18} /> {tr('Создать', 'Create')}
        </button>
      </div>
      <div className="studio-playlists">
        <a className="studio-playlist-card" href="#/liked">
          <div className="playlist-card-art">
            <span className="playlist-card-layer" />
            <div className="cover collection-heart"><Heart size="42%" weight="fill" /></div>
            <span className="playlist-card-arrow"><ArrowUpRight size={22} /></span>
          </div>
          <h3>{tr('Любимое', 'Liked songs')}</h3>
          <span>{tracksWord(likedCount)}</span>
        </a>
        {playlists.map(pl => {
          const pinned = !!pins?.includes(pl.id);
          const action = pinned ? tr('Открепить от боковой панели', 'Unpin from sidebar') : tr('Закрепить на боковой панели', 'Pin to sidebar');
          return <div key={pl.id} className="collection-playlist">
          <a className="studio-playlist-card" href={`#/playlist/${pl.id}`}>
            <div className="playlist-card-art">
              <span className="playlist-card-layer" />
              <Cover url={pl.coverUrl} seed={pl.id} />
              <span className="playlist-card-arrow"><ArrowUpRight size={22} /></span>
            </div>
            <h3>{pl.name}</h3>
            <span>{tracksWord(pl.count)}</span>
          </a>
          <button className="icon-btn collection-pin" aria-label={action + ' · ' + pl.name} title={action}
            aria-pressed={pinned} onClick={() => togglePin(pl.id)}>
            <PushPin size={18} weight={pinned ? 'fill' : 'regular'} />
          </button>
          </div>;
        })}
        <button className="playlist-create-card" onClick={() => setCreating(true)}>
          <span><Plus size={28} weight="light" /></span>
          <strong>{tr('Новый плейлист', 'New playlist')}</strong>
          <span>{tr('Создать плейлист', 'Create playlist')}</span>
        </button>
      </div>
      {!playlists.length && <p className="studio-note"><Stack size={17} /> {tr('Добавляйте музыку в плейлист через меню трека.', 'Add tracks to playlists via any track menu.')}</p>}

      {(presets.length > 0 || smartList.length > 0) && (
        <div style={{ marginTop: 32 }}>
          <h2 className="section-title" style={{ fontSize: 19, marginBottom: 6 }}>
            <Sparkle size={18} style={{ verticalAlign: 'middle', marginRight: 6, color: 'var(--accent-soft)' }} />
            {tr('Умные плейлисты', 'Smart playlists')}
          </h2>
          <p className="small muted" style={{ marginBottom: 12 }}>
            {tr('Автоматические подборки по темпу (BPM), энергии и тональности Camelot.', 'Auto-generated mixes by tempo (BPM), energy, and Camelot key.')}
          </p>
          {presets.length > 0 && (
            <div className="smart-presets-row">
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="smart-preset-card"
                  disabled={busySmart === preset.id}
                  onClick={() => void createFromPreset(preset)}
                >
                  <strong className="small">{preset.name}</strong>
                  <span className="caption muted">{preset.description}</span>
                </button>
              ))}
            </div>
          )}
          {smartList.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 12 }}>
              {smartList.map((sp) => (
                <div key={sp.id} className="dup-track-row">
                  <button
                    type="button"
                    style={{ textAlign: 'left', flex: 1, minWidth: 0 }}
                    disabled={busySmart === sp.id}
                    onClick={() => void playSmart(sp.id, sp.name)}
                  >
                    <strong className="small">{sp.name}</strong>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`${tr('Удалить умный плейлист', 'Delete smart playlist')} ${sp.name}`}
                    onClick={async () => {
                      await api.deleteSmartPlaylist(sp.id);
                      loadSmart();
                    }}
                  >
                    <Trash size={16} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {creating && (
        <PromptModal
          title={tr('Новый плейлист', 'New playlist')}
          label={tr('Название', 'Name')}
          confirm={tr('Создать', 'Create')}
          onClose={() => setCreating(false)}
          onSubmit={async (name) => {
            const pl = await api.createPlaylist(name);
            await useApp.getState().loadPlaylists();
            location.hash = `/playlist/${pl.id}`;
          }}
        />
      )}
    </section>
  );
}

export function AlbumPage() {
  const { tr } = useT();
  const { parts } = useRoute();
  const [artist, album] = [parts[1], parts[2]];
  const order = useApp((s) => s.order);
  const map = useApp((s) => s.tracks);
  const currentId = useApp(s => s.player.queue[s.player.index]?.trackId);
  const automix = useApp((s) => s.settings?.automix);
  const hidden = useApp(s => s.hiddenTracks);
  const saveSettings = useApp((s) => s.saveSettings);
  const list = useMemo(
    () =>
      sortTracks(
        order.map((id) => map.get(id)!).filter((t) => t && !hidden.has(t.id) && t.album === album && ((t.albumArtist || t.artist) === artist || artist === '—')),
        'album',
        1,
      ),
    [order, map, album, artist, hidden],
  );
  const play = (i: number, shuffle = false) => {
    if (shuffle !== controller.state.shuffle) controller.toggleShuffle();
    void controller.playTracks(list.map((t) => t.id), i, { type: 'album', id: album, label: album });
  };
  if (!list.length) return <div className="main-inner"><p className="muted">{tr('Альбом не найден.', 'Album not found.')}</p></div>;
  const t = list.find((x) => x.coverUrl) ?? list[0];
  return (
    <div className="main-inner">
      <CollectionHeader kind={tr('Альбом', 'Album')} title={album} sub={`${artist} · ${t.year ?? ''} ${tracksWord(list.length)}, ${fmtTotal(list.reduce((a, x) => a + x.duration, 0))}`} cover={t.coverUrl} seed={album} onPlay={() => play(0)} onShuffle={() => play(Math.floor(Math.random() * list.length), true)}>
        <LikeAllTracks tracks={list} />
        <AlbumBooklet albumKey={localBookletKey(artist, album)} title={album} artist={artist}
          cover={t.coverUrl} year={t.year} currentId={currentId}
          tracks={list.map(track => ({ ...track, disc: track.discNo, number: track.trackNo, playable: track.status === 'ok' }))}
          onPlay={play} />
      </CollectionHeader>
      <div className="album-transitions-row">
        <span><strong>{tr('Переходы между треками', 'Track transitions')}</strong><span className="caption muted">{tr('Выключите, чтобы альбом звучал подряд, без наложения.', 'Turn off to play the album straight through without overlap.')}</span></span>
        <Switch checked={automix?.respectAlbums !== true} label={tr('Переходы между треками', 'Track transitions')}
          onChange={(on) => { if (automix) void saveSettings({ automix: { ...automix, respectAlbums: !on } }); }} />
      </div>
      <TrackList tracks={list} showAlbum={false} onPlay={(i) => play(i)} />
    </div>
  );
}

export function ArtistPage() {
  const { tr } = useT();
  const { parts } = useRoute();
  const artist = parts[1];
  const order = useApp((s) => s.order);
  const map = useApp((s) => s.tracks);
  const hidden = useApp(s => s.hiddenTracks);
  const yandex = useApp(isYandexConnected);
  const list = useMemo(() => sortTracks(order.map((id) => map.get(id)!).filter((t) => t && !hidden.has(t.id) && hasTrackArtist(t, artist)), 'album', 1),
    [order, map, artist, hidden]);
  const play = (i: number, shuffle = false) => {
    if (shuffle !== controller.state.shuffle) controller.toggleShuffle();
    void controller.playTracks(list.map((t) => t.id), i, { type: 'artist', id: artist, label: artist });
  };
  if (!list.length) return <div className="main-inner"><p className="muted">{tr('Исполнитель не найден.', 'Artist not found.')}</p></div>;
  const t = list.find((x) => x.coverUrl) ?? list[0];
  return (
    <div className="main-inner">
      <CollectionHeader kind={tr('Исполнитель', 'Artist')} title={artist} sub={tracksWord(list.length)} cover={t.coverUrl} seed={artist} round onPlay={() => play(0)} onShuffle={() => play(Math.floor(Math.random() * list.length), true)}>
        <button className="btn btn-ghost" onClick={() => void startArtistRadio(artist)}><Radio size={18} /> {tr('Радио по исполнителю', 'Artist radio')}</button>
        <LikeAllTracks tracks={list} />
        {(!desktop || yandex) && <a className="btn btn-ghost" href={searchHref(artist, 'artist')}>{tr('Найти в каталоге Яндекса', 'Find on Yandex Music')}</a>}
      </CollectionHeader>
      <TrackList tracks={list} onPlay={(i) => play(i)} />
    </div>
  );
}
