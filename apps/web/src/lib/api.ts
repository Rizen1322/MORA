import type { SoundSettings, PhraseMixRecipe } from '@automix/core';
export interface TransitionRecipeContext { playlistId: string; fromItemId: number; toItemId: number }
import type { TrackAnalysis, TransitionPlan, AutoMixSettings, TransitionRating, TransitionRatingReason } from '@automix/core';
import type { CatalogAlbumPage, CatalogArtistPage, CatalogSearchResult, CatalogSearchType, CatalogTrack } from '@automix/core';
import { nativePlaybackControls } from './playback-trace.ts';
export interface ReactionSync { status: 'synced' | 'pending' | 'error' | 'local'; error?: string }
export interface ReactionResult { value: number; sync?: ReactionSync }
export type YandexLikesDestination = { playlistId: string } | { playlistName: string };
export interface YandexLikesJob { playlist?: { id: string; name: string; exists: boolean }; id: string; state: 'listing' | 'running' | 'paused' | 'done' | 'error' | 'cancelled'; busy: boolean; total: number; done: number; failed: number; skipped: number; preparing: number; message: string }

export interface YearInReview {
  year: number;
  years: number[];
  plays: number;
  playedMs: number;
  uniqueTracks: number;
  activeDays: number;
  longestStreak: number;
  months: number[];
  topTracks: { id: string; title: string; artist: string; plays: number; coverUrl: string | null }[];
  topArtists: { artist: string; plays: number }[];
}

export interface AnalysisSummary {
  status: 'none' | 'pending' | 'running' | 'done' | 'error' | 'cancelled';
  bpm?: number | null;
  camelot?: string;
  keyName?: string;
  energy?: number;
  rhythm?: number;
  lufs?: number;
  truePeak?: number;
  error?: string;
  progress?: number;
}

export interface Track {
  id: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  trackNo: number | null;
  discNo: number | null;
  year: number | null;
  genre: string;
  duration: number;
  codec: string | null;
  sampleRate: number | null;
  bitrate: number | null;
  coverUrl: string | null;
  remoteCoverUrl?: string | null;
  provider: string;
  sourceKind: string;
  sourceUrl: string | null;
  sourceExternalId?: string | null;
  status: 'ok' | 'missing' | 'error';
  error: string | null;
  addedAt: number;
  updatedAt?: number;
  folder?: string;
  writableTags?: boolean;
  playCount: number;
  skipCount: number;
  lastPlayedAt: number | null;
  reaction: number;
  likedAt?: number;
  reactionSync?: ReactionSync;
  analysis: AnalysisSummary;
  mixingAllowed: boolean;
  catalogArtists?: { id: string; name: string }[];
  catalogAlbumId?: string | null;
  /** In the collection; false for a search result that was only played. */
  saved?: boolean;
  pinned?: boolean;
  origin?: { metadataSource: string; uploader: string; explicit: boolean; labels: VersionLabel[]; artistId: string | null; albumId: string | null };
  /** Another recording chosen by the listener plays for this track. */
  binding?: { assetId: string; provider: string; title: string; artist: string; origin?: Track['origin'] };
}

export interface VersionLabel { tag: string; origin: 'source' | 'title' }
export interface ImportCandidate { provider: 'youtube' | 'soundcloud'; externalId: string; title: string; artist: string; duration: number; coverUrl: string | null; labels: VersionLabel[] }
export interface ImportRow { position: number; title: string; artist: string; album?: string; duration?: number; status: 'pending' | 'matched' | 'uncertain' | 'missing'; confidence: number; how?: 'auto' | 'source' | 'user'; candidate?: ImportCandidate; trackId?: string | null }
export interface ImportJob { id: string; name: string; source: string; cover: string | null; total: number | null; complete: boolean; note?: string; spotifyRetryUrl?: string; state: 'matching' | 'ready' | 'creating' | 'done' | 'failed'; error: string | null; rows: ImportRow[]; playlistId: string | null; createdAt: number; counts?: { matched: number; uncertain: number; missing: number; pending: number } }
export interface DownloadJob { id: string; key: string; title: string; state: 'queued' | 'downloading' | 'waiting' | 'paused' | 'done' | 'failed' | 'cancelled'; progress: number; error: string | null; trackId: string | null; bytes?: number; totalBytes?: number; eta?: number }
export interface DownloadUsage { cacheBytes: number; pcmBytes?: number; pinnedBytes: number; limitBytes: number; freeBytes: number | null }
export interface ListeningReadiness { trackId: string; state: 'loading' | 'ready' | 'unavailable'; analysis?: string; message: string; jobId?: string }
export interface ListeningPreparation { total: number; ready: number; unavailable: number; cancelled: boolean; complete: boolean; tracks: ListeningReadiness[]; plansReady: number; plansTotal: number; plansFailed: number }
export interface Lyrics {
  status: 'synced' | 'plain' | 'none';
  lines: { t: number; text: string; words?: { t: number; end: number; text: string }[] }[];
  plain: string;
  source: 'lrclib' | 'file' | 'tag' | 'edit' | 'lyrics.ovh' | 'yandex' | 'netease' | null;
  lrc?: string;
  translation?: string;
  romanized?: string;
  matched?: { title: string; artist: string; duration: number | null };
  /** Present only for an existing local Whisper transcript with genuine word timestamps. */
  wordLines?: { t: number; text: string; words: { t: number; end: number; text: string }[] }[];
  offsetMs: number;
}
export type PublicSource = 'ytmusic' | 'youtube' | 'soundcloud';
/** A search result from a public source (no account needed). */
export interface PublicTrack {
  externalId: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  coverUrl: string | null;
  pageUrl: string | null;
  playable: boolean;
  libraryTrackId: string | null;
  source: PublicSource;
  audioProvider: 'youtube' | 'soundcloud';
  kind: 'song' | 'video' | 'track';
  explicit: boolean;
  uploader: string;
  labels: VersionLabel[];
  artistId: string | null;
  albumId: string | null;
}

export interface PublicCatalogPage {
  id: string; type: 'artist' | 'album'; title: string; description: string; coverUrl: string | null;
  source: 'ytmusic'; tracks: PublicTrack[]; limited: boolean;
  albums: { id: string; title: string; coverUrl: string | null; artist: string }[];
  artists: { id: string; name: string }[];
}

export interface SoundCloudArtistPage {
  id: string; userId: string; permalink: string; type: 'artist'; title: string; description: string; coverUrl: string | null;
  source: 'soundcloud'; tracks: PublicTrack[]; limited: true;
}

export interface PlaylistSummary {
  id: string;
  name: string;
  description: string;
  createdAt: number;
  updatedAt: number;
  count: number;
  coverUrl: string | null;
}

