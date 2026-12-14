import { create } from 'zustand';
import { flushSync } from 'react-dom';
import { PlayerController, type PlayerSnapshot } from '../audio/controller.ts';
import { api, type AppSettings, type HandoffPayload, type MixExportStatus, type PlaylistSummary, type ProviderInfo, type RemoteStatePayload, type Track } from '../lib/api.ts';
import { methodShort } from '../lib/format.ts';
import { sanitizePlayback, type PlaybackSettings, type ToneSettings } from '@automix/core';
import { useDownloads } from './downloads.ts';
import { throttleClock } from '../lib/clockThrottle.ts';
import { desktop } from '../lib/desktop.ts';
import { nativePlaybackControls } from '../lib/playback-trace.ts';
import { presentNativePlayer } from '../lib/native-player.ts';

let playerTransition: ViewTransition | undefined;

export interface Toast {
  id: number;
  kind: 'error' | 'info' | 'success';
  text: string;
}

export interface UploadJob {
  total: number;
  done: number;
  failed: { name: string; error: string }[];
  duplicates: number;
  current: string | null;
  active: boolean;
}

const pinsKey = 'mora.sidebarPlaylistIds';
function readPins(): string[] | undefined {
  try {
    const ids = JSON.parse(localStorage.getItem(pinsKey) ?? 'null');
    if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) return ids;
  } catch { /* Storage is optional. */ }
}
function savePins(ids: string[]) {
  try { localStorage.setItem(pinsKey, JSON.stringify(ids)); } catch { /* Keep in memory. */ }
}

const SIDEBAR_STORAGE_KEY = 'mora.sidebarCollapsed';
function readSidebarCollapsed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
      ? localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1'
      : false;
  } catch {
    return false;
  }
}
function writeSidebarCollapsed(collapsed: boolean): void {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0');
    }
  } catch {
    /* ignore storage failures */
  }
}

interface AppState {
  tracks: Map<string, Track>;
  hiddenTracks: ReadonlySet<string>;
  order: string[];
  loaded: boolean;
  loadError: string | null;
  playlists: PlaylistSummary[];
  sidebarPlaylistIds: string[] | undefined;
  togglePlaylistPin: (id: string) => void;
  providers: ProviderInfo[];
  providersLoaded: boolean;
  settings: AppSettings | null;
  player: PlayerSnapshot;
  toasts: Toast[];
  upload: UploadJob | null;
  queueOpen: boolean;
  /** One side panel at a time in the right column: the queue (queueOpen), sound or lyrics. */
  panel: 'sound' | 'lyrics' | null;
  fullPlayer: boolean;
  sidebarCollapsed: boolean;
  serverOnline: boolean;
  ffmpegMissing: boolean;
  lyricsReady:{trackId:string;hash:string}|null;
  mixExports: Record<string, MixExportStatus>;
  analysisTick: number;
  remoteClients: number;
  loadLibrary: () => Promise<void>;
  setTracksHidden: (ids: string[], hidden: boolean) => Promise<void>;
  refreshTracks: (ids: string[]) => Promise<void>;
  loadPlaylists: () => Promise<void>;
  loadProviders: (force?: boolean) => Promise<void>;
  loadSettings: () => Promise<void>;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  patchTrack: (id: string, patch: Partial<Track>) => void;
  /** Adds or refreshes one track without reloading the whole library. */
  upsertTrack: (t: Track) => void;
  /** Applies tone at once; saving to the server is debounced while a slider moves. */
  setTone: (tone: ToneSettings) => void;
  setPlayback: (settings: PlaybackSettings) => void;
  toast: (text: string, kind?: Toast['kind']) => void;
  dismissToast: (id: number) => void;
  setUpload: (u: UploadJob | null) => void;
  setQueueOpen: (v: boolean) => void;
  setPanel: (p: 'sound' | 'lyrics' | null) => void;
  setFullPlayer: (v: boolean) => void;
  setSidebarCollapsed: (v: boolean) => void;
  toggleSidebar: () => void;
}

let toastId = 0;
let toneTimer: ReturnType<typeof setTimeout> | null = null;
let playbackTimer: ReturnType<typeof setTimeout> | null = null;
let settingsRevision = 0;
let settingsLoadRevision = 0;
let providersLoadRevision = 0;
let settingsSaves: Promise<unknown> = Promise.resolve();
let libraryReads: Promise<void> | undefined;

