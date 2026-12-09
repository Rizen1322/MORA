import { TrackArtists } from './TrackArtists.tsx';
import { useShallow } from 'zustand/react/shallow';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { DotsThree, Heart, Play, Pause, Warning, CircleNotch } from '@phosphor-icons/react';
import { api, type Track } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { trackAlbumHref } from '../lib/router.ts';
import { controller, useApp } from '../store/app.ts';
import { Cover, Equalizer } from './common.tsx';
import { TrackMenu } from './TrackMenu.tsx';
import { getLanguage, useT } from '../i18n/index.ts';

export type SortKey = 'title' | 'artist' | 'album' | 'added' | 'updated' | 'duration' | 'bpm' | 'plays' | 'skipRate';

const DEFAULT_ROW_HEIGHT = 56;
const COMPACT_ROW_HEIGHT = 48;

export interface TrackListProps {
  tracks: Track[];
  /** Called with the index the user wants to play from. */
  onPlay: (index: number) => void;
  showAlbum?: boolean;
  numbered?: boolean;
  sort?: { key: SortKey; dir: 1 | -1 };
  onSort?: (k: SortKey) => void;
  extraMenu?: (t: Track, index: number) => ReactNode;
  emptyText?: string;
  rowKey?: (t: Track, i: number) => string;
  playlistId?: string;
  playlistEntryIds?: number[];
  selection?: { ids: ReadonlySet<string>; toggle: (id: string, range: boolean) => void; toggleAll: () => void };
}

/** `mounted` re-subscribes once the list element exists (an empty list renders no element). */
function useScrollParent(ref: React.RefObject<HTMLElement | null>, mounted: boolean): number {
  const [tick, force] = useState(0);
  useEffect(() => {
    const main = ref.current?.closest('.main') as HTMLElement | null;
    if (!main) return;
    let raf = 0;
    const on = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => force((x) => x + 1));
    };
    const ro = new ResizeObserver(on);
    ro.observe(main);
    main.addEventListener('scroll', on, { passive: true });
    return () => {
      ro.disconnect();
      main.removeEventListener('scroll', on);
      cancelAnimationFrame(raf);
    };
  }, [ref, mounted]);
  return tick;
}