export interface PlaylistDetail {
  id: string;
  name: string;
  description: string;
  yandexLinked?: boolean;
  spotifyCount?: number;
  entries: { entryId: number; trackId: string; addedAt: number }[];
}
export interface YandexPlaylistPreview {
  id: string;
  added: { title: string; artist: string; position: number }[];
  removed: { title: string; artist: string; position: number }[];
  moved: { title: string; artist: string; from: number; to: number }[];
  unavailable: number;
  local: number;
  linking: boolean;
}

export type ListenRoomDjMode = 'host' | 'collaborative' | 'round-robin';

export interface ListenRoomMember {
  id: string;
  name: string;
  joinedAt: number;
  lastSeen?: number;
}

export interface ListenRoomQueueItem {
  id: string;
  trackId: string;
  title: string;
  artist: string;
  coverUrl?: string | null;
  source?: string | null;
  externalId?: string | null;
  addedBy: string;
  addedById?: string | null;
  addedAt: number;
}

export interface ListenRoomNextTrack {
  title: string;
  artist: string;
  album?: string;
  coverUrl?: string | null;
  duration?: number | null;
  source?: string | null;
  externalId?: string | null;
}

export interface ListenRoomReaction {
  id: string;
  emoji: string;
  from: string;
  at: number;
}

export interface ListenRoomChatMessage {
  id: string;
  from: string;
  memberId: string | null;
  text: string;
  at: number;
}

export interface ListenRoomSkipVotes {
  trackKey: string;
  voters: string[];
}

export interface ListenRoomCommand {
  seq: number;
  type: 'next' | 'toggle' | 'play-index';
  index?: number;
  by: string;
  at: number;
}

export interface ListenRoomPlayback {
  trackId: string | null;
  title: string;
  artist: string;
  album?: string;
  coverUrl?: string | null;
  duration?: number | null;
  speed?: number;
  contextLabel?: string | null;
  source?: string | null;
  externalId?: string | null;
  playing: boolean;
  positionSec: number;
  updatedAt: number;
}

export interface ListenRoom {
  code: string;
  hostName: string;
  open?: boolean;
  djMode?: ListenRoomDjMode;
  createdAt: number;
  members: ListenRoomMember[];
  queue: ListenRoomQueueItem[];
  reactions?: ListenRoomReaction[];
  messages?: ListenRoomChatMessage[];
  skipVotes?: ListenRoomSkipVotes;
  pendingCommand?: ListenRoomCommand | null;
  nextTrack?: ListenRoomNextTrack | null;
  upcoming?: ListenRoomNextTrack[];
  sharedWave?: boolean;
  playback: ListenRoomPlayback;
}

export interface Capabilities {
  search: boolean;
  library: boolean;
  playlists: boolean;
  recommendations: boolean;
  playback: boolean;
  seek: boolean;
  pcm: boolean;
  analysis: boolean;
  mixing: boolean;
  caching: 'persistent' | 'session' | 'none';
}

export interface ProviderInfo {
  id: string;
  name: string;
  kind: 'local' | 'self-hosted' | 'catalog' | 'unofficial' | 'restricted';
  official: boolean;
  capabilities: Capabilities;
  status: 'connected' | 'needs_credentials' | 'unavailable' | 'not_supported' | 'error' | 'disabled';
  statusText: string;
  notes: string[];
  docs: string[];
  configFields: { key: string; label: string; type: 'text' | 'password' | 'url'; secret: boolean; placeholder?: string; help?: string }[];
  config: Record<string, string>;
  hasSecret: boolean;
  requiresNativeConnection?: boolean;
  account?: string | null;
}

declare global {
  interface Window { moraOpenYandexSources?: () => Promise<void> }
}

export interface ExternalTrack {
  externalId: string;
  title: string;
  artist: string;
  artists?: { id: string; name: string }[];
  album: string;
  duration: number;
  coverUrl: string | null;
  pageUrl: string | null;
  license: string | null;
  playable: boolean;
  libraryTrackId?: string | null;
}

export type UiTheme = 'dark' | 'amoled' | 'dynamic' | 'light';

export interface AppSettings {
  automix: AutoMixSettings;
  wave: { mood: 'calm' | 'normal' | 'energetic'; diversity: 'familiar' | 'balanced' | 'discover'; mode?: 'normal' | 'mix'; yandexSeeds?: string[]; continueRadio?: boolean };
  ui: {
    showDiagnostics: boolean;
    motion?: 'system' | 'full' | 'reduced';
    graphics?: 'auto' | 'canvas';
    theme?: UiTheme;
    compactTrackRows?: boolean;
    showTrackArtwork?: boolean;
    showTrackDuration?: boolean;
  };
  sound: SoundSettings;
  yandex: { syncLikes: boolean; syncDislikes: boolean; importLikes: boolean; autoImportLikes: boolean; waveFeedback: boolean; uncensored: boolean };
  downloads?: { autoLiked: boolean; wifiOnly?: boolean; keepWave?: number; keepLikes?: number; maxCacheGb?: number };
  desktop?: {
    discordRpc?: boolean;
    discordClientId?: string;
    discordShowStyle?: boolean;
    discordShowPaused?: boolean;
    discordShowTimestamps?: boolean;
    discordShowGithub?: boolean;
    globalHotkeys?: boolean;
    autoUpdateOnLaunch?: boolean;
  };
}

export interface DjStyleInfo {
  id: string;
  category: string;
  name: string;
  description: string;
}

export interface DjProfileInfo {
  id: 'chill' | 'balanced' | 'club' | 'chaos';
  name: string;
  description: string;
}

export interface MixExportStatus {
  jobId: string;
  playlistId: string;
  title: string;
  format: 'wav' | 'm4a' | 'mp3';
  status: 'running' | 'done' | 'error';
  progress: number;
  trackIndex: number;
  totalTracks: number;
  chapters?: { title: string; artist: string; startSec: number }[];
  error?: string;
}

export interface SmartRules {
  liked?: boolean;
  minPlays?: number;
  maxPlays?: number;
  minBpm?: number;
  maxBpm?: number;
  bpmMin?: number;
  bpmMax?: number;
  energyMin?: number;
  energyMax?: number;
  camelot?: string[];
  minRhythm?: number;
  lufsMin?: number;
  lufsMax?: number;
  genre?: string;
  recentDays?: number;
  limit?: number;
  sort?: string;
  [key: string]: unknown;
}

export interface SmartPlaylistPreset {
  id: string;
  name: string;
  description: string;
  rules: SmartRules;
}

export interface LibraryStatistics {
  plays: number;
  playedMs: number;
  longestStreak: number;
  topTracks: { id: string; title: string; artist: string; plays: number; coverUrl?: string | null }[];
  topArtists: { artist: string; plays: number }[];
  bpmHistogram: { label: string; min: number; max: number; count: number }[];
  keyDistribution: { camelot: string; count: number }[];
  transitionStats: {
    total: number;
    ratedGood: number;
    ratedBad: number;
    topStyles: { style: string; count: number; good: number; bad: number }[];
  };
  dailyPlays: { date: string; plays: number; playedMs: number }[];
}