function readLibrary(work: () => Promise<void>): Promise<void> {
  const pending = libraryReads ? libraryReads.then(work) : work();
  const settled = pending.catch(() => {});
  libraryReads = settled;
  void settled.then(() => { if (libraryReads === settled) libraryReads = undefined; });
  return pending;
}

export const useApp = create<AppState>((set, get) => ({
  tracks: new Map(),
  hiddenTracks: new Set(),
  order: [],
  loaded: false,
  loadError: null,
  playlists: [],
  sidebarPlaylistIds: readPins(),
  togglePlaylistPin: (id) => {
    const ids = get().sidebarPlaylistIds ?? [];
    const next = ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id];
    savePins(next);
    set({ sidebarPlaylistIds: next });
  },
  providers: [],
  providersLoaded: false,
  settings: null,
  player: null as unknown as PlayerSnapshot,
  toasts: [],
  upload: null,
  queueOpen: false,
  panel: null,
  fullPlayer: false,
  sidebarCollapsed: readSidebarCollapsed(),
  serverOnline: true,
  ffmpegMissing: false,
  lyricsReady:null,
  mixExports: {},
  analysisTick: 0,
  remoteClients: 0,

  loadLibrary: () => readLibrary(async () => {
    try {
      const { tracks, hiddenTrackIds } = await api.library();
      // Search results that were only played stay playable (map) but out of the collection (order).
      set({ tracks: new Map(tracks.map((t) => [t.id, t])), hiddenTracks: new Set(hiddenTrackIds),
        order: tracks.filter((t) => t.saved !== false).map((t) => t.id), loaded: true, loadError: null, serverOnline: true });
    } catch (e) {
      set({ loaded: true, loadError: (e as Error).message, serverOnline: false });
    }
  }),
  setTracksHidden: (ids, hidden) => readLibrary(async () => {
    const { hiddenTrackIds } = await api.setTracksHidden(ids, hidden);
    set({ hiddenTracks: new Set(hiddenTrackIds) });
  }),
  refreshTracks: async (ids) => {
    if (!get().loaded || get().loadError) return get().loadLibrary();
    try {
      await readLibrary(async () => {
        const { tracks, removed } = await api.libraryChanges(ids);
        const state = get();
        const updated = new Map(state.tracks);
        let reorder = removed.some(id => updated.get(id)?.saved !== false && updated.has(id));
        for (const id of removed) updated.delete(id);
        for (const track of tracks) {
          const previous = updated.get(track.id);
          if ((previous?.saved !== false && !!previous) !== (track.saved !== false)
            || (track.saved !== false && (previous?.title !== track.title || previous?.addedAt !== track.addedAt))) reorder = true;
          updated.set(track.id, track);
        }
        const order = reorder ? [...updated.values()].filter(track => track.saved !== false)
          .sort((a, b) => b.addedAt - a.addedAt || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0)).map(track => track.id) : state.order;
        if (tracks.length || removed.some(id => state.tracks.has(id))) set({ tracks: updated, order });
      });
    } catch { await get().loadLibrary(); }
  },
  loadPlaylists: async () => {
    try {
      const { playlists } = await api.playlists();
      // Preserve the existing sidebar once. New playlists start in Collection.
      const saved = get().sidebarPlaylistIds;
      const sidebarPlaylistIds = saved ?? playlists.map(p => p.id);
      if (!saved) savePins(sidebarPlaylistIds);
      set({ playlists, sidebarPlaylistIds });
    } catch {
      /* offline */
    }
  },
  loadProviders: async (force = false) => {
    const request = ++providersLoadRevision;
    try {
      const { providers } = await api.providers(force);
      if (request === providersLoadRevision) set({ providers, providersLoaded: true });
    } catch {
      if (request === providersLoadRevision) set({ providersLoaded: true });
    }
  },
  loadSettings: async () => {
    const request = ++settingsLoadRevision;
    try {
      await settingsSaves.catch(() => {});
      const revision = settingsRevision;
      const s = await api.settings();
      // Server settings are the source of truth for tone and speed/pitch. desktop.json's audio
      // block is a native-playback mirror and can lag behind a change made while Web Audio was
      // active; reading it here used to reset the equalizer on every launch.
      const audio = (await desktop?.getSettings().catch(() => null))?.audio;
      if (audio) controller.outputDevice = audio.outputDevice;
      if (revision !== settingsRevision || request !== settingsLoadRevision) return;
      const changed = get().settings !== null && JSON.stringify(get().settings?.automix) !== JSON.stringify(s.automix);
      set({ settings: s });
      if (changed) controller.onSettingsChanged(s.automix.loudnessTarget);
      else controller.setLoudnessTarget(s.automix.loudnessTarget);
      controller.instantNext = s.automix.mixOnNext === false;
      controller.setTone(s.sound.tone);
      controller.setPlayback(s.sound.playback);
    } catch {
      /* offline */
    }
  },
  saveSettings: async (patch) => {
    const cur = get().settings;
    if (!cur) return;
    const merged: AppSettings = {
      automix: { ...cur.automix, ...(patch.automix ?? {}) },
      wave: { ...cur.wave, ...(patch.wave ?? {}) },
      ui: { ...cur.ui, ...(patch.ui ?? {}) },
      sound: { ...cur.sound, ...(patch.sound ?? {}) },
      yandex: { ...cur.yandex, ...(patch.yandex ?? {}) },
      downloads: { autoLiked: false, ...cur.downloads, ...(patch.downloads ?? {}) },
      ...(cur.desktop || patch.desktop ? { desktop: { ...(cur.desktop ?? {}), ...(patch.desktop ?? {}) } } : {}),
    };
    const revision = ++settingsRevision;
    set({ settings: merged });
    try {
      // Persist in order; an older reply cannot undo a slider the user is moving.
      const pending = settingsSaves.catch(() => {}).then(() => api.saveSettings(merged));
      settingsSaves = pending;
      const saved = await pending;
      if (revision !== settingsRevision) return;
      set({ settings: saved });
      controller.onSettingsChanged(saved.automix.loudnessTarget);
      controller.instantNext = saved.automix.mixOnNext === false;
      controller.setPlayback(saved.sound.playback);
    } catch (e) {
      get().toast(`Настройки не сохранены: ${(e as Error).message}`, 'error');
    }
  },
  setPlayback: (settings) => {
    const cur = get().settings;
    if (!cur) return;
    settingsRevision++;
    const playback = sanitizePlayback(settings);
    controller.setPlayback(playback);
    set({ settings: { ...cur, sound: { ...cur.sound, playback } } });
    if (playbackTimer) clearTimeout(playbackTimer);
    playbackTimer = setTimeout(() => void get().saveSettings({ sound: get().settings!.sound }), 400);
  },
  setTone: (tone) => {
    const cur = get().settings;
    if (!cur) return;
    settingsRevision++;
    controller.setTone(tone);
    set({ settings: { ...cur, sound: { ...cur.sound, tone } } });
    if (toneTimer) clearTimeout(toneTimer);
    toneTimer = setTimeout(() => void get().saveSettings({ sound: { ...get().settings!.sound, tone } }), 400);
  },
  upsertTrack: (t) => {
    const m = new Map(get().tracks);
    m.set(t.id, t);
    const order = get().order;
    set({ tracks: m, order: t.saved !== false && !order.includes(t.id) ? [t.id, ...order] : t.saved === false ? order.filter((id) => id !== t.id) : order });
  },
  patchTrack: (id, patch) => {
    const t = get().tracks.get(id);
    if (!t) return;
    const m = new Map(get().tracks);
    m.set(id, { ...t, ...patch });
    set({ tracks: m });
  },
  toast: (text, kind = 'info') => {
    const id = ++toastId;
    set({ toasts: [...get().toasts.slice(-3), { id, kind, text }] });
    setTimeout(() => get().dismissToast(id), kind === 'error' ? 7000 : 4000);
  },
  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
  setUpload: (u) => set({ upload: u }),
  setQueueOpen: (v) => set(v ? { queueOpen: true, panel: null } : { queueOpen: false }),
  setPanel: (p) => set(p ? { panel: p, queueOpen: false } : { panel: null }),
  setFullPlayer: (v) => {
    if (v && phone && presentNativePlayer(nativePlaybackControls(), () => set({ fullPlayer: true }))) return;
    if (desktop && document.startViewTransition) {
      if (playerTransition) {
        playerTransition.skipTransition();
        playerTransition = undefined;
      }
      if (get().fullPlayer === v) return;
      const motion = get().settings?.ui.motion ?? 'system';
      if (motion !== 'reduced' && (motion === 'full' || !matchMedia('(prefers-reduced-motion: reduce)').matches)
          && !document.documentElement.classList.contains('compact')
          && Array.from(document.querySelectorAll('[data-player-cover]')).some((cover) => cover.getClientRects().length)) {
        const transition = document.startViewTransition(() => {
          if (playerTransition === transition) flushSync(() => set({ fullPlayer: v }));
        });
        playerTransition = transition;
        // A window resize can skip the animation while still applying the player state.
        void transition.ready.catch(() => {});
        void transition.finished.finally(() => {
          if (playerTransition === transition) playerTransition = undefined;
        }).catch(() => {});
        return;
      }
    }
    set({ fullPlayer: v });
  },
  setSidebarCollapsed: (v) => {
    writeSidebarCollapsed(v);
    set({ sidebarCollapsed: v });
  },
  toggleSidebar: () => {
    const next = !get().sidebarCollapsed;
    writeSidebarCollapsed(next);
    set({ sidebarCollapsed: next });
  },
}));

