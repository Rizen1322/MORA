import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { SidebarSimple, WifiSlash } from '@phosphor-icons/react';
import { useRoute } from './lib/router.ts';
import { useT } from './i18n/index.ts';
import { connectEvents, controller, trackOf, useApp } from './store/app.ts';
import { isYandexConnected } from './lib/yandex-connection.ts';
import { systemVolume } from './audio/controller.ts';
import { DropTarget, openSearch, Sidebar, TabBar, TitleBar, Toasts, UploadCard } from './components/Layout.tsx';
import { api } from './lib/api.ts';
import { desktop } from './lib/desktop.ts';
import { actionFor, comboOf } from './lib/hotkeys.ts';
import { FullPlayer, MiniPlayer, PlayerBar } from './components/Player.tsx';
import { SpotifyPlayer } from './components/SpotifyPlayer.tsx';
import { disconnectSpotify, spotifyCommand, useSpotifyPlayback } from './lib/spotify-player.ts';
import { useSpotifyConnection, useWatchSpotifyConnection } from './lib/spotify-connection.ts';
import { OPEN_APPEARANCE_EDITOR, type LayoutArea } from './lib/player-custom.ts';
import { OPEN_COMMAND_PALETTE } from './lib/command-palette.ts';
import { QueuePanel } from './components/QueuePanel.tsx';
import { react } from './components/TrackList.tsx';
import { HomePage } from './pages/Home.tsx';
import { AlbumPage, ArtistPage, LibraryPage } from './pages/Library.tsx';
import { SETTINGS_PATHS, SettingsTabs } from './components/SettingsTabs.tsx';
import { CatalogPlaybackNotice } from './components/CatalogPlaybackNotice.tsx';
import { ListenRoomProvider } from './components/ListenRoomProvider.tsx';
import { RoomReactionStage } from './components/RoomReactionStage.tsx';
import { PluginRuntimeHost } from './components/PluginRuntime.tsx';

const PlayerCustomizerModal = lazy(() => import('./components/PlayerCustomizerModal.tsx').then(m => ({ default: m.PlayerCustomizerModal })));
const LayoutEditMode = lazy(() => import('./components/LayoutEditMode.tsx').then(m => ({ default: m.LayoutEditMode })));
const CommandPalette = lazy(() => import('./components/CommandPalette.tsx').then(m => ({ default: m.CommandPalette })));
const VersionPanel = lazy(() => import('./components/VersionPanel.tsx').then(m => ({ default: m.VersionPanel })));
const SoundPanel = lazy(() => import('./components/SoundPanel.tsx').then(m => ({ default: m.SoundPanel })));
const LyricsPanel = lazy(() => import('./components/LyricsPanel.tsx').then(m => ({ default: m.LyricsPanel })));

const WavePage = lazy(() => import('./pages/Wave.tsx').then(m => ({ default: m.WavePage })));
const HistoryPage = lazy(() => import('./pages/Collections.tsx').then(m => ({ default: m.HistoryPage })));
const LikedPage = lazy(() => import('./pages/Collections.tsx').then(m => ({ default: m.LikedPage })));
const PlaylistPage = lazy(() => import('./pages/Collections.tsx').then(m => ({ default: m.PlaylistPage })));
const SpotifyPage = lazy(() => import('./pages/Spotify.tsx').then(module => ({ default: module.SpotifyPage })));
const SourcesPage = lazy(() => import('./pages/Sources.tsx').then(m => ({ default: m.SourcesPage })));
const MorePage = lazy(() => import('./pages/Settings.tsx').then(m => ({ default: m.MorePage })));
const SettingsPage = lazy(() => import('./pages/Settings.tsx').then(m => ({ default: m.SettingsPage })));
const YandexSearchPage = lazy(() => import('./pages/Catalog.tsx').then(m => ({ default: m.YandexSearchPage })));
const CatalogArtistPage = lazy(() => import('./pages/Catalog.tsx').then(m => ({ default: m.CatalogArtistPage })));
const CatalogAlbumPage = lazy(() => import('./pages/Catalog.tsx').then(m => ({ default: m.CatalogAlbumPage })));
const SearchPage = lazy(() => import('./pages/Search.tsx').then(m => ({ default: m.SearchPage })));
const PublicCatalogPage = lazy(() => import('./pages/PublicCatalog.tsx').then(m => ({ default: m.PublicCatalogPage })));
const DiagnosticsPage = lazy(() => import('./pages/Diagnostics.tsx').then(m => ({ default: m.DiagnosticsPage })));
const RoomPage = lazy(() => import('./pages/Room.tsx').then(m => ({ default: m.RoomPage })));
const SoundCloudArtistPage = lazy(() => import('./pages/SoundCloudArtist.tsx').then(m => ({ default: m.SoundCloudArtistPage })));
const DownloadsPage = lazy(() => import('./pages/Downloads.tsx').then(m => ({ default: m.DownloadsPage })));
const ImportPage = lazy(() => import('./pages/Import.tsx').then(m => ({ default: m.ImportPage })));
const YearInReviewPage = lazy(() => import('./pages/YearInReview.tsx').then(m => ({ default: m.YearInReviewPage })));
const StatsPage = lazy(() => import('./pages/StatsPage.tsx').then(m => ({ default: m.StatsPage })));
function LoadingPage() {
  const { tr } = useT();
  return <div className="main-inner caption muted" role="status">{tr('Загрузка…', 'Loading…')}</div>;
}
const loadingPage = <LoadingPage />;

