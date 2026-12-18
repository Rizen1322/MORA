import { compareTracks, orderPlaylist } from '../lib/playlist-order.ts';
import { exportPlaylistBackup } from '../lib/playlist-export.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PushPin, MagnifyingGlass, ArrowUpRight, ArrowDown, ArrowUp, DotsSixVertical, DotsThree, PencilSimple, Trash, ListNumbers, Check, X, Export, DownloadSimple, FileText } from '@phosphor-icons/react';
import { api, type HistoryItem, type MixExportStatus, type PlaylistDetail, type Track } from '../lib/api.ts';
import { fmtDate, fmtTime, fmtTotal, tracksWord } from '../lib/format.ts';
import { go, useRoute } from '../lib/router.ts';
import { controller, useApp } from '../store/app.ts';
import { isYandexConnected } from '../lib/yandex-connection.ts';
import { ConfirmModal, Cover, Menu, Modal, PromptModal } from '../components/common.tsx';
import { TrackList } from '../components/TrackList.tsx';
import { CollectionHeader } from './Library.tsx';
import { PlaylistMix } from '../components/PlaylistMix.tsx';
import { TransitionEditor } from '../components/TransitionEditor.tsx';
import { LikeAllTracks } from '../components/LikeAll.tsx';
import { desktop } from '../lib/desktop.ts';
import { useSpotifyConnection } from '../lib/spotify-connection.ts';
import { PlaylistPreparation } from '../components/PlaylistPreparation.tsx';
import { YandexPlaylistRefresh } from '../components/YandexPlaylistRefresh.tsx';
import { useT } from '../i18n/index.ts';
import { SpotifyMoraTracks } from '../components/SpotifyCollections.tsx';

function TrackOrder({ sort, setSort, liked = false }: { sort: string; setSort: (value: string) => void; liked?: boolean }) {
  const { tr } = useT();
  return <select className="select" aria-label={tr('Порядок треков', 'Track order')} value={sort} onChange={event => setSort(event.target.value)}>
    {!liked && <option value="">{tr('Как в плейлисте', 'Playlist order')}</option>}
    <option value="newest">{tr('Сначала недавно добавленные', 'Recently added first')}</option>
    <option value="oldest">{tr('Сначала давно добавленные', 'Oldest added first')}</option>
    <option value="title">{tr('По названию', 'Title')}</option>
    <option value="artist">{tr('По исполнителю', 'Artist')}</option>
    <option value="duration">{tr('По длительности', 'Duration')}</option>
  </select>;
}

