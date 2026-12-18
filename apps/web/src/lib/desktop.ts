/** Bridge to the desktop shell (Tauri IPC); null in a browser. */
import type { DesktopAudioQuality } from '@automix/core';
export interface ResolverStatus { selected: string; latest: string | null; canRollback: boolean; busy: boolean }
export interface AppUpdateStatus {
  phase: 'disabled' | 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error';
  currentVersion: string;
  version: string | null;
  size: number | null;
  percent: number;
  error: string | null;
}
export interface DesktopBridge {
  getAppearance?(): Promise<unknown>;
  saveAppearance?(config: unknown): Promise<unknown>;
  exportPlaylists?(playlist?: string): Promise<boolean>;
  savePostcard?(title: string, contents: string): Promise<boolean>;
  savePostcardVideo?(title: string, frame: string, audio: string): Promise<boolean>;
  windowCommand?(action: 'minimize' | 'maximize' | 'close'): Promise<void>;
  nativeMix?: Pick<import('./native-mix.ts').NativeMix, 'startSource' | 'startStation' | 'setStation' | 'prepareQueue' | 'settings' | 'stop' | 'state' | 'command'>;
  audioStart?(device?: string): Promise<{ sampleRate: number; engine: 'rust'; queueFrames: number }>;
  audioCommand?(command: import('../audio/engine.worklet.ts').EngineCommand | { cmd: 'output'; device: string } | { cmd: 'suspend' | 'resume' }): Promise<void>;
  audioStop?(): Promise<void>;
  audioDevices?(): Promise<{ deviceId: string; label: string }[]>;
  audioQuality?(mode?: DesktopAudioQuality): Promise<{ mode: DesktopAudioQuality; sampleRate: number | null }>;
  onAudio?(cb: (event: import('../audio/engine.worklet.ts').EngineEvent | { type: 'fatal'; error: string } | { type: 'waveform'; samples: number[] }) => void): () => void;
  setWaveformEnabled?(enabled: boolean): void;
  appUpdateStatus(): Promise<AppUpdateStatus>;
  appUpdateCheck(): Promise<AppUpdateStatus>;
  appUpdateDownload(): Promise<AppUpdateStatus>;
  appUpdateCancel(): Promise<AppUpdateStatus>;
  appUpdateInstall(): Promise<AppUpdateStatus>;
  openReleaseNotes?(): Promise<void>;
  openYandexToken?(): Promise<void>;
  openSpotifyUrl?(url: string): Promise<void>;
  onAppUpdate(cb: (status: AppUpdateStatus) => void): () => void;
  resolverStatus(): Promise<ResolverStatus>;
  resolverCheck(): Promise<ResolverStatus>;
  resolverInstall(): Promise<ResolverStatus>;
  resolverRollback(): Promise<ResolverStatus>;
  getSettings(): Promise<{ closeToTray: boolean; dataDir: string; version: string; backend: string; compact: boolean; compactOnTop: boolean;
    audio?: Pick<import('./native-mix.ts').NativeMixSettings, 'tone' | 'preDb' | 'playback' | 'volume' | 'muted'> & { outputDevice: string } }>;
  setCompact(on: boolean, onTop?: boolean): Promise<{ on: boolean; onTop: boolean }>;
  setTitlebarOverlay(transparent: boolean): Promise<{ transparent: boolean }>;
  onCompact(cb: (on: boolean) => void): () => void;
  setCloseToTray(value: boolean): Promise<{ closeToTray: boolean }>;
  setDiscordRpc?(enabled: boolean): Promise<{ ok?: boolean }>;
  reportRoom?(room: { code: string; relayUrl?: string; memberCount?: number; maxMembers?: number; open?: boolean; hostName?: string } | null): void;
  onDiscordRoomJoin?(cb: (invite: { code: string; relayUrl?: string }) => void): () => void;
  setGlobalHotkeys?(enabled: boolean): Promise<{ ok?: boolean }>;
  pickFolder(): Promise<string | null>;
  openDataFolder(): Promise<string>;
  importLibrary(): Promise<{ status: 'done' | 'cancelled' | 'error'; message?: string }>;
  restartBackend(): Promise<void>;
  reportPlayer(s: {
    playing: boolean;
    title: string;
    artist: string;
    liked?: boolean;
    muted?: boolean;
    volume?: number;
    roomCode?: string | null;
    roomMembers?: number;
  }): void;
  reportMediaTrack?(s: { token: string; title: string; artist: string; album: string; coverUrl: string | null }): void;
  onCommand(cb: (cmd: 'toggle' | 'play' | 'pause' | 'next' | 'prev') => void): () => void;
  onSeek?(cb: (position: number) => void): () => void;
  onBackend(cb: (state: 'ready' | 'restarting' | 'importing' | 'failed' | 'starting') => void): () => void;
  onImport(cb: (p: { done: number; total: number }) => void): () => void;
}

declare global {
  interface Window { automixDesktop?: DesktopBridge }
}

export const YANDEX_TOKEN_URL = 'https://ym-token.marshal.dev/';

export const OPEN_DESKTOP_ONBOARDING = 'mora:open-desktop-onboarding';

export const desktop: DesktopBridge | null = typeof window === 'undefined' ? null : window.automixDesktop ?? null;