function useShowMiniPlayer(): boolean {
  const [show, setShow] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(max-width: 767px)').matches || document.documentElement.classList.contains('compact');
  });
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const update = () => setShow(mq.matches || document.documentElement.classList.contains('compact'));
    update();
    mq.addEventListener('change', update);
    const unsubCompact = desktop?.onCompact?.(update);
    return () => {
      mq.removeEventListener('change', update);
      unsubCompact?.();
    };
  }, []);
  return show;
}

function Page() {
  const { path } = useRoute();
  const content = <Suspense fallback={loadingPage}><PageContent key={path} /></Suspense>;
  if (!SETTINGS_PATHS.some((p) => path === p || path.startsWith(`${p}/`))) return content;
  return <div className="settings-shell"><SettingsTabs path={path} />{content}</div>;
}

function PageContent() {
  const { parts } = useRoute();
  switch (parts[0]) {
    case undefined:
      return <HomePage />;
    case 'wave':
      return <WavePage />;
    case 'search':
      return <SearchPage />;
    case 'yandex':
      return <YandexRoute />;
    case 'downloads':
      return <DownloadsPage />;
    case 'import':
      return <ImportPage />;
    case 'catalog':
      return <YandexRoute detail={parts[1] === 'artist' ? 'artist' : 'album'} />;
    case 'public':
      return <PublicCatalogPage />;
    case 'soundcloud':
      return <SoundCloudArtistPage />;
    case 'library':
      return <LibraryPage />;
    case 'album':
      return <AlbumPage />;
    case 'artist':
      return <ArtistPage />;
    case 'playlist':
      return <PlaylistPage />;
    case 'liked':
      return <LikedPage />;
    case 'history':
      return <HistoryPage />;
    case 'spotify':
      return <SpotifyPage />;
    case 'sources':
      return parts[1] === 'spotify' ? <SpotifyPage /> : <SourcesPage />;
    case 'settings':
      return <SettingsPage tab={parts[1] === 'automix' ? 'automix' : parts[1] === 'integrations' ? 'integrations' : 'general'} />;
    case 'stats':
    case 'statistics':
      return <StatsPage />;
    case 'diagnostics':
      return <DiagnosticsPage />;
    case 'room':
      return <RoomPage />;
    case 'more':
      return <MorePage />;
    default:
      return <NotFoundPage />;
  }
}

function YandexRoute({ detail }: { detail?: 'artist' | 'album' }) {
  const connected = useApp(isYandexConnected);
  const ready = useApp(state => state.providersLoaded);
  if (desktop && !ready) return loadingPage;
  if (desktop && !connected) return <SearchPage />;
  return detail === 'artist' ? <CatalogArtistPage /> : detail === 'album' ? <CatalogAlbumPage /> : <YandexSearchPage />;
}