export function TrackList({ tracks, onPlay, showAlbum = true, numbered = true, sort, onSort, extraMenu, emptyText, rowKey, playlistId, playlistEntryIds, selection }: TrackListProps) {
  const { tr, language } = useT();
  const resolvedEmpty = emptyText ?? tr('Здесь пока пусто', 'Nothing here yet');
  const ref = useRef<HTMLDivElement>(null);
  const player = useApp(useShallow((s) => ({ queue: s.player.queue, index: s.player.index, status: s.player.status })));
  const compact = useApp((s) => s.settings?.ui.compactTrackRows === true);
  const artwork = useApp((s) => s.settings?.ui.showTrackArtwork !== false);
  const duration = useApp((s) => s.settings?.ui.showTrackDuration !== false);
  const rowHeight = compact ? COMPACT_ROW_HEIGHT : DEFAULT_ROW_HEIGHT;
  const curId = player.queue[player.index]?.trackId;
  const playing = player.status === 'playing' || player.status === 'buffering';
  const [menu, setMenu] = useState<{ t: Track; i: number; x: number; y: number } | null>(null);
  const [range, setRange] = useState<[number, number]>([0, 60]);
  const scrollTick = useScrollParent(ref, tracks.length > 0);

  useLayoutEffect(() => {
    const el = ref.current;
    const main = el?.closest('.main') as HTMLElement | null;
    if (!el || !main) return;
    const top = el.getBoundingClientRect().top - main.getBoundingClientRect().top;
    const start = Math.max(0, Math.floor(-top / rowHeight) - 10);
    const end = Math.min(tracks.length, start + Math.ceil(main.clientHeight / rowHeight) + 20);
    if (start !== range[0] || end !== range[1]) setRange([start, end]);
  }, [tracks.length, scrollTick, rowHeight]);

  const openMenu = useCallback((e: React.MouseEvent, t: Track, i: number) => {
    // A right-click on selected text belongs to the browser's Copy menu, not ours.
    if (window.getSelection()?.toString().trim()) return;
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu({ t, i, x: e.type === 'contextmenu' ? e.clientX : r.right - 220, y: e.type === 'contextmenu' ? e.clientY : r.bottom + 4 });
  }, []);

  if (!tracks.length) return <p className="muted" style={{ padding: '24px 12px' }}>{resolvedEmpty}</p>;

  const head = (k: SortKey, label: string, cls = '') =>
    onSort ? (
      <button className={cls} onClick={() => onSort(k)} aria-label={`${tr('Сортировать', 'Sort')}: ${label}`}>
        {label}
        {sort?.key === k ? (sort.dir === 1 ? ' ↑' : ' ↓') : ''}
      </button>
    ) : (
      <span className={cls}>{label}</span>
    );

  const [a, b] = range;
  return (
    <div className="tracklist" ref={ref} role="table" aria-label={tr('Список треков', 'Track list')} aria-rowcount={tracks.length}
      data-track-compact={compact || undefined} data-track-no-duration={!duration || undefined}
      style={{ '--track-list-row-height': `${rowHeight}px` } as CSSProperties}>
      <div className="tracklist-head" role="row">
        <span className="t-num">{selection ? <input type="checkbox" aria-label={tr('Выбрать все видимые треки', 'Select all visible tracks')} checked={tracks.every(track => selection.ids.has(track.id))} onChange={selection.toggleAll} /> : '#'}</span>
        {head('title', tr('Название', 'Title'))}
        {showAlbum ? head('album', tr('Альбом', 'Album'), 'col-album') : head('artist', tr('Исполнитель', 'Artist'), 'col-album')}
        {head('bpm', tr('BPM · тон', 'BPM · Key'), 'col-bpm col-key')}
        {head('added', tr('Добавлен', 'Added'), 'col-key')}
        {duration && head('duration', tr('Время', 'Time'), 'col-dur')}
        <span />
      </div>
      <div style={{ height: a * rowHeight }} />
      {tracks.slice(a, b).map((t, k) => {
        const i = a + k;
        const current = player.queue[player.index];
        const isCur = playlistEntryIds
          ? current?.sourcePlaylistId === playlistId && current?.playlistEntryId === playlistEntryIds[i]
          : t.id === curId;
        const unavailable = t.status !== 'ok';
        return (
          <div
            key={rowKey ? rowKey(t, i) : t.id}
            role="row"
            aria-rowindex={i + 1}
            className={`track-row ${isCur ? 'playing' : ''} ${unavailable ? 'unavailable' : ''}`}
            onDoubleClick={() => !unavailable && onPlay(i)}
            onContextMenu={(e) => openMenu(e, t, i)}
          >
            <span className="t-num muted">
              {selection ? <input type="checkbox" aria-label={`${tr('Выбрать', 'Select')} ${t.title}`} checked={selection.ids.has(t.id)}
                onClick={event => selection.toggle(t.id, event.shiftKey)} readOnly /> : isCur ? (
                <span className="n">
                  <Equalizer playing={playing} />
                </span>
              ) : (
                <span className="n">{numbered ? i + 1 : ''}</span>
              )}
            </span>
            <span className="t-main" role="cell">
              <button className={artwork ? 'track-art-play' : 'track-art-play icon-btn track-art-play-plain'} aria-label={isCur && playing ? `${tr('Пауза', 'Pause')}: ${t.title}` : `${tr('Играть', 'Play')}: ${t.title}`} disabled={unavailable} onClick={() => isCur ? controller.toggle() : onPlay(i)}>
                {artwork && <Cover className="thumb" url={t.coverUrl} seed={t.album || t.id} size={compact ? 36 : 40} />}
                <span aria-hidden="true">{isCur && playing ? <Pause size={17} weight="fill" /> : <Play size={17} weight="fill" />}</span>
              </button>
              <span style={{ minWidth: 0 }}>
                <div className="t-title ellipsis">{t.title}</div>
                <div className="t-artist ellipsis">
                  {unavailable && <Warning size={13} weight="fill" color="var(--danger)" style={{ verticalAlign: '-2px', marginRight: 4 }} aria-label={tr('недоступен', 'unavailable')} />}
                  <TrackArtists track={t} />
                </div>
              </span>
            </span>
            <span className="col-album t-album ellipsis small" role="cell">
              {showAlbum ? t.album ? <a href={trackAlbumHref(t)}>{t.album}</a> : <span className="dim">—</span> : t.artist}
            </span>
            <span className="col-bpm col-key small tnum" role="cell">
              <AnalysisCell t={t} />
            </span>
            <span className="col-key small dim" role="cell">
              {new Date(t.addedAt).toLocaleDateString(language === 'en' ? 'en-US' : 'ru-RU', { day: 'numeric', month: 'short' })}
            </span>
            {duration && <span className="col-dur small tnum" role="cell">
              {fmtTime(t.duration)}
            </span>}
            <span className="t-actions" role="cell">
              <button
                className={`icon-btn ${t.reaction > 0 ? 'liked' : 'hover-only'}`}
                aria-pressed={t.reaction > 0}
                aria-label={t.reaction > 0 ? tr('Убрать из любимого', 'Remove from liked') : tr('Нравится', 'Like')}
                onClick={() => void react(t, t.reaction > 0 ? 0 : 1)}
              >
                <Heart size={18} weight={t.reaction > 0 ? 'fill' : 'regular'} />
              </button>
              <button className="icon-btn hover-only" aria-label={`${tr('Действия', 'Actions')}: ${t.title}`} aria-haspopup="menu" onClick={(e) => openMenu(e, t, i)}>
                <DotsThree size={20} weight="bold" />
              </button>
            </span>
          </div>
        );
      })}
      <div style={{ height: Math.max(0, tracks.length - b) * rowHeight }} />
      {menu && <TrackMenu track={menu.t} x={menu.x} y={menu.y} onClose={() => setMenu(null)} onPlay={() => onPlay(menu.i)} extra={extraMenu?.(menu.t, menu.i)} />}
    </div>
  );
}