export interface FuzzyDuplicateGroup {
  key: string;
  recommendedKeepId: string;
  tracks: Track[];
}

export interface AnalysisBatchStatus {
  total: number;
  done: number;
  pending: number;
  running: number;
  error: number;
  queued: number;
  workers: number;
}

export interface WatchFolder {
  id: string;
  path: string;
  addedAt?: number;
  lastScanAt?: number | null;
  trackCount?: number;
  status?: string;
}

export interface LanInfo {
  hosts: string[];
  port: number;
  token: string;
  qrPayload: string;
  deviceName: string;
}

export interface HandoffPayload {
  queueTrackIds?: string[];
  queueIndex?: number;
  positionSec: number;
  playing: boolean;
  trackId: string;
  title?: string;
  artist?: string;
  deviceName?: string;
  updatedAt?: number;
}

export interface RemoteStatePayload {
  playing?: boolean;
  position?: number;
  positionSec?: number;
  duration?: number;
  durationSec?: number;
  trackId?: string | null;
  title?: string;
  artist?: string;
  coverUrl?: string | null;
  volume?: number;
  muted?: boolean;
  shuffle?: boolean;
  repeat?: 'off' | 'all' | 'one';
  contextType?: string;
  contextLabel?: string;
  waveSource?: string;
  queue?: { trackId: string; title: string; artist: string; duration: number }[];
  queueIndex?: number;
  bpm?: number | null;
  nextTitle?: string;
  nextArtist?: string;
  transitionActive?: boolean;
  transitionMethod?: string;
  clients?: number;
  updatedAt?: number;
}

export interface DiscordBotConfigView {
  enabled: boolean;
  clientId: string;
  guildId: string;
  syncWithMora: boolean;
  muteLocalInDiscord: boolean;
  stay247: boolean;
  volume: number;
  idleDisconnectMin: number;
  hasToken: boolean;
  tokenSource: 'saved' | 'env' | 'none';
}

export interface DiscordBotStatus {
  enabled: boolean;
  state: 'off' | 'starting' | 'ready' | 'error';
  error: string | null;
  botTag: string | null;
  botId: string | null;
  botAvatar: string | null;
  inviteUrl: string | null;
  connected: boolean;
  guildId: string | null;
  guildName: string | null;
  channelId: string | null;
  channelName: string | null;
  listeners: number;
  syncWithMora: boolean;
  muteLocalInDiscord: boolean;
  stay247: boolean;
  volume: number;
  mode: 'sync' | 'standalone';
  nowPlaying: {
    trackId: string;
    title: string;
    artist: string;
    positionSec: number;
    durationSec: number;
    playing: boolean;
    sourceLabel?: string;
  } | null;
  diagnostics?: {
    voiceState: string;
    playerState: string;
    pcmChunks: number;
    peakLevel: number;
    daveVersion?: number;
    daveReady?: boolean;
    udpPing?: number | null;
    lastEvent: string | null;
  };
}

export interface DiscordGuildInfo {
  id: string;
  name: string;
  iconUrl: string | null;
  channels: { id: string; name: string; userCount: number; isStage: boolean }[];
}

export interface WavePick {
  id: string;
  score: number;
  reasons: string[];
}

export interface HistoryItem {
  id: number;
  trackId: string;
  context: string;
  startedAt: number;
  playedMs: number;
  endReason: string | null;
}

export interface TransitionLogItem {
  id: number;
  planId: string;
  fromTrackId: string;
  toTrackId: string;
  method: string;
  executedAt: number;
  outcome: Record<string, unknown>;
  plan: TransitionPlan;
  rating: TransitionRating | null;
  ratingReason: TransitionRatingReason | null;
}

export interface StemHealth {
  runtime?: 'bundled-cpu' | 'external' | null;
  available: boolean;
  model: string;
  running: { hash: string; status: string; progress?: number }[];
  queued: number;
  ready: number;
  errors: number;
  /** Optional NVIDIA runtime of the Windows app; undefined gpu = still detecting. */
  gpu?: StemGpu;
}

export interface StemGpu {
  gpu: { name: string; vramMiB: number; driver: string } | null | undefined;
  status: 'absent' | 'downloading' | 'installing' | 'ready' | 'error';
  progress?: number;
  error?: string;
  fallback?: string;
  downloadBytes: number;
  diskBytes: number;
}

export interface HealthStatus {
  ok: boolean;
  ffmpeg: string | null;
  /** Primary native decoder; ffmpeg then only covers formats it lacks (AAC, M4A). */
  decoder?: string | null;
  analyzer: string;
  planner: string;
  analysis: { queued: number; running: number; workers: number };
  pcmCacheBytes: number;
  pcmCacheLimit: number;
  pcmCacheProtectedBytes?:number;
  tracks: number;
  lan: boolean;
  stems?: StemHealth;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function req<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const timeout = method === 'GET' ? AbortSignal.timeout(30000) : undefined;
  let res: Response, text: string;
  try {
    res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout,
    });
    text = await res.text();
  } catch (error) {
    if (signal?.aborted && (signal.reason as Error)?.name !== 'TimeoutError') throw error;
    if (timeout?.aborted || (error as Error)?.name === 'TimeoutError') throw new ApiError('Сервер не ответил вовремя. Повторите попытку.', 0);
    if (error instanceof TypeError) throw new ApiError('Нет связи с сервером', 0);
    throw error;
  }
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw new ApiError((data as { error?: string })?.error ?? `Ошибка сервера (${res.status})`, res.status);
  return data as T;
}