export function PlaylistPage() {
  const { tr } = useT();
  const { parts } = useRoute();
  const id = parts[1];
  const pinned = useApp(s => s.sidebarPlaylistIds?.includes(id));
  const togglePin = useApp(s => s.togglePlaylistPin);
  const map = useApp((s) => s.tracks);
  const playlists = useApp((s) => s.playlists);
  const toast = useApp((s) => s.toast);
  const yandex = useApp(isYandexConnected);
  const { status: spotify, error: spotifyError } = useSpotifyConnection();
  const canRefreshYandex = !desktop || yandex;
  const [pl, setPl] = useState<PlaylistDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [modal, setModal] = useState<'rename' | 'delete' | null>(null);
  const [sort, setSort] = useState('');
  const [reorder, setReorder] = useState(false);
  const [drag, setDrag] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [mix, setMix] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [yandexRefresh, setYandexRefresh] = useState(false);
  const [transitionEntry, setTransitionEntry] = useState<number | null>(null);
  const [actions, setActions] = useState<{ x: number; y: number } | null>(null);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const loadRevision = useRef(0);

  const load = useCallback(async () => {
    const revision = ++loadRevision.current;
    try {
      const playlist = await api.playlist(id);
      if (revision !== loadRevision.current) return;
      setPl(playlist);
      setErr(null);
    } catch (e) {
      if (revision === loadRevision.current) setErr((e as Error).message);
    }
  }, [id]);
  useEffect(() => {
    void load();
    return () => { loadRevision.current++; };
  }, [load, playlists]);
  useEffect(() => { setQuery(''); setSort(''); setReorder(false); setMix(false); setErr(null); setYandexRefresh(false); }, [id]);

  const rows = useMemo(() => (pl?.entries ?? []).map((e) => ({ e, t: map.get(e.trackId) })).filter((r): r is { e: PlaylistDetail['entries'][number]; t: Track } => !!r.t), [pl, map]);
  const visibleRows = useMemo(() => {
    const term = query.toLocaleLowerCase('ru').trim();
    return orderPlaylist(rows.filter(({ t }) => (t.title + ' ' + t.artist).toLocaleLowerCase('ru').includes(term)), sort);
  }, [rows, query, sort]);
  const mixRows = useMemo(() => rows.map(({ e, t }) => ({ entryId: e.entryId, track: t })), [rows]);
  if (err) return <div className="main-inner"><p role="alert" className="muted">{err}</p><button className="btn btn-secondary" onClick={() => void load()}>{tr('Повторить', 'Retry')}</button></div>;
  if (!pl || pl.id !== id) return <div className="main-inner collection-skeleton" role="status" aria-label={tr('Загружаем плейлист', 'Loading playlist')}><i /><i /></div>;
  const tracks = rows.map((r) => r.t);
  const play = (i: number, shuffle = false) => {
    const selectedRows = reorder ? rows : visibleRows;
    const selected = selectedRows.map(r => r.t);
    if (!selected.length) return;
    if (shuffle !== controller.state.shuffle) controller.toggleShuffle();
    void controller.playTracks(selected.map((t) => t.id), i, { type: 'playlist', id: pl.id, label: pl.name }, selectedRows.map(r => r.e.entryId));
  };
  const playHeader = (shuffle = false) => {
    const selectedRows = reorder ? rows : visibleRows;
    const nonDisliked = selectedRows.filter((r) => r.t.reaction >= 0);
    const pool = nonDisliked.length ? nonDisliked : selectedRows;
    if (!pool.length) return;
    if (shuffle !== controller.state.shuffle) controller.toggleShuffle();
    const start = shuffle ? Math.floor(Math.random() * pool.length) : 0;
    void controller.playTracks(pool.map((r) => r.t.id), start, { type: 'playlist', id: pl.id, label: pl.name }, pool.map((r) => r.e.entryId));
  };
  const saveOrder = async (entryIds: number[]) => {
    setPl({ ...pl, entries: entryIds.map((eid) => pl.entries.find((x) => x.entryId === eid)!) });
    try { await api.reorderPlaylist(pl.id, entryIds); }
    catch (error) { toast(tr(`Не удалось сохранить порядок: ${(error as Error).message}`, `Could not save order: ${(error as Error).message}`), 'error'); await load(); }
  };
  const move = (from: number, to: number) => {
    if (to < 0 || to >= rows.length) return;
    const ids = rows.map((r) => r.e.entryId);
    const [x] = ids.splice(from, 1);
    ids.splice(to, 0, x);
    void saveOrder(ids);
  };
  const cover = tracks.find((t) => t.coverUrl)?.coverUrl ?? null;
  const spotifyCount = spotify?.connected ? pl.spotifyCount ?? 0 : 0;
  const hasHiddenTracks = !!desktop?.openSpotifyUrl && !!pl.spotifyCount && !spotifyCount;

  return (
    <div className="main-inner collection-studio playlist-studio">
      <a className="studio-back" href="#/library/playlists">{tr('Все плейлисты', 'All playlists')} <ArrowUpRight size={15} /></a>
      <CollectionHeader disabled={reorder ? !tracks.length : !visibleRows.length} kind={tr('Плейлист', 'Playlist')} title={pl.name} sub={tracks.length ? `${tracksWord(tracks.length + spotifyCount)}, ${fmtTotal(tracks.reduce((a, t) => a + t.duration, 0))}` : tracksWord(spotifyCount)} cover={cover} seed={pl.id} onPlay={() => tracks.length && playHeader(false)} onShuffle={() => tracks.length && playHeader(true)}>
        <button className="btn btn-secondary btn-sm" disabled={tracks.length < 2} onClick={() => setMix(true)}>{tr('Собрать микс', 'Build mix')}</button>
        <button className="btn btn-ghost btn-sm" disabled={tracks.length < 2} onClick={() => setExportOpen(true)}><Export size={16} /> {tr('Экспорт DJ-микса', 'Export DJ mix')}</button>
        {reorder && <button className="btn btn-ghost btn-sm" onClick={() => setReorder(false)}><Check size={16} /> {tr('Готово', 'Done')}</button>}
        <button ref={actionsTrigger} className="btn btn-ghost btn-sm" aria-label={tr('Действия с плейлистом', 'Playlist actions')} aria-expanded={!!actions} onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setActions(actions ? null : { x: r.left, y: r.bottom + 4 }); }}><DotsThree size={22} /> {tr('Ещё', 'More')}</button>
      </CollectionHeader>
      {actions && <Menu x={actions.x} y={actions.y} onClose={() => { setActions(null); actionsTrigger.current?.focus(); }}>
        {canRefreshYandex && <button role="menuitem" onClick={() => { setActions(null); setYandexRefresh(true); }}><ArrowDown size={18} /> {pl.yandexLinked ? tr('Проверить обновления из Яндекса', 'Check Yandex updates') : tr('Связать с плейлистом Яндекса', 'Link with Yandex playlist')}</button>}
        <button role="menuitem" onClick={() => togglePin(id)}><PushPin size={18} weight={pinned ? 'fill' : 'regular'} /> {pinned ? tr('Открепить от боковой панели', 'Unpin from sidebar') : tr('Закрепить на боковой панели', 'Pin to sidebar')}</button>
        <button role="menuitem" onClick={() => setModal('rename')}><PencilSimple size={18} /> {tr('Переименовать', 'Rename')}</button>
        <button role="menuitem" onClick={() => { setSort(''); setReorder(!reorder); }} disabled={tracks.length < 2}><ListNumbers size={18} /> {tr('Изменить порядок', 'Reorder')}</button>
        <button role="menuitem" onClick={() => setExportOpen(true)} disabled={tracks.length < 2}><Export size={18} /> {tr('Экспорт DJ-микса', 'Export DJ mix')}</button>
        {tracks.length > 0 && <LikeAllTracks tracks={tracks} menu />}
        <a role="menuitem" href={`/api/backup/playlists?playlist=${encodeURIComponent(id)}`} download="MORA-playlist.json" onClick={e => exportPlaylistBackup(e, id)}>{tr('Экспортировать JSON', 'Export JSON')}</a>
        <hr />
        <button role="menuitem" onClick={() => setModal('delete')}><Trash size={18} /> {tr('Удалить плейлист', 'Delete playlist')}</button>
      </Menu>}
      {canRefreshYandex && yandexRefresh && <YandexPlaylistRefresh key={`yandex-refresh:${pl.id}`} playlistId={pl.id} linked={!!pl.yandexLinked}
        onClose={() => setYandexRefresh(false)} onDone={() => {
          setYandexRefresh(false);
          void load();
          toast(tr('Плейлист Яндекс Музыки обновлён', 'Yandex Music playlist updated'));
        }} />}
      {desktop && tracks.length > 0 && <PlaylistPreparation key={pl.id} id={pl.id} />}
      {mix && (
        <PlaylistMix
          playlistId={pl.id}
          name={pl.name}
          rows={mixRows}
          onSorted={() => {
            void load();
            void useApp.getState().loadPlaylists();
          }}
          onClose={() => setMix(false)}
        />
      )}
      {exportOpen && <MixExportModal playlistId={pl.id} name={pl.name} onClose={() => setExportOpen(false)} />}
      {transitionEntry !== null && (() => { const at = rows.findIndex(r => r.e.entryId === transitionEntry); const a = rows[at], b = rows[at + 1]; return a && b ? <TransitionEditor key={`${id}:${a.e.entryId}:${b.e.entryId}`} from={a.t} to={b.t} edge={{ playlistId: id, fromItemId: a.e.entryId, toItemId: b.e.entryId }} onClose={() => setTransitionEntry(null)} /> : null; })()}
      {!tracks.length && !spotifyCount && <div className="studio-empty">
        {hasHiddenTracks ? !spotify && !spotifyError
          ? <p role="status">{tr('Проверяем подключение…', 'Checking connection…')}</p>
          : <><h2>{tr('Чтобы увидеть треки, подключите источник', 'Connect the source to see its tracks')}</h2><a className="btn btn-secondary" href="#/sources">{tr('Открыть источники', 'Open Sources')} <ArrowUpRight size={16} /></a></>
          : <><h2>{tr('У каждой истории есть первый трек', 'Every story starts with a track')}</h2><p>{tr('Добавьте музыку через меню «⋯» у трека.', 'Add music using the track "⋯" menu.')}</p><a className="btn btn-secondary" href="#/library/tracks">{tr('Выбрать из сохранённых', 'Choose from saved tracks')} <ArrowUpRight size={16} /></a></>}
      </div>}
      {tracks.length > 0 && !reorder && <div className="collection-search"><label className="search"><MagnifyingGlass size={18} /><span className="sr-only">{tr('Поиск в плейлисте', 'Search playlist')}</span><input type="search" placeholder={tr('Найти в плейлисте', 'Find in playlist')} value={query} onChange={e => setQuery(e.target.value)} /></label>
        <TrackOrder sort={sort} setSort={setSort} />
        <span className="caption dim">{tracksWord(visibleRows.length)}</span></div>}
      {reorder ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 8 }} aria-label={tr('Изменение порядка', 'Reorder tracks')}>
          {rows.map(({ e, t }, i) => (
            <div
              key={e.entryId}
              className={`q-item ${drag === i ? 'dragging' : ''}`}
              style={{ gridTemplateColumns: '20px 40px minmax(0,1fr) auto' }}
              draggable
              onDragStart={() => setDrag(i)}
              onDragOver={(ev) => ev.preventDefault()}
              onDrop={() => {
                if (drag !== null) move(drag, i);
                setDrag(null);
              }}
            >
              <span className="grip" aria-hidden="true">
                <DotsSixVertical size={16} weight="bold" />
              </span>
              <Cover url={t.coverUrl} seed={t.album || t.id} size={40} />
              <div style={{ minWidth: 0 }}>
                <div className="t-title ellipsis" style={{ fontSize: 14 }}>
                  {i + 1}. {t.title}
                </div>
                <div className="caption muted">{t.artist}</div>
              </div>
              <span style={{ display: 'flex' }}>
                <button className="icon-btn" aria-label={`${tr('Выше', 'Move up')}: ${t.title}`} disabled={i === 0} onClick={() => move(i, i - 1)}>
                  <ArrowUp size={16} />
                </button>
                <button className="icon-btn" aria-label={`${tr('Ниже', 'Move down')}: ${t.title}`} disabled={i === rows.length - 1} onClick={() => move(i, i + 1)}>
                  <ArrowDown size={16} />
                </button>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <TrackList
          tracks={visibleRows.map(r => r.t)}
          rowKey={(_, i) => String(visibleRows[i].e.entryId)}
          playlistId={pl.id}
          playlistEntryIds={visibleRows.map(r => r.e.entryId)}
          onPlay={(i) => play(i)}
          extraMenu={(_t, i) => (
            <>
            {!sort && import.meta.env.VITE_TRANSITION_EDITOR !== '0' && rows.findIndex(r => r.e.entryId === visibleRows[i].e.entryId) < rows.length - 1 && <button role="menuitem" onClick={() => setTransitionEntry(visibleRows[i].e.entryId)}><PencilSimple size={18} /> {tr('Редактировать переход к следующему', 'Edit transition to next')}</button>}
            <button
              role="menuitem"
              onClick={async () => {
                await api.removeFromPlaylist(pl.id, visibleRows[i].e.entryId);
                await load();
                await useApp.getState().loadPlaylists();
                toast(tr('Убрано из плейлиста', 'Removed from playlist'));
              }}
            >
              <X size={18} /> {tr('Убрать из плейлиста', 'Remove from playlist')}
            </button>
            </>
          )}
        />
      )}
      {spotifyCount > 0 && <SpotifyMoraTracks key={id} id={id} count={spotifyCount} />}
      {modal === 'rename' && (
        <PromptModal
          title={tr('Переименовать плейлист', 'Rename playlist')}
          label={tr('Название', 'Name')}
          initial={pl.name}
          confirm={tr('Сохранить', 'Save')}
          onSubmit={async (name) => {
            await api.renamePlaylist(pl.id, name);
            await useApp.getState().loadPlaylists();
            await load();
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'delete' && (
        <ConfirmModal
          title={tr('Удалить плейлист?', 'Delete playlist?')}
          text={tr(`Плейлист «${pl.name}» будет удалён. Треки останутся в медиатеке.`, `Playlist "${pl.name}" will be deleted. Tracks will remain in your library.`)}
          confirm={tr('Удалить', 'Delete')}
          danger
          onConfirm={async () => {
            await api.deletePlaylist(pl.id);
            await useApp.getState().loadPlaylists();
            go('/');
          }}
          onClose={() => setModal(null)}
        />
      )}
    </div>
  );
}

function MixExportModal({ playlistId, name, onClose }: { playlistId: string; name: string; onClose: () => void }) {
  const { tr } = useT();
  const [format, setFormat] = useState<'wav' | 'm4a' | 'mp3'>('m4a');
  const [jobId, setJobId] = useState<string | null>(null);
  const [polled, setPolled] = useState<MixExportStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const liveEvent = useApp((s) => (jobId ? s.mixExports[jobId] : undefined));
  const status = liveEvent ?? polled;

  useEffect(() => {
    if (!jobId) return;
    let alive = true;
    const poll = async () => {
      try {
        const res = await api.mixExportStatus(jobId);
        if (!alive) return;
        setPolled(res);
      } catch (e) {
        if (alive) setError((e as Error).message);
      }
    };
    void poll();
    const timer = setInterval(() => {
      if (status?.status !== 'done' && status?.status !== 'error') void poll();
    }, 1500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [jobId, status?.status]);

  const start = async () => {
    setBusy(true);
    setError('');
    setPolled(null);
    try {
      const res = await api.exportMix(playlistId, format);
      setJobId(res.jobId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const cancelOrClose = async () => {
    if (jobId && status?.status === 'running') {
      await api.deleteMixExport(jobId).catch(() => {});
    }
    onClose();
  };

  const pct = status ? Math.round((status.progress || 0) * 100) : 0;

  return (
    <Modal
      title={tr('Экспорт DJ-микса', 'Export DJ mix')}
      onClose={() => void cancelOrClose()}
      actions={
        <>
          <button className="btn btn-ghost" onClick={() => void cancelOrClose()}>
            {status?.status === 'running' ? tr('Отменить', 'Cancel') : tr('Закрыть', 'Close')}
          </button>
          {(!jobId || status?.status === 'error') && (
            <button className="btn btn-primary" disabled={busy} onClick={() => void start()}>
              {busy ? tr('Запускаем…', 'Starting…') : tr('Собрать файл', 'Render file')}
            </button>
          )}
        </>
      }
    >
      <p className="small muted">
        {tr(`Сводим весь плейлист «${name}» в единый непрерывный микс со всеми DJ-переходами и оглавлением треков.`, `Rendering "${name}" into one continuous mix with all AutoMix DJ transitions and cue sheet.`)}
      </p>
      {!jobId && (
        <div className="tabs" role="group" aria-label={tr('Формат экспорта', 'Export format')}>
          {(
            [
              ['m4a', 'M4A (AAC)'],
              ['mp3', 'MP3'],
              ['wav', tr('WAV (без сжатия)', 'WAV (uncompressed)')],
            ] as const
          ).map(([fmt, label]) => (
            <button key={fmt} className="chip" aria-pressed={format === fmt} onClick={() => setFormat(fmt)}>
              {label}
            </button>
          ))}
        </div>
      )}
      {error && <p role="alert" style={{ color: 'var(--danger)' }}>{error}</p>}
      {status && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }} className="small">
            <span>
              {status.status === 'done'
                ? tr('Микс готов к скачиванию', 'Mix is ready to download')
                : status.status === 'error'
                  ? `${tr('Ошибка', 'Error')}: ${status.error ?? tr('не удалось свести микс', 'failed to render mix')}`
                  : tr(`Сводим трек ${status.trackIndex} из ${status.totalTracks}…`, `Mixing track ${status.trackIndex} of ${status.totalTracks}…`)}
            </span>
            <strong className="tnum">{pct}%</strong>
          </div>
          <div className="progress">
            <i style={{ width: `${pct}%` }} />
          </div>
          {status.status === 'done' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
              <a className="btn btn-primary btn-sm" href={api.mixExportDownloadUrl(status.jobId)} download>
                <DownloadSimple size={16} /> {tr('Скачать аудио', 'Download audio')} (.{status.format})
              </a>
              <a className="btn btn-secondary btn-sm" href={api.mixExportTracklistUrl(status.jobId, 'cue')} download>
                <FileText size={16} /> {tr('Скачать .CUE', 'Download .CUE')}
              </a>
              <a className="btn btn-ghost btn-sm" href={api.mixExportTracklistUrl(status.jobId, 'txt')} download>
                <FileText size={16} /> {tr('Треклист .TXT', 'Tracklist .TXT')}
              </a>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

export function LikedPage() {
  const { tr } = useT();
  const order = useApp((s) => s.order);
  const map = useApp((s) => s.tracks);
  const retained = useRef<Map<string, number>>(new Map());
  const liked = useMemo(() => {
    const items: Track[] = [];
    for (const id of order) {
      const t = map.get(id);
      if (!t) continue;
      if (t.reaction > 0) {
        if (!retained.current.has(id)) retained.current.set(id, t.likedAt ?? t.addedAt);
        items.push(t);
      } else if (retained.current.has(id)) {
        items.push(t);
      }
    }
    return items.sort((a, b) => (retained.current.get(b.id) ?? b.likedAt ?? b.addedAt) - (retained.current.get(a.id) ?? a.likedAt ?? a.addedAt) || a.id.localeCompare(b.id));
  }, [order, map]);
  const activeLiked = liked.filter((t) => t.reaction > 0);
  const disliked = useMemo(() => order.map((id) => map.get(id)!).filter((t) => t && t.reaction < 0), [order, map]);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('newest');
  const [showDisliked, setShowDisliked] = useState(false);
  const filtered = liked.filter(t => `${t.title} ${t.artist}`.toLocaleLowerCase('ru').includes(query.toLocaleLowerCase('ru').trim()));
  if (sort === 'oldest') filtered.reverse();
  else if (sort !== 'newest') filtered.sort((a, b) => compareTracks(sort, a, b));
  const play = (i: number, shuffle = false) => {
    if (!filtered.length) return;
    if (shuffle !== controller.state.shuffle) controller.toggleShuffle();
    void controller.playTracks(filtered.map((t) => t.id), i, { type: 'liked', label: tr('Любимое', 'Liked') });
  };
  return (
    <div className="main-inner collection-studio liked-studio">
      <CollectionHeader disabled={!filtered.length} kind={tr('Коллекция', 'Collection')} title={tr('Любимое', 'Liked')} sub={`${tracksWord(activeLiked.length)} · ${fmtTotal(activeLiked.reduce((sum, t) => sum + t.duration, 0))}`} cover={null} seed="liked-collection" onPlay={() => filtered.length && play(0)} onShuffle={() => filtered.length && play(Math.floor(Math.random() * filtered.length), true)} />
      {liked.length > 0 && <div className="collection-search"><label className="search"><MagnifyingGlass size={18} /><span className="sr-only">{tr('Поиск в любимом', 'Search liked')}</span><input type="search" placeholder={tr('Найти то самое', 'Find a favorite')} value={query} onChange={e => setQuery(e.target.value)} /></label><TrackOrder sort={sort} setSort={setSort} liked /><span className="caption dim">{tracksWord(filtered.length)}</span></div>}
      <TrackList tracks={filtered} onPlay={(i) => play(i)} emptyText={query ? tr('Ничего не нашлось. Попробуйте другое название.', 'Nothing found. Try another query.') : tr('Отмечайте треки сердцем — здесь будет ваша личная коллекция.', 'Like tracks with the heart icon — your personal collection will appear here.')} />
      {disliked.length > 0 && (
        <details className="studio-disliked" open={showDisliked} onToggle={event => setShowDisliked(event.currentTarget.open)}>
          <summary>{tr('Не нравится', 'Disliked')} <span>{tracksWord(disliked.length)}</span></summary>
          <p className="caption dim">{tr('Эти треки не звучат в «Моей волне». Снимите отметку в меню трека.', 'These tracks are skipped in My Wave. Remove the dislike in the track menu.')}</p>
          {showDisliked && <TrackList tracks={disliked} onPlay={(i) => void controller.playTracks(disliked.map((t) => t.id), i, { type: 'liked', label: tr('Не нравится', 'Disliked') })} />}
        </details>
      )}
    </div>
  );
}

export function HistoryPage() {
  const { tr, language } = useT();
  const END_LABEL: Record<string, string> = language === 'en'
    ? { finished: 'finished', transition: 'AutoMix transition', skip: 'skipped', stop: 'stopped', error: 'error' }
    : { finished: 'дослушан', transition: 'AutoMix-переход', skip: 'пропущен', stop: 'остановлен', error: 'ошибка' };
  const map = useApp((s) => s.tracks);
  const [items, setItems] = useState<HistoryItem[] | null>(null);
  const [confirm, setConfirm] = useState(false);
  const current = useApp((s) => s.player.queue[s.player.index]?.trackId);
  useEffect(() => {
    void api.history(300).then((r) => setItems(r.items)).catch(() => setItems([]));
  }, [current]);
  return (
    <div className="main-inner">
      <h1 className="page-title">{tr('История', 'History')}</h1>
      {items && items.length > 0 && (
        <button className="btn btn-ghost btn-sm" onClick={() => setConfirm(true)} style={{ margin: '8px 0 16px' }}>
          {tr('Очистить историю', 'Clear history')}
        </button>
      )}
      {items === null ? null : items.length === 0 ? (
        <p className="muted">{tr('История пуста.', 'History is empty.')}</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {items.map((h) => {
            const t = map.get(h.trackId);
            if (!t) return null;
            return (
              <div key={h.id} className="track-row history-row">
                <button type="button" className="t-main" aria-label={`${tr('Слушать', 'Play')}: ${t.title}`}
                  onClick={() => void controller.playTracks([t.id], 0, { type: 'library', label: tr('История', 'History') })}>
                  <Cover className="thumb" url={t.coverUrl} seed={t.album || t.id} size={40} />
                  <span style={{ minWidth: 0 }}>
                    <div className="t-title ellipsis">{t.title}</div>
                    <div className="t-artist ellipsis">{t.artist}</div>
                  </span>
                </button>
                <span className="small col-album">{fmtDate(h.startedAt)}</span>
                <span className="small col-bpm">
                  <span className={`tag ${h.endReason === 'skip' ? 'warn' : h.endReason === 'transition' ? 'accent' : ''}`}>{END_LABEL[h.endReason ?? ''] ?? tr('играл', 'played')}</span>
                </span>
                <span className="small tnum col-dur">{fmtTime(h.playedMs / 1000)}</span>
              </div>
            );
          })}
        </div>
      )}
      {confirm && (
        <ConfirmModal
          title={tr('Очистить историю?', 'Clear history?')}
          text={tr('Записи о прослушиваниях будут удалены. «Моя волна» начнёт учиться заново, лайки сохранятся.', 'Listening history will be erased. My Wave will relearn your taste; likes will stay intact.')}
          confirm={tr('Очистить', 'Clear')}
          danger
          onConfirm={async () => {
            await api.clearHistory();
            setItems([]);
          }}
          onClose={() => setConfirm(false)}
        />
      )}
    </div>
  );
}