export const controller = new PlayerController(
  (id) => useApp.getState().tracks.get(id),
  (msg, kind) => useApp.getState().toast(msg, kind === 'error' ? 'error' : 'info'),
  (ids) => {
    const st = useApp.getState();
    if (!ids || ids.length > 128) return st.loadLibrary();
    return ids.length ? st.refreshTracks([...new Set(ids)]) : Promise.resolve();
  },
);
useApp.setState({ player: controller.state });
// Phone: the engine's ~20 clock ticks a second re-rendered the whole player; 5 a second is enough there.
export const phone = typeof document !== 'undefined' && document.documentElement.classList.contains('mora-mobile');
// With the screen locked or the window minimized nobody sees the clock: hidden pages get real changes
// only, the latest state on return.
controller.subscribe(throttleClock((s) => useApp.setState({ player: s }), () => controller.state, phone ? 200 : desktop ? 100 : 0, () => typeof document !== 'undefined' && document.hidden));
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (!document.hidden) useApp.setState({ player: controller.state }); });

export function trackOf(id: string | undefined | null): Track | undefined {
  return id ? useApp.getState().tracks.get(id) : undefined;
}

let lastHandoffPushAt = 0;
export function markHandoffPushed(): void {
  lastHandoffPushAt = Date.now();
}

