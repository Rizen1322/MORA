import { useEffect, useState } from 'react';
import { ArrowSquareOut, Play, X } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { api, type SpotifyTrack } from '../lib/api.ts';
import { desktop } from '../lib/desktop.ts';
import { fmtTime } from '../lib/format.ts';
import { playSpotify, useSpotifyPlayback } from '../lib/spotify-player.ts';
import { useApp } from '../store/app.ts';
import { Cover } from './common.tsx';
import '../pages/spotify.css';

export function SpotifyImportDestination({ source, suggested }: {
  source: { url: string } | { likes: true };
  suggested: string;
}) {
  const { tr } = useT();
  const playlists = useApp(state => state.playlists);
  const [target, setTarget] = useState('');
  const [name, setName] = useState(suggested);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.spotifyImport>>>();
  const importTracks = async () => {
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      const imported = await api.spotifyImport({ ...source, ...(target ? { playlistId: target } : { name: name.trim() }) });
      setResult(imported);
      setTarget(imported.playlistId);
      await useApp.getState().loadPlaylists();
    } catch (error) {
      setError((error as Error).message);
    } finally { setBusy(false); }
  };
  return <form className="spotify-import" onSubmit={event => { event.preventDefault(); void importTracks(); }}>
    <div className="spotify-actions">
      <label className="spotify-field">{tr('Плейлист MORA', 'MORA playlist')}
        <select value={target} disabled={busy} onChange={event => { setTarget(event.target.value); setResult(undefined); }}>
          <option value="">{tr('Создать новый', 'Create new')}</option>
          {playlists.map(playlist => <option key={playlist.id} value={playlist.id}>{playlist.name}</option>)}
        </select>
      </label>
      {!target && <label className="spotify-field">{tr('Название плейлиста', 'Playlist name')}
        <input required value={name} onChange={event => setName(event.target.value)} disabled={busy} maxLength={120} />
      </label>}
      <button className="btn btn-primary" type="submit" disabled={busy || (!target && !name.trim())}>
        {busy ? tr('Импортируем…', 'Importing…') : tr('Импортировать треки', 'Import tracks')}
      </button>
    </div>
    {busy && <p role="status" className="small muted">{tr('Читаем все страницы списка Spotify.', 'Reading every page of the Spotify collection.')}</p>}
    {error && <p className="small error-text" role="alert">{error}</p>}
    {result && <p role="status">
      {tr(`Добавлено: ${result.added} · Уже в плейлисте: ${result.alreadyAdded} · Пропущено: ${result.skipped}`,
        `Added: ${result.added} · Already in playlist: ${result.alreadyAdded} · Skipped: ${result.skipped}`)}{' '}
      <a href={`#/playlist/${result.playlistId}`}>{tr('Открыть плейлист', 'Open playlist')}</a>
    </p>}
  </form>;
}

export function SpotifyLink({ kind, id }: { kind: 'track' | 'playlist'; id: string }) {
  const { tr } = useT();
  const url = `https://open.spotify.com/${kind}/${id}`;
  return <a className="icon-btn spotify-external" href={url} target="_blank" rel="noopener noreferrer"
    aria-label={tr('Открыть в Spotify', 'Open in Spotify')} title={tr('Открыть в Spotify', 'Open in Spotify')}
    onClick={event => {
      if (!desktop?.openSpotifyUrl) return;
      event.preventDefault();
      void desktop.openSpotifyUrl(url).catch((error: Error) => useApp.getState().toast(error.message, 'error'));
    }}><ArrowSquareOut size={18} /></a>;
}

export function SpotifyTrackList({ tracks, contextUri, onRemove }: { tracks: SpotifyTrack[]; contextUri?: string; onRemove?: (entryId: number) => void }) {
  const { tr } = useT();
  const busy = useSpotifyPlayback(s => s.busy);
  const currentId = useSpotifyPlayback(s => s.active ? s.playback?.track_window.current_track.id : undefined);
  return <ul className="spotify-list">{tracks.map((track, i) => {
    const { entryId } = track;
    const title = track.title || tr('Трек недоступен', 'Track unavailable');
    return <li key={entryId ?? `${track.id}-${i}`}>
    <button className="spotify-row" aria-label={tr(`Слушать ${title}`, `Play ${title}`)}
      aria-current={currentId === track.id ? 'true' : undefined}
      disabled={busy || !track.playable} onClick={() => void playSpotify(contextUri && track.position !== undefined
        ? { contextUri, position: track.position }
        : { uris: tracks.slice(i).filter(item => item.playable).map(item => item.uri) })}>
      <Cover url={track.cover} seed={track.id} size={44} />
      <span className="spotify-row-info"><strong className="ellipsis">{title}</strong><span className="small muted ellipsis">{track.artist}</span></span>
      <time className="small muted tnum">{fmtTime(track.duration / 1000)}</time>
      <Play size={16} weight="fill" aria-hidden="true" />
    </button>
    <SpotifyLink kind="track" id={track.id} />
    {onRemove && entryId !== undefined && <button className="icon-btn" type="button" onClick={() => onRemove(entryId)}
      aria-label={tr(`Убрать из плейлиста ${title}`, `Remove ${title} from playlist`)}><X size={18} /></button>}
    </li>;
  })}</ul>;
}

export function SpotifyMoraTracks({ id, count }: { id: string; count: number }) {
  const { tr } = useT();
  const [page, setPage] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [items, setItems] = useState<SpotifyTrack[]>();
  const [error, setError] = useState('');
  const pageSize = 50;
  const offset = Math.min(page, Math.ceil(count / pageSize) - 1) * pageSize;
  useEffect(() => {
    const request = new AbortController();
    setItems(undefined);
    setError('');
    void api.spotifyMoraPlaylist(id, Math.max(0, offset), request.signal).then(result => {
      if (!request.signal.aborted) setItems(result.items);
    }).catch((error: Error) => {
      if (!request.signal.aborted) setError(error.message);
    });
    return () => request.abort();
  }, [id, count, offset, attempt]);
  return <section className="section">
    <h2 className="section-title">{tr('Треки Spotify', 'Spotify tracks')} · {count}</h2>
    {error ? <div role="alert">{error}{' '}<a href="#/sources/spotify">{tr('Открыть Spotify', 'Open Spotify')}</a>{' '}
      <button className="btn btn-ghost btn-sm" onClick={() => setAttempt(value => value + 1)}>{tr('Повторить', 'Retry')}</button></div>
      : items ? <SpotifyTrackList tracks={items} onRemove={entryId => {
        void api.removeSpotifyFromPlaylist(id, entryId).then(() => useApp.getState().loadPlaylists()).catch((error: Error) => {
          useApp.getState().toast(error.message, 'error');
        });
      }} /> : <p role="status">{tr('Загрузка…', 'Loading…')}</p>}
    {count > pageSize && <nav aria-label={tr('Страницы треков Spotify', 'Spotify track pages')} className="spotify-actions">
      <button className="btn btn-secondary btn-sm" disabled={offset <= 0} onClick={() => setPage(offset / pageSize - 1)}>{tr('Назад', 'Previous')}</button>
      <button className="btn btn-secondary btn-sm" disabled={offset + pageSize >= count} onClick={() => setPage(offset / pageSize + 1)}>{tr('Далее', 'Next')}</button>
    </nav>}
  </section>;
}