export const api = {
  spotifyStatus: () => req<SpotifyStatus>('GET', '/api/desktop/spotify/status'),
  spotifyLogin: (clientId: string) => req<{ url: string }>('POST', '/api/desktop/spotify/login', { clientId }),
  spotifyDisconnect: () => req<{ ok: boolean }>('DELETE', '/api/desktop/spotify/session'),
  spotifyToken: () => req<{ token: string }>('POST', '/api/desktop/spotify/token'),
  spotifySearch: (q: string, offset: number, signal?: AbortSignal) =>
    req<SpotifyPage<SpotifyTrack>>('GET', `/api/desktop/spotify/search?${new URLSearchParams({ q, offset: String(offset) })}`, undefined, signal),
  spotifyPlaylists: (offset: number, signal?: AbortSignal) =>
    req<SpotifyPage<SpotifyPlaylist>>('GET', `/api/desktop/spotify/playlists?offset=${offset}`, undefined, signal),
  spotifyPlaylist: (id: string, offset: number, signal?: AbortSignal) =>
    req<SpotifyPage<SpotifyTrack>>('GET', `/api/desktop/spotify/playlists/${encodeURIComponent(id)}?offset=${offset}`, undefined, signal),
  spotifyReleases: (signal?: AbortSignal) => req<{ items: (SpotifyPlaylist & { artist: string })[] }>('GET', '/api/desktop/spotify/releases', undefined, signal),
  spotifyTop: (signal?: AbortSignal) => req<{ items: SpotifyTrack[] }>('GET', '/api/desktop/spotify/top', undefined, signal),
  spotifyLikes: (offset: number, signal?: AbortSignal) =>
    req<SpotifyPage<SpotifyTrack>>('GET', `/api/desktop/spotify/likes?offset=${offset}`, undefined, signal),
  spotifyImportPreview: (url: string) => req<{ title: string; cover: string | null } | null>('POST', '/api/desktop/spotify/import/preview', { url }),
  spotifyImport: (body: { url?: string; likes?: boolean; playlistId?: string; name?: string }) =>
    req<{ playlistId: string; added: number; skipped: number; alreadyAdded: number }>('POST', '/api/desktop/spotify/import', body),
  spotifyMoraPlaylist: (id: string, offset: number, signal?: AbortSignal) =>
    req<SpotifyPage<SpotifyTrack>>('GET', `/api/desktop/spotify/mora-playlists/${encodeURIComponent(id)}?offset=${offset}`, undefined, signal),
  removeSpotifyFromPlaylist: (id: string, entryId: number) =>
    req<{ ok: boolean }>('DELETE', `/api/desktop/spotify/mora-playlists/${encodeURIComponent(id)}/${entryId}`),
  spotifyPlay: (deviceId: string, selection: { uris: string[] } | { contextUri: string; position: number }) =>
    req<void>('POST', '/api/desktop/spotify/play', { deviceId, ...selection }),
  publicSearch: (source: PublicSource, q: string, signal?: AbortSignal) => req<{ items: PublicTrack[] }>('GET', `/api/search/${source}?q=${encodeURIComponent(q)}`, undefined, signal),
  publicCatalog: (type: 'artist' | 'album', id: string, signal?: AbortSignal) => req<PublicCatalogPage>('GET', `/api/catalog/public/${type}s/${encodeURIComponent(id)}`, undefined, signal),
  soundCloudArtist: (id: string, signal?: AbortSignal) => req<SoundCloudArtistPage>('GET', `/api/catalog/soundcloud/artists/${encodeURIComponent(id)}`, undefined, signal),
  publicPrepare: (provider: 'youtube' | 'soundcloud', externalId: string, priority = 0) => req<{ trackId: string }>('POST', '/api/public/prepare', { provider, externalId, priority, progressive: true }),
  publicResolveLink: (url: string) => req<PublicTrack>('POST', '/api/public/resolve-link', { url }),
  publicRadio: (videoId: string, signal?: AbortSignal) => req<{ items: PublicTrack[] }>('GET', `/api/public/radio/${encodeURIComponent(videoId)}`, undefined, signal),
  saveTrack: (id: string, saved = true) => req<{ ok: true }>('POST', `/api/tracks/${id}/save`, { saved }),
  lyrics: (id: string, refresh = false, signal?: AbortSignal) => req<Lyrics>('GET', `/api/tracks/${id}/lyrics${refresh ? '?refresh=1' : ''}`, undefined, signal),
  searchLyrics: (query: string, signal?: AbortSignal) => req<{
    indexedTracks: number;
    items: { trackId: string; recordingId: string; text: string; position: number | null; start: number; end: number }[];
  }>('GET', `/api/lyrics/search?${new URLSearchParams({ q: query })}`, undefined, signal),
  setLyricsOffset: (id: string, offsetMs: number) => req<{ ok: true }>('PUT', `/api/tracks/${id}/lyrics/offset`, { offsetMs }),
  saveLyrics: (id: string, body: { text: string; translation: string; romanized: string; target: 'library' | 'sidecar' | 'tags' }) =>
    req<Lyrics>('PUT', `/api/tracks/${id}/lyrics/edit`, body),
  translateLyrics: (text: string, target: string, source = 'auto', signal?: AbortSignal) =>
    req<{ translated: string; detectedSource?: string }>('POST', '/api/lyrics/translate', { text, target, source }, signal),
  imports: () => req<{ jobs: ImportJob[] }>('GET', '/api/imports'),
  importJob: (id: string) => req<ImportJob>('GET', `/api/imports/${encodeURIComponent(id)}`),
  startImport: (body: { url?: string; file?: { name: string; text: string } }) => req<ImportJob>('POST', '/api/imports', body),
  resolveImport: (id: string, position: number, choice: { trackId: string } | ImportCandidate | null) => req<ImportJob>('POST', `/api/imports/${id}/resolve`, { position, choice }),
  importPlaylist: (id: string, includeUncertain: boolean, allowPartial = false) => req<ImportJob>('POST', `/api/imports/${id}/playlist`, { includeUncertain, allowPartial }),
  importStatus: (id: string) => req<{ state: ImportJob['state']; counts: NonNullable<ImportJob['counts']> }>('GET', `/api/imports/${id}/status`),
  deleteImport: (id: string) => req<{ ok: true }>('DELETE', `/api/imports/${id}`),
  downloads: async () => {
    const result = await req<{ jobs: DownloadJob[]; usage: DownloadUsage }>('GET', '/api/downloads');
    const native = await nativePlaybackControls()?.downloads?.list();
    if (native) { result.jobs.push(...native.jobs); result.usage.pinnedBytes += native.cacheBytes; }
    return result;
  },
  download: async (body: { trackId?: string; provider?: string; externalId?: string; title?: string }) => {
    const native = nativePlaybackControls()?.downloads;
    if (native && body.trackId) {
      const { usage } = await req<{ usage: DownloadUsage }>('GET', '/api/downloads');
      return native.add(body.trackId, Math.max(0, usage.limitBytes - usage.cacheBytes - usage.pinnedBytes));
    }
    return req<{ job: DownloadJob }>('POST', '/api/downloads', body);
  },
  downloadAction: async (id: string, action: 'pause' | 'resume' | 'cancel' | 'retry') => {
    const native = nativePlaybackControls()?.downloads;
    if (native && (await native.list()).jobs.some(job => job.id === id)) { await native.action(id, action); return { ok: true }; }
    return req<{ ok: true }>('POST', `/api/downloads/${id}/${action}`, {});
  },
  removeDownload: async (trackId: string) => {
    await nativePlaybackControls()?.downloads?.remove(trackId);
    return req<{ ok: true }>('DELETE', `/api/tracks/${trackId}/download`);
  },
  downloadPlaylist: (id: string) => req<{ jobs: number }>('POST', `/api/playlists/${id}/download`, {}),
  listeningReadiness: (trackIds: string[]) => req<{ tracks: ListeningReadiness[] }>('POST', '/api/listening/readiness', { trackIds }),
  listeningPreparation: (id: string) => req<ListeningPreparation | null>('GET', `/api/playlists/${encodeURIComponent(id)}/prepare-listening`),
  prepareListening: (id: string) => req<ListeningPreparation>('POST', `/api/playlists/${encodeURIComponent(id)}/prepare-listening`, {}),
  cancelListeningPreparation: (id: string) => req<ListeningPreparation | null>('DELETE', `/api/playlists/${encodeURIComponent(id)}/prepare-listening`),
  setCacheLimit: (mb: number) => req<{ usage: DownloadUsage }>('PUT', '/api/downloads/settings', { cacheLimitMb: mb }),
  clearAudioCache: () => req<{ removed: number; usage: DownloadUsage }>('POST', '/api/downloads/clear-cache', {}),
  bindRecording: (id: string, assetId: string | null) => req<{ ok: true; mediaId: string }>('POST', `/api/tracks/${id}/binding`, { assetId }),
  yandexDiscovery: (signal: AbortSignal) => req<Pick<CatalogSearchResult, 'tracks' | 'albums'>>('GET', '/api/catalog/yandex/discovery', undefined, signal),
  publicDiscovery: (signal: AbortSignal) => req<Pick<PublicCatalogPage, 'tracks' | 'albums'>>('GET', '/api/catalog/public/discovery', undefined, signal),
  catalogHome: (signal?: AbortSignal) => req<CatalogSearchResult>('GET', '/api/catalog/yandex/home', undefined, signal),
  catalogSearch: (q: string, type: CatalogSearchType = 'all', page = 0, signal?: AbortSignal) =>
    req<CatalogSearchResult>('GET', `/api/catalog/yandex/search?${new URLSearchParams({ q, type, page: String(page) })}`, undefined, signal),
  catalogArtist: (id: string, page = 0, signal?: AbortSignal) => req<CatalogArtistPage>('GET', `/api/catalog/yandex/artists/${encodeURIComponent(id)}?page=${page}`, undefined, signal),
  catalogArtistTracks: (id: string, page = 0, pageSize = 50, signal?: AbortSignal) =>
    req<{ tracks: CatalogTrack[]; page: number; total: number; hasMore: boolean }>(
      'GET',
      `/api/catalog/yandex/artists/${encodeURIComponent(id)}/tracks?page=${page}&pageSize=${pageSize}`,
      undefined,
      signal,
    ),
  catalogAlbum: (id: string, signal?: AbortSignal) => req<CatalogAlbumPage>('GET', `/api/catalog/yandex/albums/${encodeURIComponent(id)}`, undefined, signal),
  library: () => req<{ tracks: Track[]; hiddenTrackIds?: string[] }>('GET', '/api/library'),
  setTracksHidden: (ids: string[], hidden: boolean) => req<{ hiddenTrackIds: string[] }>('PATCH', '/api/library/hidden', { ids, hidden }),
  libraryChanges: (ids: string[]) => req<{ tracks: Track[]; removed: string[] }>('POST', '/api/library/changes', { ids }),
  track: (id: string) => req<Track>('GET', `/api/tracks/${id}`),
  updateTrack: (id: string, patch: Partial<Pick<Track, 'title' | 'artist' | 'album' | 'genre' | 'albumArtist' | 'year'>>) => req('PATCH', `/api/tracks/${id}`, patch),
  writeTrackTags: (id: string, patch: Partial<Pick<Track, 'title' | 'artist' | 'album' | 'genre' | 'albumArtist' | 'year' | 'trackNo' | 'discNo'>> & { artwork?: string | null }) =>
    req<Track>('PUT', `/api/tracks/${id}/file-tags`, patch),
  updateArtwork: (id: string, base64: string) => req('POST', `/api/tracks/${id}/artwork`, { base64 }),
  smartPlaylists: () => req<{ playlists: { id: string; name: string; rules: SmartRules }[] }>('GET', '/api/smart-playlists'),
  smartPlaylistPresets: () => req<{ presets: SmartPlaylistPreset[] }>('GET', '/api/smart-playlists/presets'),
  smartPlaylist: (id: string) => req<{ id: string; name: string; rules: SmartRules; tracks: string[] }>('GET', `/api/smart-playlists/${id}`),
  saveSmartPlaylist: (body: { id?: string; name: string; rules: SmartRules }) => req<{ id: string }>('POST', '/api/smart-playlists', body),
  deleteSmartPlaylist: (id: string) => req('DELETE', `/api/smart-playlists/${id}`),
  duplicates: () => req<{ groups: { hash: string; count: number; tracks: Track[] }[]; fuzzyGroups?: FuzzyDuplicateGroup[] }>('GET', '/api/library/duplicates'),
  mergeDuplicates: (target: string | { hash: string } | { keepId: string; removeIds: string[] }) =>
    req<{ keep: string; mapping: Record<string, string>; filesRemoved: number; cleanupWarnings: string[] }>(
      'POST',
      '/api/library/duplicates/merge',
      typeof target === 'string' ? { hash: target } : target,
    ),
  statistics: () => req<LibraryStatistics>('GET', '/api/library/statistics'),
  musicPassport: () => req<import('./music-passport.ts').MusicPassport>('GET', '/api/library/music-passport'),
  yearInReview: (year: number) => req<YearInReview>('GET', `/api/library/year-in-review?year=${year}`),
  yandexPlaylists: () => req<{ playlists: { kind: string; name: string; count: number }[] }>('GET', '/api/providers/yandex/playlists'),
  importYandexPlaylist: (kind: string) => req<{ id: string; count: number; unavailable: number }>('POST', `/api/providers/yandex/playlists/${kind}/import`),
  deleteTrack: (id: string) => req('DELETE', `/api/tracks/${id}`),
  react: (id: string, value: number, localOnly = false) => req<ReactionResult>('POST', `/api/tracks/${encodeURIComponent(id)}/reaction`, { value, ...(localOnly ? { localOnly } : {}) }),
  orderFavorites: (trackIds: string[]) => req<{ ok: boolean }>('POST', '/api/library/favorites/order', { trackIds }),
  checkYandexLikes: () => req<{ added: string[] }>('POST', '/api/providers/yandex/likes/check', {}),
  yandexLikesJob: () => req<YandexLikesJob | null>('GET', '/api/providers/yandex/likes/import'),
  startYandexLikes: (destination?: YandexLikesDestination) => req<YandexLikesJob>('POST', '/api/providers/yandex/likes/import', destination),
  pauseYandexLikes: () => req<YandexLikesJob>('POST', '/api/providers/yandex/likes/import/pause'),
  cancelYandexLikes: () => req<YandexLikesJob>('POST', '/api/providers/yandex/likes/import/cancel'),
  resumeYandexLikes: (retryFailed = false) => req<YandexLikesJob>('POST', '/api/providers/yandex/likes/import/resume', { retryFailed }),
  reactionSync: () => req<{ items: { externalId: string; value: number; sync: ReactionSync }[] }>('GET', '/api/providers/yandex/reactions/sync'),
  catalogReact: (externalId: string, value: number) => req<ReactionResult>('POST', `/api/catalog/yandex/tracks/${encodeURIComponent(externalId)}/reaction`, { value }),
  analysis: (id: string) => req<{ status: string; analysis: TrackAnalysis | null; error: string | null }>('GET', `/api/tracks/${id}/analysis`),
  analysisStatus: () => req<AnalysisBatchStatus>('GET', '/api/analysis/status'),
  startBatchAnalysis: (mode: 'missing' | 'all' | 'errors' = 'missing') => req<{ ok: boolean; mode: string; scheduled: number; queued: number; running: number; workers: number }>('POST', '/api/analysis/batch', { mode }),
  reanalyze: (id: string) => req('POST', `/api/tracks/${id}/analyze`),
  focus: (b: { current?: string | null; next?: string[]; candidates?: string[] }) => req('POST', '/api/analysis/focus', b),
  rebuildVocals: (id: string) => req<{ status: string; quality?: { status: string; progress?: number; error?: string } }>('POST', `/api/tracks/${encodeURIComponent(id)}/stems/rebuild`),
  prepare: (id: string, sampleRate: number, role: 'current' | 'next' | 'candidate', signal?: AbortSignal) =>
    req<{ totalFrames: number; complete: boolean; analysis: string }>('POST', `/api/tracks/${id}/prepare`, { sampleRate, role }, signal),
  djStyles: () => req<{ styles: DjStyleInfo[]; profiles: DjProfileInfo[] }>('GET', '/api/automix/dj-styles'),
  plan: (from: string, to: string, edgeOrStyle?: { playlistId: string; fromItemId: number; toItemId: number } | string, style?: string, albumPair = false, signal?: AbortSignal, urgent = false) => {
    const query = new URLSearchParams({ from, to });
    if (urgent) query.set('urgent', '1');
    if (albumPair) query.set('albumPair', '1');
    if (typeof edgeOrStyle === 'string') {
      if (edgeOrStyle) query.set('style', edgeOrStyle);
    } else if (edgeOrStyle) {
      query.set('playlistId', edgeOrStyle.playlistId);
      query.set('fromItemId', String(edgeOrStyle.fromItemId));
      query.set('toItemId', String(edgeOrStyle.toItemId));
    }
    if (style) query.set('style', style);
    return req<{ plan: TransitionPlan; cached: boolean; pending: string[] }>('GET', `/api/automix/plan?${query}`, undefined, signal);
  },
  phrasePlan: (from: string, to: string, recipe?: PhraseMixRecipe) => req<{ plan: TransitionPlan; cached: boolean; pending: string[] }>('POST', '/api/automix/phrase-plan', { from, to, recipe }),
  phraseRecipe: (edge: TransitionRecipeContext) => req<{ recipe: PhraseMixRecipe | null; stale?: boolean; audioHashes: { a: string; b: string } }>('GET', `/api/automix/recipe?${new URLSearchParams({ playlistId: edge.playlistId, fromItemId: String(edge.fromItemId), toItemId: String(edge.toItemId) })}`),
  savePhraseRecipe: (edge: TransitionRecipeContext, recipe: PhraseMixRecipe) => req<{ recipe: PhraseMixRecipe; plan: TransitionPlan }>('PUT', '/api/automix/recipe', { ...edge, recipe }),
  resetPhraseRecipe: (edge: TransitionRecipeContext) => req<{ ok: boolean }>('DELETE', `/api/automix/recipe?${new URLSearchParams({ playlistId: edge.playlistId, fromItemId: String(edge.fromItemId), toItemId: String(edge.toItemId) })}`),
  logTransition: (plan: TransitionPlan, outcome: Record<string, unknown>) => req<{ id: number }>('POST', '/api/automix/log', { plan, outcome }),
  rateTransition: (id: number, rating: TransitionRating | null, reason: TransitionRatingReason | null = null) => req('POST', `/api/automix/log/${id}/rating`, { rating, reason }),
  mixNow: (from: string, to: string, position: number, style?: string, catchUp?: boolean) =>
    req<{ plan: TransitionPlan }>('POST', '/api/automix/mix-now', {
      from,
      to,
      position,
      ...(style ? { style } : {}),
      ...(catchUp !== undefined ? { catchUp } : {}),
    }),
  transitions: (limit = 30) => req<{ items: TransitionLogItem[] }>('GET', `/api/automix/log?limit=${limit}`),
  waveNext: (b: { currentId: string | null; session: string[]; count: number; mood?: string; diversity?: string; exclude?: string[]; offline?: boolean; preview?: boolean }, signal?: AbortSignal) =>
    req<{ picks: WavePick[] }>('POST', '/api/wave/next', b, signal),
  startPlay: (trackId: string, context: string) => req<{ id: number }>('POST', '/api/plays', { trackId, context }),
  endPlay: (id: number, playedMs: number, endReason: string, transitionId?: string) => req('PATCH', `/api/plays/${id}`, { playedMs, endReason, transitionId }),
  history: (limit = 200) => req<{ items: HistoryItem[] }>('GET', `/api/history?limit=${limit}`),
  clearHistory: () => req('DELETE', '/api/history'),
  queue: () => req<unknown>('GET', '/api/queue'),
  saveQueue: (q: unknown) => req('PUT', '/api/queue', q),
  playlists: () => req<{ playlists: PlaylistSummary[] }>('GET', '/api/playlists'),
  restorePlaylists: (data: unknown) => req<{ playlists: number; tracks: number; missingFiles: number }>('POST', '/api/backup/playlists/restore', data),
  playlist: (id: string) => req<PlaylistDetail>('GET', `/api/playlists/${id}`),
  previewYandexPlaylist: (id: string, url?: string) => req<YandexPlaylistPreview>('POST', `/api/playlists/${encodeURIComponent(id)}/yandex-refresh/preview`, { url }),
  applyYandexPlaylist: (id: string, previewId: string) => req<{ ok: boolean }>('POST', `/api/playlists/${encodeURIComponent(id)}/yandex-refresh/apply`, { previewId }),
  createPlaylist: (name: string, trackIds: string[] = []) => req<{ id: string }>('POST', '/api/playlists', { name, trackIds }),
  renamePlaylist: (id: string, name: string, description?: string) => req('PATCH', `/api/playlists/${id}`, { name, description }),
  deletePlaylist: (id: string) => req('DELETE', `/api/playlists/${id}`),
  addToPlaylist: (id: string, trackIds: string[]) => req<{ added: number }>('POST', `/api/playlists/${id}/tracks`, { trackIds }),
  removeFromPlaylist: (id: string, entryId: number) => req('DELETE', `/api/playlists/${id}/tracks/${entryId}`),
  reorderPlaylist: (id: string, entryIds: number[]) => req('PUT', `/api/playlists/${id}/order`, { entryIds }),
  sortHarmonic: (id: string, mode: 'smooth' | 'build' | 'arc' = 'smooth') => req<{ orderedIds: number[]; count: number }>('POST', `/api/playlists/${encodeURIComponent(id)}/sort-harmonic`, { mode }),
  exportMix: (id: string, format: 'wav' | 'm4a' | 'mp3' = 'm4a') => req<{ jobId: string }>('POST', `/api/playlists/${encodeURIComponent(id)}/export-mix`, { format }),
  mixExportStatus: (jobId: string) => req<MixExportStatus>('GET', `/api/mix-exports/${encodeURIComponent(jobId)}`),
  mixExportDownloadUrl: (jobId: string) => `/api/mix-exports/${encodeURIComponent(jobId)}/download`,
  mixExportTracklistUrl: (jobId: string, format: 'txt' | 'cue' = 'cue') => `/api/mix-exports/${encodeURIComponent(jobId)}/tracklist?format=${format}`,
  deleteMixExport: (jobId: string) => req<{ ok: boolean }>('DELETE', `/api/mix-exports/${encodeURIComponent(jobId)}`),
  watchFolders: () => req<{ folders: WatchFolder[] }>('GET', '/api/watch-folders'),
  addWatchFolder: (path: string) => req<{ folder: WatchFolder }>('POST', '/api/watch-folders', { path }),
  removeWatchFolder: (id: string) => req<{ ok: boolean }>('DELETE', `/api/watch-folders/${encodeURIComponent(id)}`),
  scanWatchFolder: (id: string) => req<{ ok: boolean; jobId?: string; total?: number }>('POST', `/api/watch-folders/${encodeURIComponent(id)}/scan`, {}),
  lanInfo: () => req<LanInfo>('GET', '/api/lan/info'),
  desktopLanInfo: () => req<{ info: LanInfo | null }>('GET', '/api/desktop/lan'),
  discordStatus: () => req<{ state: 'off' | 'connecting' | 'connected' | 'error'; error: string | null }>('GET', '/api/desktop/discord-rpc'),
  discordBotStatus: () => req<{ status: DiscordBotStatus; config: DiscordBotConfigView }>('GET', '/api/discord-bot/status'),
  discordBotSaveConfig: (patch: Partial<DiscordBotConfigView> & { token?: string; clearToken?: boolean }) =>
    req<{ ok: boolean; config: DiscordBotConfigView; status: DiscordBotStatus }>('POST', '/api/discord-bot/config', patch),
  discordBotStart: () => req<{ ok: boolean; status: DiscordBotStatus }>('POST', '/api/discord-bot/start', {}),
  discordBotStop: () => req<{ ok: boolean; status: DiscordBotStatus }>('POST', '/api/discord-bot/stop', {}),
  discordBotGuilds: () => req<{ guilds: DiscordGuildInfo[] }>('GET', '/api/discord-bot/guilds'),
  discordBotJoin: (guildId: string, channelId: string) =>
    req<{ ok: boolean; status: DiscordBotStatus }>('POST', '/api/discord-bot/join', { guildId, channelId }),
  discordBotLeave: () => req<{ ok: boolean; status: DiscordBotStatus }>('POST', '/api/discord-bot/leave', {}),
  discordBotVolume: (volume: number) =>
    req<{ ok: boolean; volume: number; status: DiscordBotStatus }>('POST', '/api/discord-bot/volume', { volume }),
  discordBotOpenInvite: () =>
    req<{ ok: boolean; url: string }>('POST', '/api/discord-bot/open-invite', {}),
  discordBotTestTone: () =>
    req<{ ok: boolean; status: DiscordBotStatus }>('POST', '/api/discord-bot/test-tone', {}),
  setDesktopLan: (enabled: boolean) => req<{ info: LanInfo | null }>('POST', '/api/desktop/lan', { enabled }),
  lanSyncBundle: () => req<Record<string, unknown>>('GET', '/api/lan/sync-bundle'),
  pushLanSyncBundle: (bundle: Record<string, unknown>) => req<{ ok: boolean; merged?: number }>('POST', '/api/lan/sync-bundle', bundle),
  handoffGet: () => req<{ snapshot: HandoffPayload | null }>('GET', '/api/handoff'),
  handoffPush: (payload: HandoffPayload) => req<{ ok: boolean; snapshot: HandoffPayload }>('POST', '/api/handoff', payload),
  remoteState: () => req<{ state: RemoteStatePayload | null; clients?: number }>('GET', '/api/remote/state'),
  pushRemoteState: (state: RemoteStatePayload) => req<{ ok: boolean; clients?: number }>('POST', '/api/remote/state', state),
  remoteCommand: (command: string, payload?: Record<string, unknown>) => req<{ ok: boolean }>('POST', '/api/remote/command', { command, ...(payload ?? {}) }),
  roomStatus: (signal?: AbortSignal, memberId?: string) =>
    req<{ room: ListenRoom | null; serverNow?: number; claimedHostToken?: string }>('GET', `/api/room${memberId ? `?memberId=${encodeURIComponent(memberId)}` : ''}`, undefined, signal),
  roomCreate: (hostName?: string) =>
    req<{ room: ListenRoom; memberId: string; hostToken: string; serverNow?: number }>('POST', '/api/room/create', { hostName }),
  roomJoin: (code: string, name?: string) =>
    req<{ room: ListenRoom; memberId: string; serverNow?: number }>('POST', '/api/room/join', { code, name }),
  roomSetOpen: (code: string, hostToken: string, open: boolean) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/status', { code, hostToken, open }),
  roomSetDjMode: (code: string, hostToken: string, djMode: ListenRoomDjMode) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/dj-mode', { code, hostToken, djMode }),
  roomCommand: (code: string, payload: { memberId?: string; hostToken?: string; type: 'next' | 'toggle' | 'play-index'; index?: number }) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/command', { code, ...payload }),
  roomVoteSkip: (code: string, memberId: string) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/vote-skip', { code, memberId }),
  roomChat: (code: string, text: string, opts: { memberId?: string; from?: string }) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/chat', { code, text, ...opts }),
  roomTransferHost: (code: string, hostToken: string, targetMemberId: string) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/transfer-host', { code, hostToken, targetMemberId }),
  roomAddQueue: (payload: {
    code: string;
    memberId?: string;
    trackId: string;
    title?: string;
    artist?: string;
    coverUrl?: string | null;
    source?: string | null;
    externalId?: string | null;
    addedBy?: string;
    playNext?: boolean;
  }) => req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/queue', payload),
  roomRemoveQueueItem: (code: string, itemId: string, opts: { memberId?: string; hostToken?: string }) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/queue/remove', { code, itemId, ...opts }),
  roomPromoteQueueItem: (code: string, itemId: string, opts: { memberId?: string; hostToken?: string }) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/queue/promote', { code, itemId, ...opts }),
  roomShuffleQueue: (code: string, opts: { memberId?: string; hostToken?: string }) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/queue/shuffle', { code, ...opts }),
  roomClearQueue: (code: string, hostToken: string) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/queue/clear', { code, hostToken }),
  roomReact: (code: string, emoji: string, opts: { memberId?: string; from?: string }) =>
    req<{ room: ListenRoom; serverNow?: number }>('POST', '/api/room/react', { code, emoji, ...opts }),
  roomSync: (payload: {
    code: string;
    hostToken: string;
    trackId: string | null;
    title?: string;
    artist?: string;
    album?: string;
    coverUrl?: string | null;
    duration?: number | null;
    speed?: number;
    contextLabel?: string | null;
    source?: string | null;
    externalId?: string | null;
    playing: boolean;
    positionSec: number;
    nextTrack?: ListenRoomNextTrack | null;
    upcoming?: ListenRoomNextTrack[];
    sharedWave?: boolean;
  }) => req<{ ok: boolean; room: ListenRoom; serverNow?: number }>('POST', '/api/room/sync', payload),
  roomLeave: (code: string, memberId: string, transfer = false) =>
    req<{ room: ListenRoom | null; serverNow?: number }>('POST', '/api/room/leave', { code, memberId, ...(transfer ? { transfer: true } : {}) }),
  roomClose: (code: string, hostToken: string) =>
    req<{ ok: boolean; serverNow?: number }>('POST', '/api/room/close', { code, hostToken }),
  roomRelay: <T = unknown>(relayUrl: string, path: string, method: 'GET' | 'POST' = 'GET', body?: unknown, signal?: AbortSignal) =>
    req<T>('POST', '/api/room/relay', { relayUrl, path, method, ...(body !== undefined ? { body } : {}) }, signal),
  desktopOnboarding: () => req<{ pending: boolean }>('GET', '/api/desktop/onboarding', undefined, AbortSignal.timeout(3500)),
  finishDesktopOnboarding: () => req<{ ok: boolean }>('POST', '/api/desktop/onboarding'),
  settings: () => req<AppSettings>('GET', '/api/settings'),
  saveSettings: (s: Partial<AppSettings>) => req<AppSettings>('PUT', '/api/settings', s),
  providers: (force = false) => req<{ providers: ProviderInfo[] }>('GET', `/api/providers${force ? '?force=1' : ''}`),
  connectProvider: async (id: string, config: Record<string, string>, secret: Record<string, string>, requireSecureStorage = false) => {
    if (id === 'yandex' && typeof window !== 'undefined' && window.moraOpenYandexSources) {
      await window.moraOpenYandexSources();
      throw new Error('Подключите Яндекс Музыку на нативном экране «Источники»');
    }
    return req<{ ok: boolean }>('POST', `/api/providers/${id}/connect`, { config, secret, ...(requireSecureStorage ? { requireSecureStorage } : {}) });
  },
  disconnectProvider: async (id: string) => {
    if (id === 'yandex' && typeof window !== 'undefined' && window.moraOpenYandexSources) {
      await window.moraOpenYandexSources();
      throw new Error('Отключите Яндекс Музыку на нативном экране «Источники»');
    }
    return req('POST', `/api/providers/${id}/disconnect`);
  },
  providerSearch: (id: string, q: string, signal?: AbortSignal) => req<{ items: ExternalTrack[] }>('GET', `/api/providers/${id}/search?q=${encodeURIComponent(q)}`, undefined, signal),
  providerImport: (id: string, track: ExternalTrack, playback?: boolean) => req<{ trackId: string }>('POST', `/api/providers/${id}/import`, { track, playback }),
  yandexWaveSettings: () => req<{ groups: { id: string; name: string; values: { name: string; seed: string }[] }[] }>('GET', '/api/providers/yandex/wave/settings'),
  yandexWavePreview: (signal?: AbortSignal) => req<{ items: ExternalTrack[] }>('GET', '/api/providers/yandex/wave/preview', undefined, signal),
  yandexWave: (session?: string | null, options: { queue?: string[]; count?: number; batchId?: string | null; fresh?: boolean; seed?: string } = {}) =>
    req<{ sessionId: string; batchId: string | null; items: { yandexId: string; title: string; artist: string; trackId: string | null }[] }>(
      'POST',
      '/api/providers/yandex/wave',
      { session: session ?? null, ...options },
      AbortSignal.timeout(180000),
    ),
  yandexFeedback: (sessionId: string, batchId: string | null, event: { type: string; trackId?: string; totalPlayedSeconds?: number; from?: string }) =>
    req('POST', '/api/providers/yandex/feedback', { sessionId, batchId, event }),
  importFolder: (path: string) => req<{ jobId: string; total: number }>('POST', '/api/import/folder', { path }),
  verify: () => req<{ ok: number; missing: number }>('POST', '/api/library/verify'),
  health: () =>
    req<HealthStatus>(
      'GET',
      '/api/health',
    ),
  clearCache: () => req('POST', '/api/system/clear-cache'),
  installStemGpu: (acceptBytes: number) => req<StemGpu>('POST', '/api/stems/gpu', { acceptBytes }),
  removeStemGpu: () => req<StemGpu>('DELETE', '/api/stems/gpu'),
};

