import { create } from 'zustand';
import { controller, useApp } from '../store/app.ts';
import { api, ApiError } from './api.ts';
import { refreshSpotifyConnection } from './spotify-connection.ts';

type Track = {
  id: string;
  name: string;
  artists: { name: string }[];
  album: { images: { url: string }[] };
};
type Playback = {
  paused: boolean;
  position: number;
  duration: number;
  track_window: { current_track: Track };
};
interface SpotifyPlayer {
  connect(): Promise<boolean>;
  disconnect(): void;
  activateElement(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  previousTrack(): Promise<void>;
  nextTrack(): Promise<void>;
  seek(ms: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  getCurrentState(): Promise<Playback | null>;
  addListener(event: 'ready' | 'not_ready', listener: (event: { device_id: string }) => void): void;
  addListener(event: 'player_state_changed', listener: (state: Playback | null) => void): void;
  addListener(event: 'initialization_error' | 'authentication_error' | 'account_error' | 'playback_error' | 'autoplay_failed', listener: () => void): void;
}
type Sdk = { Player: new (options: { name: string; volume: number; getOAuthToken: (receive: (token: string) => void) => void }) => SpotifyPlayer };
declare global {
  interface Window {
    Spotify?: Sdk;
    onSpotifyWebPlaybackSDKReady?: () => void;
  }
}

export const useSpotifyPlayback = create<{
  active: boolean; busy: boolean; playback: Playback | null; volume: number; error: string | null;
}>(() => ({ active: false, busy: false, playback: null, volume: 0.7, error: null }));

let sdkLoading: Promise<Sdk> | undefined;
let player: SpotifyPlayer | undefined;
let ready: Promise<string> | undefined;
let deviceId: string | undefined;
let revision = 0;
let unsubscribe: (() => void) | undefined;

function loadSdk(): Promise<Sdk> {
  if (window.Spotify) return Promise.resolve(window.Spotify);
  sdkLoading ??= new Promise<Sdk>((resolve, reject) => {
    const script = document.createElement('script');
    const complete = (error?: Error) => {
      clearTimeout(timer);
      delete window.onSpotifyWebPlaybackSDKReady;
      if (!error && window.Spotify) resolve(window.Spotify);
      else {
        script.remove();
        reject(error ?? new Error('Spotify Web Playback SDK недоступен.'));
      }
    };
    const timer = window.setTimeout(() => complete(new Error('Spotify долго загружает плеер. Попробуйте ещё раз.')), 12_000);
    script.src = 'https://sdk.scdn.co/spotify-player.js';
    script.async = true;
    script.onerror = () => complete(new Error('Не удалось загрузить плеер Spotify.'));
    window.onSpotifyWebPlaybackSDKReady = () => complete();
    document.head.append(script);
  }).catch((error: unknown) => {
    sdkLoading = undefined;
    throw error;
  });
  return sdkLoading;
}

function resetDevice() {
  const previous = player;
  player = deviceId = ready = undefined;
  previous?.disconnect();
}

export function prepareSpotify(): Promise<string> {
  if (deviceId) return Promise.resolve(deviceId);
  if (ready) return ready;
  resetDevice();
  const request = loadSdk().then(sdk => new Promise<string>((resolve, reject) => {
    if (ready !== request) { reject(new Error('Подключение Spotify отменено.')); return; }
    function failed(message: string) {
      clearTimeout(timer);
      if (player !== instance) return;
      resetDevice();
      useSpotifyPlayback.setState({ active: false, playback: null, error: message });
      reject(new Error(message));
    }
    const timer = window.setTimeout(() => failed('Плеер Spotify не подключился. Попробуйте ещё раз.'), 15_000);
    const instance = player = new sdk.Player({
      name: 'MORA', volume: useSpotifyPlayback.getState().volume,
      getOAuthToken: receive => void api.spotifyToken().then(({ token }) => {
        if (player === instance) receive(token);
      }).catch((error: Error) => {
        if (error instanceof ApiError && error.status === 401) void refreshSpotifyConnection();
        failed(error.message);
      }),
    });
    instance.addListener('ready', ({ device_id }) => {
      if (player !== instance) return;
      clearTimeout(timer);
      deviceId = device_id;
      useSpotifyPlayback.setState({ error: null });
      resolve(device_id);
    });
    instance.addListener('not_ready', () => failed('Плеер Spotify потерял соединение. Выберите трек, чтобы подключиться снова.'));
    instance.addListener('initialization_error', () => failed('WebView2 не смог запустить защищённое воспроизведение Spotify.'));
    instance.addListener('account_error', () => failed('Для воспроизведения нужен Spotify Premium.'));
    instance.addListener('authentication_error', () => failed('Spotify отклонил вход. Переподключите аккаунт и проверьте настройки Dashboard.'));
    instance.addListener('playback_error', () => report('Spotify не смог воспроизвести этот трек.'));
    instance.addListener('autoplay_failed', () => report('Нажмите «Воспроизвести» в MORA, чтобы разрешить звук.'));
    instance.addListener('player_state_changed', playback => {
      if (player === instance) useSpotifyPlayback.setState({ playback });
    });
    void instance.connect().then(connected => {
      if (!connected) failed('Spotify отклонил подключение локального плеера.');
    }).catch(() => failed('Не удалось подключить локальный плеер Spotify.'));
  })).finally(() => { if (ready === request) ready = undefined; });
  ready = request;
  return request;
}

function report(message: string) {
  useSpotifyPlayback.setState({ error: message });
  useApp.getState().toast(message, 'error');
}

const localPlaying = () => ['playing', 'loading', 'buffering'].includes(controller.state.status);

function watchLocalPlayback() {
  unsubscribe ??= controller.subscribe(() => {
    if (!localPlaying() || !useSpotifyPlayback.getState().active) return;
    revision++;
    useSpotifyPlayback.setState({ active: false, busy: false, playback: null });
    const instance = player;
    void instance?.pause().catch(() => { if (player === instance) resetDevice(); });
  });
}

export async function playSpotify(selection: Parameters<typeof api.spotifyPlay>[1]) {
  const store = useSpotifyPlayback;
  if (store.getState().busy) return;
  const request = ++revision;
  store.setState({ busy: true, error: null });
  try {
    // On a ready player this runs inside the user's click handler.
    const activation = player?.activateElement();
    await activation;
    const id = await prepareSpotify();
    if (!activation) await player?.activateElement();
    if (request !== revision) return;
    watchLocalPlayback();
    if (localPlaying()) controller.pause();
    store.setState({ active: true });
    const instance = player;
    await api.spotifyPlay(id, selection);
    if (request !== revision) {
      if (!store.getState().active && player === instance) void instance?.pause().catch(() => { if (player === instance) resetDevice(); });
      return;
    }
    const state = await instance?.getCurrentState().catch(() => null);
    if (state && request === revision) store.setState({ playback: state });
  } catch (error) {
    if (request === revision) {
      if (error instanceof ApiError && error.status === 401) void refreshSpotifyConnection();
      if (!store.getState().playback) store.setState({ active: false });
      report((error as Error).message);
    }
  } finally {
    if (request === revision) store.setState({ busy: false });
  }
}

export function disconnectSpotify() {
  revision++;
  resetDevice();
  unsubscribe?.();
  unsubscribe = undefined;
  useSpotifyPlayback.setState({ active: false, busy: false, playback: null, error: null });
}

export async function spotifyCommand(command: 'toggle' | 'pause' | 'play' | 'next' | 'prev' | 'seek' | 'volume', value = 0) {
  const instance = player;
  if (!instance) return;
  try {
    switch (command) {
      case 'toggle':
        if (!useSpotifyPlayback.getState().playback?.paused) { await instance.pause(); break; }
        await instance.activateElement();
        await instance.resume();
        break;
      case 'pause': await instance.pause(); break;
      case 'play': await instance.activateElement(); await instance.resume(); break;
      case 'next': await instance.nextTrack(); break;
      case 'prev': await instance.previousTrack(); break;
      case 'seek': await instance.seek(value); break;
      case 'volume': await instance.setVolume(value); useSpotifyPlayback.setState({ volume: value }); break;
    }
  } catch {
    report('Spotify не выполнил команду плеера.');
  }
}

export async function syncSpotifyPosition() {
  const instance = player;
  if (!instance) return;
  const playback = await instance.getCurrentState().catch(() => null);
  if (playback && instance === player && useSpotifyPlayback.getState().active) useSpotifyPlayback.setState({ playback });
}