function AnalysisCell({ t }: { t: Track }) {
  const { tr } = useT();
  const a = t.analysis;
  if (a.status === 'done') {
    return (
      <span title={a.keyName ? `${tr('Тональность', 'Key')}: ${a.keyName}` : undefined}>
        {a.bpm ? Math.round(a.bpm) : <span className="dim">{tr('без бита', 'no beat')}</span>}
        {a.camelot ? <span className="dim"> · {a.camelot}</span> : null}
      </span>
    );
  }
  if (a.status === 'running' || a.status === 'pending') {
    return (
      <span className="dim" style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }} title={tr('Анализ звука', 'Audio analysis')}>
        <CircleNotch size={12} className="spin" /> {a.status === 'running' && a.progress ? `${Math.round(a.progress * 100)} %` : tr('в очереди', 'queued')}
      </span>
    );
  }
  if (a.status === 'error') return <span className="tag warn" title={a.error}>{tr('ошибка', 'error')}</span>;
  if (!t.mixingAllowed) return <span className="dim" title={tr('Источник не разрешает анализ', 'Source forbids analysis')}>—</span>;
  return <span className="dim">—</span>;
}

const reactionRequests = new Map<string, number>();
export async function react(t: Track, value: number): Promise<void> {
  const isEn = getLanguage() === 'en';
  const st = useApp.getState();
  const revision = (reactionRequests.get(t.id) ?? 0) + 1;
  reactionRequests.set(t.id, revision);
  st.patchTrack(t.id, { reaction: value, reactionSync: t.provider === 'yandex' ? { status: 'pending' } : undefined });
  try {
    const result = await api.react(t.id, value);
    if (revision !== reactionRequests.get(t.id)) return;
    st.patchTrack(t.id, { reaction: result.value, reactionSync: result.sync });
    if (result.sync?.status === 'error') st.toast(isEn ? `Saved locally. ${result.sync.error ?? 'Yandex sync failed; will retry automatically.'}` : `Реакция сохранена здесь. ${result.sync.error ?? 'Яндекс пока не принял её; отправка повторится автоматически.'}`, 'error');
    else if (result.sync?.status === 'pending') st.toast(isEn ? 'Saved locally. Syncing to Yandex automatically.' : 'Реакция сохранена. Отправка в Яндекс продолжится автоматически.', 'info');
    else if (value <= 0 && t.reaction > 0 && t.pinned && st.settings?.downloads?.autoLiked) st.toast(isEn ? 'Downloaded track stayed on device. Remove it in Downloads.' : 'Скачанный трек остался на устройстве. Удалить его можно в «Загрузках».', 'info');
    controller.sendYandexReactionFeedback(t.id, result.value);
    if (value < 0) void controller.applyDislike(t.id);
  } catch (e) {
    if (revision !== reactionRequests.get(t.id)) return;
    st.patchTrack(t.id, { reaction: t.reaction });
    st.toast((e as Error).message, 'error');
  }
}