export interface SpotifyStatus {
  connected: boolean; pending: boolean; error: string | null; clientId: string; redirect: string;
}
export interface SpotifyTrack {
  id: string; uri: string; title: string; artist: string; duration: number; cover: string | null;
  playable: boolean; position?: number; entryId?: number;
}
export interface SpotifyPlaylist { id: string; title: string; cover: string | null }
interface SpotifyPage<T> { items: T[]; more: boolean }

/** Uploads one file into the managed library (raw body, streamed). */
export async function uploadFile(file: File, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<{ trackId: string; duplicate: boolean; title: string }> {
  signal?.throwIfAborted();
  const xhr = new XMLHttpRequest();
  const cancel = () => xhr.abort();
  try {
    return await new Promise((resolve, reject) => {
      xhr.open('POST', `/api/import/upload?name=${encodeURIComponent(file.name)}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = e => e.lengthComputable && e.total > 0 && onProgress?.(e.loaded / e.total);
      xhr.onload = () => {
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(xhr.responseText) ?? {}; } catch { /* Invalid acknowledgement. */ }
        const { trackId, duplicate, title, error } = data;
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new ApiError(typeof error === 'string' ? error : `Ошибка загрузки (${xhr.status})`, xhr.status));
        } else if (typeof trackId !== 'string' || !trackId || typeof duplicate !== 'boolean' || typeof title !== 'string') {
          reject(new ApiError('Сервер не подтвердил импорт файла', xhr.status));
        } else resolve({ trackId, duplicate, title });
      };
      xhr.onerror = () => reject(new ApiError('Нет связи с сервером', 0));
      xhr.onabort = () => reject(signal?.reason ?? new DOMException('Загрузка отменена', 'AbortError'));
      signal?.addEventListener('abort', cancel, { once: true });
      xhr.send(file);
    });
  } finally { signal?.removeEventListener('abort', cancel); }
}