export async function applyHandoff(h: HandoffPayload | null | undefined): Promise<boolean> {
  if (!h) return false;
  if (!useApp.getState().tracks.has(h.trackId) || h.queueTrackIds?.some(id => !useApp.getState().tracks.has(id))) {
    await useApp.getState().loadLibrary();
  }
  const tracks = useApp.getState().tracks;
  const normalized = (text: string) => text.trim().toLowerCase();
  const title = normalized(h.title ?? '');
  const artist = normalized(h.artist ?? '');
  const currentId = tracks.has(h.trackId) ? h.trackId : title
    ? [...tracks.values()].find(track => normalized(track.title) === title
      && (!artist || normalized(track.artist ?? '') === artist))?.id
    : undefined;
  if (!currentId) return false;
  const rawIds = h.queueTrackIds ?? [];
  const selected = h.queueIndex ?? rawIds.indexOf(h.trackId);
  const ids = rawIds.flatMap((id, index) => index === selected && id === h.trackId ? [currentId] : tracks.has(id) ? [id] : []);
  const index = selected >= 0 && rawIds[selected] === h.trackId
    ? rawIds.slice(0, selected).filter(id => tracks.has(id)).length : ids.indexOf(currentId);
  if (!ids.includes(currentId)) ids.unshift(currentId);
  const position = Number.isFinite(h.positionSec) ? Math.max(0, h.positionSec) : 0;
  await controller.playTracks(ids, Math.max(0, index), { type: 'queue', label: 'Handoff' }, undefined,
    { position, paused: !h.playing });
  return true;
}

function buildRemoteState(s: PlayerSnapshot): RemoteStatePayload {
  const cur = trackOf(s.queue[s.index]?.trackId);
  const nxt = trackOf(s.queue[s.index + 1]?.trackId);
  return {
    playing: s.status === 'playing' || s.status === 'buffering',
    position: s.position,
    duration: s.duration,
    trackId: cur?.id ?? null,
    title: cur?.title ?? '',
    artist: cur?.artist ?? '',
    coverUrl: cur?.coverUrl ?? null,
    volume: s.volume,
    muted: s.muted,
    shuffle: s.shuffle,
    repeat: s.repeat,
    nextTitle: nxt?.title ?? '',
    nextArtist: nxt?.artist ?? '',
    transitionActive: !!s.transition?.active,
    transitionMethod: s.transition?.active ? methodShort(s.transition.plan) : '',
    updatedAt: Date.now(),
  };
}

