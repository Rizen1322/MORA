(() => {
  if (location.origin !== 'http://127.0.0.1:__MORA_PORT__') return;
  const token = '__MORA_ACCESS_TOKEN__';
  document.cookie = `am_token=${token}; Path=/; SameSite=Strict`;
  const invoke = async (path, body) => {
    const response = await fetch(path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Access-Token': token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body, (_key, value) => value instanceof Float32Array ? Array.from(value) : value) }) });
    const value = await response.json();
    if (!response.ok) throw Error(value.error || 'Ошибка настольного приложения');
    return value;
  };
  const native = operation => (...args) => invoke(`/api/desktop/native-mix/${operation}`, args);
  const audioListeners = new Set();
  const backendListeners = new Set();
  const importListeners = new Set();
  const roomJoinListeners = new Set();
  let pendingRoomJoin = null;
  let lastRoomJoinKey = '';
  let lastRoomJoinAt = 0;
  const triggerRoomJoin = (rawInvite) => {
    if (!rawInvite || typeof rawInvite.code !== 'string') return;
    let relayUrl = typeof rawInvite.relayUrl === 'string' ? rawInvite.relayUrl.trim() : '';
    if (relayUrl && /^https?%3A/i.test(relayUrl)) {
      try { relayUrl = decodeURIComponent(relayUrl); } catch { /* keep original */ }
    }
    const invite = { code: rawInvite.code.trim().toUpperCase(), relayUrl };
    if (!invite.code) return;
    const key = `${invite.code}|${invite.relayUrl}`;
    const now = Date.now();
    if (key === lastRoomJoinKey && now - lastRoomJoinAt < 1500) return;
    lastRoomJoinKey = key;
    lastRoomJoinAt = now;
    if (roomJoinListeners.size > 0) {
      for (const fn of roomJoinListeners) fn(invite);
    } else {
      pendingRoomJoin = invite;
    }
  };
  window.__moraDispatchRoomJoin = triggerRoomJoin;
  let importing = false;
  let failedTimer;
  const events = new EventSource('/api/desktop/audio-events?stream=control');
  events.onopen = () => { clearTimeout(failedTimer); failedTimer = undefined; for (const fn of backendListeners) fn('ready'); };
  events.onerror = () => {
    if (importing) return;
    if (!failedTimer) {
      for (const fn of backendListeners) fn('restarting');
      failedTimer = setTimeout(() => { for (const fn of backendListeners) fn('failed'); }, 30000);
    }
  };
  const dispatchAudio = e => {
    try {
      const value = JSON.parse(e.data);
      if (value && value.type === 'desktop-settings') {
        if (typeof value.globalHotkeys === 'boolean') {
          void shell('global-hotkeys', { enabled: value.globalHotkeys }).catch(() => {});
        }
        return;
      }
      if (value && value.type === 'discord-room-join' && typeof value.code === 'string') {
        void shell('window-focus').catch(() => {});
        triggerRoomJoin(value);
        return;
      }
      for (const fn of audioListeners) fn(value);
    } catch { /* invalid event */ }
  };
  events.onmessage = dispatchAudio;
  let waveforms;
  let waveformWanted = false;
  const updateWaveforms = () => {
    if (!document.hidden && audioListeners.size > 0 && waveformWanted) {
      if (!waveforms) {
        waveforms = new EventSource('/api/desktop/audio-events?stream=waveform');
        waveforms.onmessage = dispatchAudio;
      }
    } else if (waveforms) {
      waveforms.close();
      waveforms = undefined;
    }
  };
  document.addEventListener('visibilitychange', updateWaveforms);
  const shell = (action, value) => window.__TAURI_INTERNALS__.invoke('desktop_action', { action, value });
  document.addEventListener('mousedown', event => {
    if (event.button !== 0 || !(event.target instanceof Element) || !event.target.closest('.titlebar, .fp-top') ||
        event.target.closest('button, a, input, select, textarea, [role="button"]')) return;
    event.preventDefault();
    const compact = document.documentElement.classList.contains('compact');
    void shell(event.detail === 2 && !compact ? 'window-maximize' : 'window-drag').catch(() => {});
  });
  const subscribe = listeners => callback => {
    if (typeof callback !== 'function') return () => {};
    listeners.add(callback); return () => listeners.delete(callback);
  };
  const compactListeners = new Set();
  Object.defineProperty(window, '__moraImportProgress', { value: value => {
    if (value && Number.isFinite(value.done) && Number.isFinite(value.total)) for (const fn of importListeners) fn(value);
  } });
  const noEvents = () => () => {};
  const updateListeners = new Set();
  let lastUpdate = '', updateTimer;
  const publishUpdate = status => {
    const key = JSON.stringify(status);
    if (key !== lastUpdate) { lastUpdate = key; for (const fn of updateListeners) fn(status); }
    clearTimeout(updateTimer);
    // shortcut: polling instead of a push channel; 1 s while busy is enough for a progress bar.
    if (status.phase !== 'disabled') updateTimer = setTimeout(
      () => void invoke('/api/desktop/app-update').then(publishUpdate, () => publishUpdate(status)),
      ['idle', 'checking', 'downloading'].includes(status.phase) ? 1000 : 60000,
    );
    return status;
  };
  const refreshUpdate = () => { void invoke('/api/desktop/app-update').then(publishUpdate, () => {}); };
  window.addEventListener('focus', refreshUpdate);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshUpdate(); });
  const updateAction = action => () => {
    const pending = invoke(`/api/desktop/app-update/${action}`, {}).then(publishUpdate);
    setTimeout(refreshUpdate, 300);
    return pending;
  };
  setTimeout(refreshUpdate, 2000);
  window.automixDesktop = {
    savePostcard: (title, contents) => shell('save-postcard', { title, contents }),
    savePostcardVideo: (title, frame, contents) => shell('save-postcard', { title, frame, contents }),
    exportPlaylists: async playlist => {
      const data = await invoke('/api/backup/playlists' + (playlist ? '?playlist=' + encodeURIComponent(playlist) : ''));
      return shell('save-export', { name: playlist ? 'MORA-playlist.json' : 'MORA-playlists.json', contents: JSON.stringify(data) });
    },
    windowCommand: action => shell(`window-${action}`),
    nativeMix: {
      startStation: native('startStation'), setStation: native('setStation'), startSource: native('startSource'),
      prepareQueue: (from, entries, previousId, loop, _signal, replaceFuture, manifest, queueToken) =>
        native('prepareQueue')(from, entries, previousId, loop, replaceFuture, manifest, ...(queueToken === undefined ? [] : [queueToken])),
      settings: native('settings'), stop: native('stop'), state: revision => revision ? native('state')(revision) : native('state')(),
      command: (action, value) => value === undefined ? native('command')(action) : native('command')(action, value),
    },
    audioStart: device => invoke('/api/desktop/audio-start', { device }),
    audioQuality: mode => invoke('/api/desktop/audio-quality', mode === undefined ? undefined : { mode }),
    audioCommand: command => invoke('/api/desktop/audio-command', command), audioStop: () => invoke('/api/desktop/audio-stop', {}),
    audioDevices: () => invoke('/api/desktop/audio-devices'), onAudio: callback => {
      const unsubscribe = subscribe(audioListeners)(callback);
      updateWaveforms();
      return () => { unsubscribe(); updateWaveforms(); };
    },
    setWaveformEnabled: enabled => { waveformWanted = enabled === true; updateWaveforms(); },
    getSettings: async () => ({ ...await invoke('/api/desktop/settings'), ...await shell('window-settings') }),
    getAppearance: async () => (await invoke('/api/desktop/appearance')).config,
    saveAppearance: config => invoke('/api/desktop/appearance', config),
    appUpdateStatus: () => invoke('/api/desktop/app-update'), appUpdateCheck: updateAction('check'), appUpdateDownload: updateAction('download'),
    appUpdateCancel: updateAction('cancel'), onAppUpdate: subscribe(updateListeners),
    openReleaseNotes: () => shell('open-release-notes'),
    openYandexToken: () => shell('open-yandex-token'),
    openSpotifyUrl: url => shell('open-spotify-url', url),
    appUpdateInstall: async () => {
      const status = await invoke('/api/desktop/app-update');
      if (status.phase !== 'downloaded') throw Error('Сначала скачайте обновление');
      const installing = publishUpdate(await invoke('/api/desktop/app-update/install', {}));
      if (installing.phase === 'installing') {
        try { await shell('install-update'); }
        catch (error) {
          await invoke('/api/desktop/app-update/install-failed', {}).then(publishUpdate, () => {});
          throw error;
        }
      }
      return installing;
    },
    resolverStatus: () => invoke('/api/desktop/resolver'), resolverCheck: () => invoke('/api/desktop/resolver/check', {}),
    resolverInstall: () => invoke('/api/desktop/resolver/install', {}), resolverRollback: () => invoke('/api/desktop/resolver/rollback', {}),
    setCloseToTray: value => shell('close-to-tray', value === true),
    setGlobalHotkeys: enabled => shell('global-hotkeys', { enabled: enabled === true }),
    setDiscordRpc: enabled => invoke('/api/desktop/discord-rpc', { enabled: enabled === true }),
    reportRoom: room => { void invoke('/api/desktop/discord-room', { room: room ?? null }).catch(() => {}); },
    onDiscordRoomJoin: callback => {
      if (typeof callback !== 'function') return () => {};
      roomJoinListeners.add(callback);
      if (pendingRoomJoin) {
        const invite = pendingRoomJoin;
        pendingRoomJoin = null;
        queueMicrotask(() => { if (roomJoinListeners.has(callback)) callback(invite); });
      }
      return () => roomJoinListeners.delete(callback);
    },
    pickFolder: () => shell('pick-folder'),
    openDataFolder: () => shell('open-data-folder'), importLibrary: async () => {
      importing = true; for (const fn of backendListeners) fn('importing');
      try { return await shell('import-library'); }
      finally { importing = false; if (events.readyState === EventSource.OPEN) for (const fn of backendListeners) fn('ready'); }
    },
    restartBackend: () => shell('restart-backend'),
    setCompact: async (on, onTop) => {
      const result = await shell('compact', { on: on === true, onTop: onTop !== false });
      for (const fn of compactListeners) fn(result.on);
      return result;
    },
    setTitlebarOverlay: transparent => shell('overlay', transparent === true), onCompact: subscribe(compactListeners),
    reportPlayer: state => { void shell('player-state', {
      playing: state?.playing === true,
      title: String(state?.title ?? '').slice(0, 200),
      artist: String(state?.artist ?? '').slice(0, 200),
      liked: state?.liked === true,
      muted: state?.muted === true,
      volume: Number.isFinite(Number(state?.volume)) ? Math.max(0, Math.min(100, Math.round(Number(state.volume)))) : 100,
      roomCode: typeof state?.roomCode === 'string' ? state.roomCode.slice(0, 12) : '',
      roomMembers: Number.isFinite(Number(state?.roomMembers)) ? Math.max(0, Math.round(Number(state.roomMembers))) : 0,
    }).catch(() => {}); },
    reportMediaTrack: track => { void invoke('/api/desktop/media-track', track).catch(() => {}); },
    onCommand: noEvents, onSeek: noEvents, onBackend: subscribe(backendListeners), onImport: subscribe(importListeners),
  };
})();
