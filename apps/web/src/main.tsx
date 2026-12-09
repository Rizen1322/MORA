import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/onest';
import '@fontsource-variable/unbounded';
import './styles/app.css';
import './styles/themes.css';
import './styles/music-studio.css';
import './styles/home-focus.css';
import './styles/desktop.css';
import './styles/search.css';
import './styles/listening.css';
import './styles/listen-room.css';
import './styles/desktop-chrome.css';
import './styles/player-custom.css';
import { applyPlayerCustomCss, getPlayerCustom, restoreDesktopAppearance } from './lib/player-custom.ts';

applyPlayerCustomCss(getPlayerCustom());
void restoreDesktopAppearance();
import { App } from './App.tsx';
import { StartupUpdateBanner } from './components/AppUpdates.tsx';
import { controller, trackOf, useApp } from './store/app.ts';
import { useRoomStore } from './store/room.ts';
import { desktop } from './lib/desktop.ts';
import { startNativeUi } from './lib/native-ui.ts';
import { playSplash, splashEnabled } from './lib/splash.ts';
import { watchNetwork } from './lib/offline-wave.ts';

// handle for debugging from the browser console: automix.state
(window as unknown as { automix: typeof controller }).automix = controller;

if (desktop) {
  watchNetwork();
  document.documentElement.classList.add('desktop');
  desktop.onCompact((on) => document.documentElement.classList.toggle('compact', on));
  // Tray, taskbar and sleep commands go to the one existing controller.
  desktop.onCommand((cmd) => {
    if (cmd === 'toggle') controller.toggle();
    else if (cmd === 'play') { if (controller.state.status === 'paused') controller.resume(); }
    else if (cmd === 'pause') { if (controller.state.status !== 'idle' && controller.state.status !== 'paused') controller.pause(); }
    else if (cmd === 'next') void controller.nextTrack();
    else void controller.prevTrack();
  });
  desktop.onSeek?.((position) => controller.seek(position));
  let last = '';
  const publishTray = () => {
    const s = controller.state;
    const t = trackOf(s.queue[s.index]?.trackId);
    const r = useRoomStore.getState().room;
    const report = {
      playing: s.status === 'playing' || s.status === 'buffering',
      title: t?.title ?? '',
      artist: t?.artist ?? '',
      liked: (t?.reaction ?? 0) > 0,
      muted: s.muted,
      volume: Math.round((s.muted ? 0 : s.volume) * 100),
      roomCode: r?.code ?? null,
      roomMembers: r?.members.length ?? 0,
    };
    const key = JSON.stringify(report);
    if (key !== last) { last = key; desktop!.reportPlayer(report); }
  };
  controller.subscribe(publishTray);
  useApp.subscribe(publishTray);
  useRoomStore.subscribe(publishTray);
}

// Launch intro on the desktop app; `?splash` shows it in a browser too. The iPhone app has its
// own native launch splash (iOS 1.0.39), so the page stays out of its way there.
if ((desktop && splashEnabled()) || new URLSearchParams(location.search).has('splash')) {
  let fonts = false;
  void document.fonts.ready.then(() => { fonts = true; });
  playSplash({
    ready: () => fonts && (useApp.getState().loaded || !useApp.getState().serverOnline),
    target: () => document.querySelector('.wave-hero-title span'),
  });
}

startNativeUi();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    {desktop && <StartupUpdateBanner />}
  </StrictMode>,
);