function NotFoundPage() {
  const { tr } = useT();
  return (
    <div className="main-inner">
      <h1 className="page-title">{tr('Страница не найдена', 'Page not found')}</h1>
      <a className="btn btn-primary" href="#/">
        {tr('На главную', 'Go Home')}
      </a>
    </div>
  );
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target;
      if (e.defaultPrevented || !(el instanceof Element)) return;
      if (el.closest('.ob-shell, input, textarea, select, [contenteditable="true"]') || e.ctrlKey || e.metaKey) return;
      if (e.key === 'Escape') {
        if (el.closest('[role="menu"]') || document.querySelector('.queue-panel, .modal-back, dialog[open]')) return;
        if (useApp.getState().fullPlayer) {
          e.preventDefault();
          useApp.getState().setFullPlayer(false);
        }
        return;
      }
      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !el.closest('[role="menu"]')) {
        e.preventDefault();
        if (e.key === 'ArrowLeft') history.back();
        else history.forward();
        return;
      }
      const fullPlayer = useApp.getState().fullPlayer;
      if (el.closest('[role="menu"]') || (el.closest('dialog, [role="dialog"]') && !(fullPlayer && el.closest('.full-player')))) return;
      if (el.closest('[role="slider"]') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
      const combo = comboOf(e);
      const action = combo && actionFor(combo);
      // queue moves belong to the focused queue row
      if (!action || action === 'queueUp' || action === 'queueDown') return;
      // Space and Enter keep activating the focused button or link.
      if ((combo === 'Space' || combo === 'Enter') && el.closest('button, a')) return;
      // the phone has no in-app volume control to unmute with
      if ((action === 'volumeUp' || action === 'volumeDown' || action === 'mute') && systemVolume) return;
      e.preventDefault();
      const spotify = useSpotifyPlayback.getState();
      if (spotify.active && useSpotifyConnection.getState().status?.connected !== false) {
        switch (action) {
          case 'toggle': case 'next': case 'prev': void spotifyCommand(action); return;
          case 'seekForward': case 'seekBack':
            void spotifyCommand('seek', Math.min(spotify.playback?.duration ?? 0,
              Math.max(0, (spotify.playback?.position ?? 0) + (action === 'seekForward' ? 5000 : -5000))));
            return;
          case 'volumeUp': case 'volumeDown':
            void spotifyCommand('volume', Math.min(1, Math.max(0, spotify.volume + (action === 'volumeUp' ? 0.05 : -0.05))));
            return;
          case 'mute': void spotifyCommand('volume', spotify.volume ? 0 : 0.7); return;
          case 'like': case 'queue': case 'fullPlayer': return;
        }
      }
      const p = controller.state;
      switch (action) {
        case 'toggle': controller.toggle(); break;
        case 'seekForward': controller.seek(p.position + 5); break;
        case 'seekBack': controller.seek(p.position - 5); break;
        case 'next': void controller.nextTrack(); break;
        case 'prev': void controller.prevTrack(); break;
        case 'volumeUp': controller.setVolume(p.volume + 0.05); break;
        case 'volumeDown': controller.setVolume(p.volume - 0.05); break;
        case 'mute': controller.toggleMute(); break;
        case 'like': {
          const t = trackOf(p.queue[p.index]?.trackId);
          if (t) void react(t, t.reaction > 0 ? 0 : 1);
          break;
        }
        case 'queue': useApp.getState().setQueueOpen(!useApp.getState().queueOpen); break;
        case 'fullPlayer': useApp.getState().setFullPlayer(!useApp.getState().fullPlayer); break;
        case 'search': openSearch(); break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/** Connection banner. The desktop shell restarts its service itself; offer a manual retry only after that fails. */
function OfflineNotice() {
  const { tr } = useT();
  const [backend, setBackend] = useState<string>('ready');
  useEffect(() => desktop?.onBackend(setBackend), []);
  if (!desktop) {
    return (
      <div className="toast error" role="alert" style={{ margin: '16px 32px 0' }}>
        <WifiSlash size={18} /> {tr('Нет связи с локальным сервером MORA. Запустите его командой «npm start» и обновите страницу.', 'Lost connection to the local MORA server. Start it with "npm start" and reload the page.')}
      </div>
    );
  }
  const failed = backend === 'failed';
  return (
    <div className="toast error" role="alert" style={{ margin: '16px 32px 0' }}>
      <WifiSlash size={18} />
      <span style={{ flex: 1 }}>{backend === 'importing' ? tr('Импортируем медиатеку…', 'Importing library…') : failed ? tr('Медиатека недоступна.', 'Library is unavailable.') : tr('Нет подключения к медиатеке. Восстанавливаем…', 'Disconnected from library. Reconnecting…')}</span>
      {failed && <button className="btn btn-secondary btn-sm" onClick={() => void desktop!.restartBackend()}>{tr('Продолжить', 'Retry')}</button>}
    </div>
  );
}

export function App() {
  return <ListenRoomProvider><AppContent /></ListenRoomProvider>;
}

function AppContent() {
  const { t, tr } = useT();
  const { path, query } = useRoute();
  const [customizing, setCustomizing] = useState(false);
  const [editingLayout, setEditingLayout] = useState(false);
  const closeLayout = useCallback(() => setEditingLayout(false), []);
  const startLayout = (area: LayoutArea) => {
    const state = useApp.getState();
    const canOpenPlayer = !!trackOf(state.player.queue[state.player.index]?.trackId);
    state.setFullPlayer(area === 'player' && canOpenPlayer);
    if (area === 'home') location.hash = '#/';
    if (area === 'wave') location.hash = '#/wave';
    if (area === 'sidebar') state.setSidebarCollapsed(false);
    setCustomizing(false);
    setEditingLayout(true);
  };
  const [commandOpen, setCommandOpen] = useState(false);
  useEffect(() => {
    const open = () => setCustomizing(true);
    const openCmd = () => setCommandOpen(true);
    const shortcut = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest('.ob-shell')) return;
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === 'Comma') {
        event.preventDefault();
        open();
      } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.code === 'KeyK') {
        event.preventDefault();
        setCommandOpen((v) => !v);
      }
    };
    window.addEventListener(OPEN_APPEARANCE_EDITOR, open);
    window.addEventListener(OPEN_COMMAND_PALETTE, openCmd);
    window.addEventListener('keydown', shortcut, true);
    return () => {
      window.removeEventListener(OPEN_APPEARANCE_EDITOR, open);
      window.removeEventListener(OPEN_COMMAND_PALETTE, openCmd);
      window.removeEventListener('keydown', shortcut, true);
    };
  }, []);
  const checkLikes = useApp(s => !!s.settings?.yandex.autoImportLikes && isYandexConnected(s));
  useEffect(() => {
    if (!desktop || !checkLikes) return;
    const check = () => { if (!document.hidden) void api.checkYandexLikes().catch(() => {}); };
    check();
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.removeEventListener('online', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [checkLikes]);
  const motion = useApp((s) => s.settings?.ui.motion ?? 'system');
  const rawTheme = useApp((s) => s.settings?.ui.theme);
  const theme = rawTheme === 'amoled' || rawTheme === 'dynamic' || rawTheme === 'light' ? rawTheme : 'dark';
  useEffect(() => { document.documentElement.dataset.motion = motion; }, [motion]);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const queueOpen = useApp((s) => s.queueOpen);
  const panel = useApp((s) => s.panel);
  const full = useApp((s) => s.fullPlayer);
  const sidebarCollapsed = useApp((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useApp((s) => s.setSidebarCollapsed);
  const online = useApp((s) => s.serverOnline);
  const showMini = useShowMiniPlayer();
  const spotifyPlaybackActive = useSpotifyPlayback(s => s.active);
  const spotifyDisconnected = useSpotifyConnection(s => s.status?.connected === false);
  const spotifyActive = spotifyPlaybackActive && !spotifyDisconnected;
  useWatchSpotifyConnection();
  useEffect(() => {
    if (spotifyDisconnected && spotifyPlaybackActive) disconnectSpotify();
  }, [spotifyDisconnected, spotifyPlaybackActive]);
  useShortcuts();
  useEffect(() => {
    const st = useApp.getState();
    void controller.restore(Promise.all([st.loadLibrary(), st.loadSettings()]));
    void st.loadPlaylists();
    void st.loadProviders();
    return connectEvents();
  }, []);
  const appearance = <Suspense fallback={null}>
    {customizing && <PlayerCustomizerModal onClose={() => setCustomizing(false)} onEditLayout={startLayout} />}
    {editingLayout && <LayoutEditMode onClose={closeLayout} />}
  </Suspense>;
  if (path === '/year-in-review') {
    const from = query.get('from');
    return <div className="app"><TitleBar /><Suspense fallback={loadingPage}><YearInReviewPage back={from === 'statistics' ? '/statistics' : from === 'more' ? '/more' : '/'} /></Suspense>{appearance}</div>;
  }
  return (
    <div className={`app ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <TitleBar />
      <a className="skip-link" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>{tr('Перейти к музыке', 'Skip to music')}</a>
      <Sidebar />
      <main className="main" id="main" tabIndex={-1}>
        {!desktop && sidebarCollapsed && (
          <button type="button" className="icon-btn sidebar-reveal-btn" aria-label={t('sidebar.show')} title={t('sidebar.show')} onClick={() => setSidebarCollapsed(false)}>
            <SidebarSimple size={18} />
          </button>
        )}
        {!online && <OfflineNotice />}
        <CatalogPlaybackNotice />
        <Page />
      </main>
      {queueOpen && !spotifyActive && <QueuePanel />}
      {panel === 'sound' && <Suspense fallback={null}><SoundPanel /></Suspense>}
      {panel === 'lyrics' && <Suspense fallback={null}><LyricsPanel /></Suspense>}
      {spotifyActive ? <SpotifyPlayer compact={showMini} /> : <><PlayerBar />{showMini && <MiniPlayer />}</>}
      <TabBar />
      {full && !spotifyActive && <FullPlayer />}
      {appearance}
      {commandOpen && <Suspense fallback={null}><CommandPalette onClose={() => setCommandOpen(false)} /></Suspense>}
      <Suspense fallback={null}><VersionPanel /></Suspense>
      <Toasts />
      <RoomReactionStage />
      <PluginRuntimeHost />
      <UploadCard />
      <DropTarget />
    </div>
  );
}
