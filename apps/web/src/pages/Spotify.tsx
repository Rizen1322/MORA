import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowSquareOut, CaretDown, Heart, MagnifyingGlass, Playlist, SpotifyLogo, WarningCircle } from '@phosphor-icons/react';
import { Cover } from '../components/common.tsx';
import { SpotifyImportDestination, SpotifyLink, SpotifyTrackList } from '../components/SpotifyCollections.tsx';
import { useT } from '../i18n/index.ts';
import { api, ApiError, type SpotifyPlaylist, type SpotifyTrack } from '../lib/api.ts';
import { desktop } from '../lib/desktop.ts';
import { useRoute } from '../lib/router.ts';
import { clearSpotifyConnection, refreshSpotifyConnection, useSpotifyConnection } from '../lib/spotify-connection.ts';
import { disconnectSpotify, prepareSpotify, useSpotifyPlayback } from '../lib/spotify-player.ts';
import '../styles/prefs.css';
import './spotify.css';

const DASHBOARD = 'https://developer.spotify.com/dashboard';
type Load<T> = (offset: number, signal: AbortSignal) => Promise<{ items: T[]; more: boolean }>;

function usePage<T>(load: Load<T>, offset: number, enabled = true) {
  const [result, setResult] = useState<{ load: Load<T>; offset: number; items: T[]; more: boolean; error?: Error }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const request = new AbortController();
    void load(offset, request.signal).then(data => {
      if (!request.signal.aborted) setResult({ load, offset, ...data });
    }).catch((error: Error) => {
      if (request.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) void refreshSpotifyConnection();
      setResult({ load, offset, items: [], more: false, error });
    });
    return () => request.abort();
  }, [load, offset, enabled, retry]);
  return {
    result: enabled && result?.load === load && result.offset === offset ? result : undefined,
    retry: () => { setResult(undefined); setRetry(value => value + 1); },
  };
}