function handleRemoteEvent(e: Record<string, unknown>): void {
  if (typeof e.clients === 'number') {
    useApp.setState({ remoteClients: e.clients });
  }
  const cmd = typeof e.command === 'string' ? e.command : typeof e.action === 'string' ? e.action : null;
  if (!cmd) return;
  const p = controller.state;
  // MCP tools and other remote clients may send ids either as the value itself or as { trackIds }.
  const trackIds = ((): string[] => {
    const value = e.value;
    const raw = Array.isArray(value) ? value
      : value && typeof value === 'object' && Array.isArray((value as { trackIds?: unknown }).trackIds) ? (value as { trackIds: unknown[] }).trackIds
      : [];
    return raw.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 160).slice(0, 100);
  })();
  switch (cmd) {
    case 'play': if (p.status === 'paused') controller.resume(); break;
    case 'resume': if (p.status === 'paused') controller.resume(); break;
    case 'pause': if (p.status === 'playing' || p.status === 'buffering') controller.pause(); break;
    case 'toggle': controller.toggle(); break;
    case 'next': void controller.nextTrack(); break;
    case 'play-track': if (trackIds.length) void controller.playTracks(trackIds, 0, { type: 'queue', label: 'MCP' }); break;
    case 'queue-add': if (trackIds.length) controller.addToQueue(trackIds); break;
    case 'queue-clear': controller.clearUpcoming(); break;
    case 'prev': void controller.prevTrack(); break;
    case 'mixnow': void controller.mixNow(typeof e.style === 'string' ? e.style : undefined); break;
    case 'seek': if (typeof e.position === 'number') controller.seek(e.position); break;
    case 'volume': if (typeof e.volume === 'number') controller.setVolume(e.volume); break;
    case 'mute': controller.toggleMute(); break;
    case 'shuffle': controller.toggleShuffle(); break;
    case 'repeat': controller.cycleRepeat(); break;
    case 'like': {
      const t = trackOf(p.queue[p.index]?.trackId);
      if (t) void api.react(t.id, t.reaction > 0 ? 0 : 1).then((r) => {
        useApp.getState().patchTrack(t.id, { reaction: r.value });
        controller.sendYandexReactionFeedback(t.id, r.value);
      }).catch(() => {});
      break;
    }
  }
}