export function SpotifyPage() {
  const { tr } = useT();
  const { parts, query } = useRoute();
  const retryImport = query.get('retryImport');
  const importReport = retryImport ? `#/import/${encodeURIComponent(retryImport)}` : undefined;
  const playlistId = parts[2];
  const playlist = playlistId && /^[A-Za-z0-9]{22}$/.test(playlistId) ? { id: playlistId, title: query.get('name') || tr('Плейлист Spotify', 'Spotify playlist'), cover: null } : undefined;
  const { status, error: connectionError } = useSpotifyConnection();
  const [clientId, setClientId] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = desktop?.openSpotifyUrl;

  function openDashboard() {
    void open?.(DASHBOARD).catch((error: Error) => setError(error.message));
  }

  async function connect() {
    if (!open) return;
    setBusy(true);
    setError('');
    try {
      const { url } = await api.spotifyLogin(clientId.trim() || status?.clientId || '');
      void refreshSpotifyConnection();
      await open(url);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  async function disconnect() {
    setBusy(true);
    setError('');
    try {
      await api.spotifyDisconnect();
      clearSpotifyConnection();
      disconnectSpotify();
      await refreshSpotifyConnection();
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  useEffect(() => {
    if (open && status?.connected && importReport) window.location.replace(`${importReport}?spotify=retry`);
  }, [open, status?.connected, importReport]);

  return <div className="main-inner spotify-page">
    <a className="spotify-back" href={importReport ?? '#/sources'}><ArrowLeft size={16} aria-hidden="true" />
      {importReport ? tr('К отчёту об импорте', 'Back to import report') : tr('Все источники', 'All sources')}</a>
    <header className="src-card spotify-service-card">
      <div className="src-head">
        <div className="src-title source-service-title">
          <SpotifyLogo size={28} aria-hidden="true" />
          <div><h1>Spotify</h1><p className="src-meta">{tr('Музыкальный источник', 'Music source')}</p></div>
        </div>
        {status && <span className={'src-status' + (status.connected ? ' ok' : '')}><i aria-hidden="true" />
          {status.connected ? tr('Вход выполнен', 'Signed in') : tr('Требуется подключение', 'Sign in required')}
        </span>}
      </div>
      {status?.connected && <details className="src-more spotify-account">
        <summary>{tr('Управление аккаунтом', 'Manage account')} <CaretDown size={16} aria-hidden="true" /></summary>
        <div className="src-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={openDashboard}>{tr('Настройки Spotify', 'Spotify settings')} <ArrowSquareOut size={15} aria-hidden="true" /></button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void disconnect()}>{tr('Отключить аккаунт', 'Disconnect account')}</button>
        </div>
      </details>}
    </header>
    {(error || connectionError || status?.error) && <p role="alert" className="spotify-feedback">{error || connectionError || status?.error}</p>}
    {!open ? <p>{tr('Spotify доступен в MORA для Windows.', 'Spotify is available in MORA for Windows.')}</p>
      : !status ? (connectionError
        ? <button className="btn btn-secondary" onClick={() => void refreshSpotifyConnection()}>{tr('Повторить', 'Retry')}</button>
        : <p role="status">{tr('Проверяем подключение…', 'Checking connection…')}</p>)
      : status.connected ? (importReport
        ? <p role="status">{tr('Возвращаемся к импорту…', 'Returning to import…')}</p>
        : <SpotifyCatalog initialPlaylist={playlist} refreshConnection={refreshSpotifyConnection} openDashboard={openDashboard} />)
      : <form className="src-card spotify-connect" onSubmit={event => { event.preventDefault(); void connect(); }}>
        <p className="page-intro">{tr('Войдите в Spotify Premium, чтобы слушать треки и свои плейлисты в MORA.', 'Sign in to Spotify Premium to listen to tracks and your playlists in MORA.')}</p>
        {(!status.clientId || editing) && <label className="spotify-field">Client ID
          <input value={clientId} onChange={event => setClientId(event.target.value)} autoComplete="off" spellCheck={false} required={!status.clientId} disabled={busy || status.pending} />
        </label>}
        {(!status.clientId || editing) && <details open className="small spotify-setup">
          <summary>{tr('Как настроить приложение Spotify', 'Set up the Spotify app')}</summary>
          <ol>
            <li>{tr('Откройте Dashboard под своим аккаунтом Premium и выберите Create app.', 'Sign in to the Dashboard with your Premium account and select Create app.')}</li>
            <li>{tr('Включите Web API и Web Playback SDK. В Redirect URIs вставьте адрес целиком и нажмите Add, затем Save.', 'Enable Web API and Web Playback SDK. Paste the full Redirect URI, select Add, then Save.')}
              <br /><code>{status.redirect}</code>
            </li>
            <li>{tr('Скопируйте Client ID из Settings вашего приложения и вставьте его сюда. Затем нажмите «Войти в Spotify».', 'Copy the Client ID from your app settings, paste it here, and select Sign in to Spotify.')}</li>
          </ol>
          <button type="button" className="btn btn-ghost btn-sm" onClick={openDashboard}>Spotify Developer Dashboard <ArrowSquareOut size={15} /></button>
        </details>}
        {status.pending && <p role="status">{tr('Завершите вход в открывшемся браузере.', 'Complete sign-in in your browser.')}</p>}
        <div className="spotify-actions">
          <button className="btn btn-primary" type="submit" disabled={busy || status.pending}>{busy ? tr('Подключаем…', 'Connecting…') : tr('Войти в Spotify', 'Sign in to Spotify')}</button>
          {status.pending && <button className="btn btn-ghost" type="button" onClick={() => void disconnect()}>{tr('Отменить', 'Cancel')}</button>}
          {status.clientId && !status.pending && !editing && <button className="btn btn-ghost" type="button" onClick={() => { setClientId(status.clientId); setEditing(true); }}>{tr('Изменить Client ID', 'Change Client ID')}</button>}
        </div>
      </form>}
  </div>;
}

function SpotifyCatalog({ initialPlaylist, refreshConnection, openDashboard }: {
  initialPlaylist?: SpotifyPlaylist;
  refreshConnection: () => Promise<void>;
  openDashboard: () => void;
}) {
  const { tr } = useT();
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [playlist, setPlaylist] = useState(initialPlaylist);
  const [likes, setLikes] = useState(false);
  const [offset, setOffset] = useState(0);
  const loadTracks = useCallback<Load<SpotifyTrack>>((page, signal) =>
    likes ? api.spotifyLikes(page, signal) : playlist ? api.spotifyPlaylist(playlist.id, page, signal) : api.spotifySearch(query, page, signal), [likes, playlist, query]);
  const isTracks = !!(query || playlist || likes);
  const tracks = usePage(loadTracks, offset, isTracks);
  const playlists = usePage(api.spotifyPlaylists, offset, !isTracks);
  const busy = useSpotifyPlayback(s => s.busy);
  const result = isTracks ? tracks.result : playlists.result;
  const pageSize = playlist || likes ? 50 : query ? 10 : 20;
  const hasPlayableTracks = !!tracks.result?.items.some(track => track.playable);
  const status = result?.error instanceof ApiError ? result.error.status : undefined;

  useEffect(() => {
    if (hasPlayableTracks) void prepareSpotify().catch(() => {});
  }, [hasPlayableTracks]);
  useEffect(() => {
    if (status === 401) void refreshConnection();
  }, [status, refreshConnection]);

  function selectCollection(nextLikes: boolean) {
    setPlaylist(undefined); setLikes(nextLikes); setQuery(''); setDraft(''); setOffset(0);
  }
  const likesTitle = tr('Любимые треки Spotify', 'Spotify Liked Songs');

  return <section className="spotify-catalog" aria-label={tr('Каталог Spotify', 'Spotify catalog')}>
    <form className="search-bar spotify-search" role="search" aria-label={tr('Поиск Spotify', 'Spotify search')} onSubmit={event => {
      event.preventDefault();
      if (!draft.trim()) return;
      setPlaylist(undefined); setLikes(false); setOffset(0); setQuery(draft.trim());
    }}>
      <MagnifyingGlass size={20} aria-hidden="true" />
      <input type="search" value={draft} maxLength={250} aria-label={tr('Поиск треков', 'Find tracks')}
        placeholder={tr('Название трека или исполнитель', 'Track or artist')} onChange={event => setDraft(event.target.value)} />
      <button className="btn btn-primary" type="submit" disabled={!draft.trim()}>{tr('Найти', 'Search')}</button>
    </form>

    <div className="spotify-views" role="group" aria-label={tr('Раздел каталога', 'Catalog section')}>
      <button className="btn btn-ghost" type="button" aria-pressed={!likes && !query} onClick={() => selectCollection(false)}>
        <Playlist size={18} aria-hidden="true" /> {tr('Плейлисты', 'Playlists')}
      </button>
      <button className="btn btn-ghost" type="button" aria-pressed={likes} onClick={() => selectCollection(true)}>
        <Heart size={18} aria-hidden="true" /> {tr('Любимое', 'Liked Songs')}
      </button>
    </div>

    <div className="spotify-results">
      <div className="spotify-results-head">
        <h2 className="section-title">{likes ? likesTitle : playlist?.title ?? (query ? tr('Результаты поиска', 'Search results') : tr('Мои плейлисты', 'My playlists'))}</h2>
        {playlist && <button className="btn btn-ghost btn-sm" type="button" onClick={() => selectCollection(false)}>
          <ArrowLeft size={16} aria-hidden="true" />{tr('Все плейлисты', 'All playlists')}
        </button>}
      </div>
      {busy && <p className="small muted" role="status">{tr('Запускаем воспроизведение…', 'Starting playback…')}</p>}
      {!result && <p className="spotify-empty" role="status">{tr('Загрузка…', 'Loading…')}</p>}
      {result?.error && <div role="alert" className="spotify-feedback">
        <WarningCircle size={22} aria-hidden="true" />
        <div>
          <h3>{status === 403 ? tr('Spotify ограничил доступ к каталогу', 'Spotify restricted catalog access') : tr('Не удалось загрузить каталог', 'Could not load catalog')}</h3>
          <p>{status === 403
            ? tr('Проверьте Premium у владельца приложения и доступ аккаунта в User Management.', 'Check Premium for the app owner and account access in User Management.')
            : result.error.message}</p>
          <div className="spotify-actions">
            {status === 403 && <button className="btn btn-secondary btn-sm" onClick={openDashboard}>
              {tr('Открыть Dashboard', 'Open Dashboard')} <ArrowSquareOut size={15} aria-hidden="true" />
            </button>}
            <button className="btn btn-ghost btn-sm" onClick={isTracks ? tracks.retry : playlists.retry}>{tr('Повторить', 'Retry')}</button>
          </div>
        </div>
      </div>}
      {result && !result.error && !result.items.length && <p className="spotify-empty">{isTracks ? tr('Треки не найдены.', 'No tracks found.') : tr('У вас пока нет плейлистов.', 'No playlists yet.')}</p>}
      {likes && result?.items.length ? <SpotifyImportDestination source={{ likes: true }} suggested={likesTitle} /> : null}
      {!!playlists.result?.items.length && <ul className="spotify-playlists">{playlists.result.items.map(item => <li key={item.id}>
        <button className="spotify-collection" type="button" onClick={() => { setPlaylist(item); setOffset(0); }}>
          <Cover url={item.cover} seed={item.id} size={56} />
          <strong>{item.title}</strong>
          <ArrowRight size={17} aria-hidden="true" />
        </button>
        <SpotifyLink kind="playlist" id={item.id} />
      </li>)}</ul>}
      {!!tracks.result?.items.length && <SpotifyTrackList tracks={tracks.result.items}
        contextUri={playlist ? 'spotify:playlist:' + playlist.id : undefined} />}
      {result && (offset > 0 || result.more) && <nav className="spotify-actions spotify-pagination" aria-label={tr('Страницы каталога', 'Catalog pages')}>
        <button className="btn btn-secondary btn-sm" disabled={offset === 0} onClick={() => setOffset(offset - pageSize)}>{tr('Назад', 'Previous')}</button>
        <button className="btn btn-secondary btn-sm" disabled={!result.more} onClick={() => setOffset(offset + pageSize)}>{tr('Далее', 'Next')}</button>
      </nav>}
    </div>
  </section>;
}