/** Subscribes to server-sent events and keeps the store in sync. */
export function connectEvents(): () => void {
  let es: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let libTimer: ReturnType<typeof setTimeout> | null = null;
  let remotePublishAt = 0;
  let lastPublishedKey = '';
  let remoteTimer: ReturnType<typeof setTimeout> | null = null;

  const pushRemote = (force = false) => {
    const s = controller.state;
    const clients = useApp.getState().remoteClients;
    const key = `${s.queue[s.index]?.trackId ?? ''}:${s.status}:${!!s.transition?.active}:${s.shuffle}:${s.repeat}:${s.muted}:${Math.round(s.volume * 20)}`;
    const structural = key !== lastPublishedKey;
    if (!force && !structural && clients <= 0) return;
    const now = Date.now();
    const minWait = clients > 0 ? 1500 : 5000;
    if (!force && !structural && now - remotePublishAt < minWait) return;
    if (now - remotePublishAt < 400) {
      if (!remoteTimer) {
        remoteTimer = setTimeout(() => {
          remoteTimer = null;
          pushRemote(true);
        }, 450);
      }
      return;
    }
    remotePublishAt = now;
    lastPublishedKey = key;
    void api.pushRemoteState(buildRemoteState(s)).then((r) => {
      if (typeof r?.clients === 'number' && r.clients !== useApp.getState().remoteClients) {
        useApp.setState({ remoteClients: r.clients });
      }
    }).catch(() => {});
  };

  const unsubRemote = controller.subscribe(() => pushRemote(false));

  const changedTracks = new Set<string>();
  let reloadAll = false;
  let connectionLost = false;
  const reloadLib = (id?: string) => {
    if (id) changedTracks.add(id);
    else reloadAll = true;
    if (libTimer) return;
    libTimer = setTimeout(() => {
      libTimer = null;
      const st = useApp.getState();
      const all = reloadAll || changedTracks.size > 128;
      const ids = [...changedTracks];
      reloadAll = false;
      changedTracks.clear();
      if (all) void st.loadLibrary();
      else if (ids.length) void st.refreshTracks(ids);
    }, 140);
  };
  const open = () => {
    es = new EventSource('/api/events');
    es.onopen = () => {
      const reconnect = connectionLost || !useApp.getState().serverOnline;
      connectionLost = false;
      if (reconnect) void useApp.getState().loadSettings(); // Native screens may have saved while WebContent was suspended.
      useApp.setState({serverOnline:true});
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('mora:events-connected'));
      if(reconnect)void useApp.getState().loadLibrary().then(()=>{
        const p=useApp.getState().player,ids=p.queue.slice(Math.max(0,p.index),p.index+2).map(e=>e.trackId);
        for(const id of ids)controller.onAnalysisDone(id);
        if(ids[0])useApp.setState({lyricsReady:{trackId:ids[0],hash:''}});
      });
    };
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      const st = useApp.getState();
      if (e.type === 'import' && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('mora:import-progress', { detail: e }));
      else if (e.type === 'library') reloadLib(typeof e.trackId === 'string' ? e.trackId : undefined);
      else if (e.type === 'settings') void st.loadSettings();
      else if(e.type==='lyrics'&&typeof e.trackId==='string'&&typeof e.hash==='string')useApp.setState({lyricsReady:{trackId:e.trackId,hash:e.hash}});
      else if (e.type === 'download') {
        useDownloads.getState().upsert(e.job);
        if (e.job.state === 'done') reloadLib(typeof e.job.trackId === 'string' ? e.job.trackId : undefined);
      }
      else if (e.type === 'playlists') void st.loadPlaylists();
      else if (e.type === 'transition-recipe' && typeof e.playlistId === 'string') controller.refreshPlaylistTransitions(e.playlistId);
      else if (e.type === 'providers') void st.loadProviders(true);
      else if (e.type === 'mix-export' && typeof e.jobId === 'string') {
        const prev = st.mixExports[e.jobId];
        useApp.setState({
          mixExports: {
            ...st.mixExports,
            [e.jobId]: {
              jobId: e.jobId,
              playlistId: prev?.playlistId ?? e.playlistId ?? '',
              title: prev?.title ?? e.title ?? '',
              format: prev?.format ?? e.format ?? 'm4a',
              status: e.status ?? prev?.status ?? 'running',
              progress: typeof e.progress === 'number' ? e.progress : (prev?.progress ?? 0),
              trackIndex: typeof e.trackIndex === 'number' ? e.trackIndex : (prev?.trackIndex ?? 0),
              totalTracks: typeof e.totalTracks === 'number' ? e.totalTracks : (prev?.totalTracks ?? 0),
              chapters: prev?.chapters,
              error: e.error,
            },
          },
        });
      }
      else if (e.type === 'handoff') {
        if (Date.now() - lastHandoffPushAt > 2000) {
          const payload = e.snapshot as HandoffPayload;
          void applyHandoff(payload).then((applied) => {
            if (applied) useApp.getState().toast('Сессия перенесена с другого устройства', 'info');
          }).catch(() => {});
        }
      }
      else if (e.type === 'remote') {
        handleRemoteEvent(e as Record<string, unknown>);
        if (typeof e.clients === 'number' && e.clients > 0) pushRemote(true);
      }
      else if (e.type === 'analysis') {
        useApp.setState((s) => ({ analysisTick: s.analysisTick + 1 }));
        if (e.trackId) {
          const t = st.tracks.get(e.trackId);
          if (t) st.patchTrack(e.trackId, { analysis: { ...t.analysis, status: e.status, progress: e.progress, error: e.error } });
          if (e.status === 'done' || e.status === 'error') {
            if (e.status === 'done') {
              if (e.asset === 'vocals' && typeof e.revision === 'string') controller.onVocalsChanged(e.trackId, e.revision);
              else {
                // The event has status only. Fetch LUFS/peaks before applying
                // normalization, rather than marking stale metadata as done.
                void api.track(e.trackId).then(fresh => {
                  const current = useApp.getState().tracks.get(e.trackId);
                  if ((current?.binding?.assetId ?? e.trackId) !== (fresh.binding?.assetId ?? fresh.id)) return;
                  useApp.getState().patchTrack(e.trackId, { analysis: fresh.analysis });
                  controller.onAnalysisDone(e.trackId);
                }).catch(() => { reloadLib(); });
              }
            }
          }
        }
      }
    };
    es.onerror = () => {
      connectionLost = true;
      useApp.setState({ serverOnline: false });
      es?.close();
      retry = setTimeout(open, 3000);
    };
  };
  open();
  return () => {
    unsubRemote();
    es?.close();
    if (retry) clearTimeout(retry);
    if(libTimer)clearTimeout(libTimer);
    if (remoteTimer) clearTimeout(remoteTimer);
  };
}
