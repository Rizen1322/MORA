import { publicTrackLink } from '@automix/core/public-track-link.ts';
import {
  api,
  ApiError,
  type ListenRoom,
  type ListenRoomDjMode,
  type ListenRoomNextTrack,
  type ListenRoomQueueItem,
  type PublicTrack,
  type Track,
} from './api.ts';
import { trackOf, useApp } from '../store/app.ts';

export type RoomMode = 'local' | 'relay';

export const DEFAULT_RELAY_URL = 'https://mora-listen-relay.morarelay.workers.dev';
const STORAGE_KEY = 'mora.listenRoom.v1';

export interface StoredRoomPrefs {
  mode: RoomMode;
  relayUrl: string;
  name: string;
}

export interface RoomTelemetry {
  rttMs: number | null;
  clockOffsetMs: number;
  claimedHostToken: string | null;
}

const telemetry: RoomTelemetry = { rttMs: null, clockOffsetMs: 0, claimedHostToken: null };
export const getRoomTelemetry = (): RoomTelemetry => ({ ...telemetry });
export function consumeClaimedHostToken(): string | null {
  const tok = telemetry.claimedHostToken;
  telemetry.claimedHostToken = null;
  return tok;
}

export function applyServerClockSample(serverNow: number, t0: number, t1: number): void {
  const rttMs = Math.max(0, t1 - t0);
  telemetry.rttMs = rttMs;
  const sample = serverNow - Math.round((t0 + t1) / 2);
  telemetry.clockOffsetMs = telemetry.clockOffsetMs === 0
    ? sample
    : Math.round(telemetry.clockOffsetMs * 0.6 + sample * 0.4);
}

export function applyWsPongSample(rttMs?: number, serverNow?: number): void {
  if (typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0) {
    telemetry.rttMs = Math.round(rttMs);
  }
  if (typeof serverNow === 'number' && Number.isFinite(serverNow)) {
    const half = typeof rttMs === 'number' && Number.isFinite(rttMs) ? rttMs / 2 : 0;
    const sample = serverNow - Math.round(Date.now() - half);
    telemetry.clockOffsetMs = telemetry.clockOffsetMs === 0
      ? sample
      : Math.round(telemetry.clockOffsetMs * 0.6 + sample * 0.4);
  }
}

async function measured<T extends { serverNow?: number; claimedHostToken?: string }>(fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  const res = await fn();
  const t1 = Date.now();
  telemetry.rttMs = Math.max(0, t1 - t0);
  if (typeof res?.serverNow === 'number' && Number.isFinite(res.serverNow)) {
    applyServerClockSample(res.serverNow, t0, t1);
  }
  if (typeof res?.claimedHostToken === 'string' && res.claimedHostToken) {
    telemetry.claimedHostToken = res.claimedHostToken;
  }
  return res;
}

export function normalizeRelayUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function loadRoomPrefs(): StoredRoomPrefs {
  if (typeof localStorage === 'undefined') return { mode: 'relay', relayUrl: DEFAULT_RELAY_URL, name: '' };
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<StoredRoomPrefs>;
    const savedUrl = typeof parsed.relayUrl === 'string' ? normalizeRelayUrl(parsed.relayUrl) : '';
    return {
      mode: parsed.mode === 'local' ? 'local' : 'relay',
      relayUrl: savedUrl || DEFAULT_RELAY_URL,
      name: typeof parsed.name === 'string' ? parsed.name : '',
    };
  } catch {
    return { mode: 'relay', relayUrl: DEFAULT_RELAY_URL, name: '' };
  }
}

export function saveRoomPrefs(patch: Partial<StoredRoomPrefs>): StoredRoomPrefs {
  const next = { ...loadRoomPrefs(), ...patch };
  if (patch.relayUrl !== undefined) next.relayUrl = normalizeRelayUrl(patch.relayUrl);
  if (typeof localStorage !== 'undefined') {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  }
  return next;
}

function requireRoom(res: { room?: ListenRoom | null } | null | undefined): ListenRoom {
  if (res?.room && typeof res.room.code === 'string' && res.room.code) return res.room;
  throw Error('Relay-сервер вернул неполный ответ. Обновите Cloudflare Worker (npx wrangler deploy) или переподключитесь.');
}

function optionalRoom(res: { room?: ListenRoom | null; fastPath?: boolean } | null | undefined): ListenRoom | null {
  if (res?.fastPath) return null;
  return requireRoom(res);
}

async function relayReq<T extends { serverNow?: number }>(
  relayUrl: string,
  path: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const base = normalizeRelayUrl(relayUrl);
  if (!base) throw Error('Укажите URL Relay-сервера');
  return measured(() => api.roomRelay<T>(base, path, method, body, signal ?? AbortSignal.timeout(12_000)));
}

export async function roomStatus(mode: RoomMode, relayUrl: string, code: string, signal?: AbortSignal, memberId?: string): Promise<ListenRoom | null> {
  if (!code) return null;
  if (mode === 'local') {
    const { room } = await measured(() => api.roomStatus(signal, memberId));
    return room?.code === code ? room : null;
  }
  try {
    const q = memberId ? `?memberId=${encodeURIComponent(memberId)}` : '';
    const res = await relayReq<{ room?: ListenRoom | null; serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(code)}${q}`, 'GET', undefined, signal);
    return res?.room?.code ? res.room : null;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function roomCreate(mode: RoomMode, relayUrl: string, hostName?: string): Promise<{ room: ListenRoom; memberId: string; hostToken?: string }> {
  const res = mode === 'local'
    ? await measured(() => api.roomCreate(hostName))
    : await relayReq<{ room: ListenRoom; memberId: string; hostToken: string; serverNow?: number }>(relayUrl, '/room/create', 'POST', { hostName });
  requireRoom(res);
  return res;
}

export async function roomJoin(mode: RoomMode, relayUrl: string, code: string, name?: string): Promise<{ room: ListenRoom; memberId: string }> {
  const clean = code.trim().toUpperCase();
  const res = mode === 'local'
    ? await measured(() => api.roomJoin(clean, name))
    : await relayReq<{ room: ListenRoom; memberId: string; serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(clean)}/join`, 'POST', { name });
  requireRoom(res);
  return res;
}

export async function roomSetOpen(mode: RoomMode, relayUrl: string, code: string, hostToken: string, open: boolean): Promise<ListenRoom> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomSetOpen(code, hostToken, open)));
  return requireRoom(await relayReq<{ room: ListenRoom; serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(code)}/status`, 'POST', { hostToken, open }));
}

export async function roomSetDjMode(mode: RoomMode, relayUrl: string, code: string, hostToken: string, djMode: ListenRoomDjMode): Promise<ListenRoom> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomSetDjMode(code, hostToken, djMode)));
  return requireRoom(await relayReq<{ room: ListenRoom; serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(code)}/dj-mode`, 'POST', { hostToken, djMode }));
}

export async function roomCommand(
  mode: RoomMode,
  relayUrl: string,
  code: string,
  payload: { memberId?: string; hostToken?: string; type: 'next' | 'toggle' | 'play-index'; index?: number },
): Promise<ListenRoom | null> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomCommand(code, payload)));
  return optionalRoom(await relayReq<{ room?: ListenRoom; fastPath?: boolean; serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(code)}/command`, 'POST', payload));
}

export async function roomVoteSkip(mode: RoomMode, relayUrl: string, code: string, memberId: string): Promise<ListenRoom> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomVoteSkip(code, memberId)));
  return requireRoom(await relayReq<{ room: ListenRoom; serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(code)}/vote-skip`, 'POST', { memberId }));
}

export async function roomChat(
  mode: RoomMode,
  relayUrl: string,
  code: string,
  text: string,
  opts: { memberId?: string; from?: string },
): Promise<ListenRoom | null> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomChat(code, text, opts)));
  return optionalRoom(await relayReq<{ room?: ListenRoom; fastPath?: boolean; serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(code)}/chat`, 'POST', { text, ...opts }));
}

export async function roomTransferHost(mode: RoomMode, relayUrl: string, code: string, hostToken: string, targetMemberId: string): Promise<ListenRoom> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomTransferHost(code, hostToken, targetMemberId)));
  return requireRoom(await relayReq<{ room: ListenRoom; serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(code)}/transfer-host`, 'POST', { hostToken, targetMemberId }));
}

export async function roomAddQueue(
  mode: RoomMode,
  relayUrl: string,
  payload: {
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
  },
): Promise<ListenRoom> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomAddQueue(payload)));
  return requireRoom(await relayReq<{ room: ListenRoom; serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(payload.code)}/queue`, 'POST', payload));
}

export async function roomPromoteQueueItem(
  mode: RoomMode,
  relayUrl: string,
  code: string,
  itemId: string,
  opts: { memberId?: string; hostToken?: string },
): Promise<ListenRoom> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomPromoteQueueItem(code, itemId, opts)));
  return requireRoom(await relayReq<{ room: ListenRoom; serverNow?: number }>(
    relayUrl,
    `/room/${encodeURIComponent(code)}/queue/promote`,
    'POST',
    { itemId, ...opts },
  ));
}

export async function roomShuffleQueue(
  mode: RoomMode,
  relayUrl: string,
  code: string,
  opts: { memberId?: string; hostToken?: string },
): Promise<ListenRoom> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomShuffleQueue(code, opts)));
  return requireRoom(await relayReq<{ room: ListenRoom; serverNow?: number }>(
    relayUrl,
    `/room/${encodeURIComponent(code)}/queue/shuffle`,
    'POST',
    opts,
  ));
}

export async function roomRemoveQueueItem(
  mode: RoomMode,
  relayUrl: string,
  code: string,
  itemId: string,
  opts: { memberId?: string; hostToken?: string },
): Promise<ListenRoom> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomRemoveQueueItem(code, itemId, opts)));
  return requireRoom(await relayReq<{ room: ListenRoom; serverNow?: number }>(
    relayUrl,
    `/room/${encodeURIComponent(code)}/queue/remove`,
    'POST',
    { itemId, ...opts },
  ));
}

export async function roomClearQueue(mode: RoomMode, relayUrl: string, code: string, hostToken: string): Promise<ListenRoom> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomClearQueue(code, hostToken)));
  return requireRoom(await relayReq<{ room: ListenRoom; serverNow?: number }>(
    relayUrl,
    `/room/${encodeURIComponent(code)}/queue/clear`,
    'POST',
    { hostToken },
  ));
}

export async function roomReact(
  mode: RoomMode,
  relayUrl: string,
  code: string,
  emoji: string,
  opts: { memberId?: string; from?: string },
): Promise<ListenRoom | null> {
  if (mode === 'local') return requireRoom(await measured(() => api.roomReact(code, emoji, opts)));
  return optionalRoom(await relayReq<{ room?: ListenRoom; fastPath?: boolean; serverNow?: number }>(
    relayUrl,
    `/room/${encodeURIComponent(code)}/react`,
    'POST',
    { emoji, ...opts },
  ));
}

export async function roomSync(
  mode: RoomMode,
  relayUrl: string,
  hostToken: string,
  payload: {
    code: string;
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
  },
): Promise<ListenRoom | null> {
  if (mode === 'local') {
    const res = await measured(() => api.roomSync({ ...payload, hostToken }));
    return res?.room?.code ? res.room : null;
  }
  const res = await relayReq<{ room?: ListenRoom | null; fastPath?: boolean; serverNow?: number }>(
    relayUrl,
    `/room/${encodeURIComponent(payload.code)}/sync`,
    'POST',
    { ...payload, hostToken },
  );
  if (res?.fastPath) return null;
  return res?.room?.code ? res.room : null;
}

export async function roomLeave(mode: RoomMode, relayUrl: string, code: string, memberId: string, transfer = false): Promise<ListenRoom | null> {
  const res = mode === 'local'
    ? await api.roomLeave(code, memberId, transfer)
    : await relayReq<{ room?: ListenRoom | null; serverNow?: number }>(
      relayUrl,
      `/room/${encodeURIComponent(code)}/leave`,
      'POST',
      { memberId, ...(transfer ? { transfer: true } : {}) },
    );
  return res?.room?.code ? res.room : null;
}

export async function roomClose(mode: RoomMode, relayUrl: string, code: string, hostToken: string): Promise<void> {
  if (mode === 'local') {
    await api.roomClose(code, hostToken);
    return;
  }
  await relayReq<{ serverNow?: number }>(relayUrl, `/room/${encodeURIComponent(code)}/close`, 'POST', { hostToken });
}

export type RoomTrack = Pick<ListenRoomQueueItem, 'trackId' | 'title' | 'artist' | 'source' | 'externalId' | 'coverUrl'>;
type TrackIdentity = Omit<RoomTrack, 'trackId'> & { trackId: string | null };
export const normalizeRoomSearch = (s: string) => s.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const resolvedCache = new Map<string, { trackId: string; expiresAt: number }>();
const inFlightResolutions = new Map<string, Promise<string | null>>();
const RESOLUTION_TTL_MS = 15 * 60 * 1000;
const prewarmedKeys = new Set<string>();

function cacheKeyOf(track: TrackIdentity): string {
  return `${track.source ?? ''}|${track.externalId ?? ''}|${normalizeRoomSearch(track.title)}|${normalizeRoomSearch(track.artist)}`;
}

export function yandexRoomLink(text: string): string | null {
  try {
    const url = new URL(text.trim());
    if (url.protocol !== 'https:' || !['music.yandex.ru', 'music.yandex.com'].includes(url.hostname)) return null;
    const match = url.pathname.match(/^\/(?:album\/(\d+)\/)?track\/(\d+)\/?$/);
    if (match) return match[1] ? `${match[2]}:${match[1]}` : match[2];
  } catch { /* The input can also be a track or artist name. */ }
  return null;
}

export type RoomTrackLink = NonNullable<ReturnType<typeof publicTrackLink>> | { provider: 'yandex'; externalId: string };

export function roomTrackLink(text: string): RoomTrackLink | null {
  const yandex = yandexRoomLink(text);
  return yandex ? { provider: 'yandex', externalId: yandex } : publicTrackLink(text);
}

export function roomTrackFromPublic(track: PublicTrack): RoomTrack {
  return {
    trackId: track.libraryTrackId ?? `${track.audioProvider}:${track.externalId}`,
    title: track.title,
    artist: track.artist,
    coverUrl: track.coverUrl ?? null,
    source: track.audioProvider,
    externalId: track.externalId,
  };
}

export async function resolveRoomLink(link: RoomTrackLink): Promise<RoomTrack> {
  if (link.provider !== 'yandex') return roomTrackFromPublic(await api.publicResolveLink(link.url));
  const track = await prepareRoomYandexTrack(link.externalId);
  return { ...roomTrackFromLibrary(track), source: 'yandex', externalId: track.sourceExternalId ?? link.externalId };
}

export async function prepareRoomYandexTrack(externalId: string): Promise<Track> {
  const { trackId } = await api.providerImport('yandex', {
    externalId, title: '', artist: '', album: '', duration: 0, coverUrl: null, pageUrl: null, license: null, playable: true,
  }, true);
  const track = await api.track(trackId);
  useApp.getState().upsertTrack(track);
  return track;
}

export function roomTrackFromCatalog(
  track: {
    externalId: string;
    title: string;
    artist: string;
    coverUrl: string | null;
    libraryTrackId?: string | null;
  },
  source = 'yandex',
): RoomTrack {
  const coverUrl = track.coverUrl && /^https?:\/\//i.test(track.coverUrl) ? track.coverUrl : null;
  return {
    trackId: track.libraryTrackId ?? `${source}:${track.externalId}`,
    title: track.title,
    artist: track.artist,
    coverUrl,
    source,
    externalId: track.externalId,
  };
}

function shareableCoverUrl(track: Track): string | null {
  if (track.remoteCoverUrl && /^https?:\/\//i.test(track.remoteCoverUrl)) return track.remoteCoverUrl;
  if (track.coverUrl && /^https?:\/\//i.test(track.coverUrl)) return track.coverUrl;
  return null;
}

export function roomTrackFromLibrary(track: Track): RoomTrack {
  const recording = track.binding ? trackOf(track.binding.assetId) ?? track : track;
  return {
    trackId: track.id,
    title: recording.title,
    artist: recording.artist,
    coverUrl: shareableCoverUrl(recording) ?? shareableCoverUrl(track),
    source: recording.provider,
    externalId: recording.sourceExternalId ?? null,
  };
}

/** Resolves a displayable cover URL for a shared room item using its own coverUrl or the listener's local library. */
export function resolveLocalRoomCover(
  item: { trackId?: string | null; title?: string; artist?: string; source?: string | null; externalId?: string | null; coverUrl?: string | null },
  tracks: ReadonlyMap<string, Track>,
): string | null {
  if (item.coverUrl && /^(?:https?:\/\/|\/api\/)/i.test(item.coverUrl)) return item.coverUrl;
  if (item.trackId) {
    const byId = tracks.get(item.trackId);
    if (byId?.coverUrl) return byId.coverUrl;
    if (byId?.remoteCoverUrl) return byId.remoteCoverUrl;
  }
  if (item.source && item.externalId) {
    for (const candidate of tracks.values()) {
      if (candidate.provider === item.source && candidate.sourceExternalId === item.externalId) {
        if (candidate.coverUrl) return candidate.coverUrl;
        if (candidate.remoteCoverUrl) return candidate.remoteCoverUrl;
      }
    }
  }
  const title = item.title ? normalizeRoomSearch(item.title) : '';
  const artist = item.artist ? normalizeRoomSearch(item.artist) : '';
  if (title) {
    for (const candidate of tracks.values()) {
      if (normalizeRoomSearch(candidate.title) === title
        && (!artist || normalizeRoomSearch(candidate.artist).includes(artist) || artist.includes(normalizeRoomSearch(candidate.artist)))) {
        if (candidate.coverUrl) return candidate.coverUrl;
        if (candidate.remoteCoverUrl) return candidate.remoteCoverUrl;
      }
    }
  }
  return null;
}

/** The shared queue entries after the host's current track, so a guest shows the same next track. */
export function roomQueueAfter(room: ListenRoom): ListenRoomQueueItem[] {
  const playback = room.playback;
  const title = normalizeRoomSearch(playback.title);
  const artist = normalizeRoomSearch(playback.artist);
  const index = room.queue.findIndex((item) =>
    (!!playback.trackId && item.trackId === playback.trackId)
    || (!!playback.externalId && item.source === playback.source && item.externalId === playback.externalId)
    || (!!title && normalizeRoomSearch(item.title) === title && normalizeRoomSearch(item.artist) === artist));
  return index < 0 ? [] : room.queue.slice(index + 1, index + 4);
}

export function nextTrackFromLibrary(track: Track): ListenRoomNextTrack {
  const recording = track.binding ? trackOf(track.binding.assetId) ?? track : track;
  return {
    title: recording.title,
    artist: recording.artist,
    album: recording.album || undefined,
    coverUrl: shareableCoverUrl(recording) ?? shareableCoverUrl(track),
    duration: recording.duration || null,
    source: recording.provider,
    externalId: recording.sourceExternalId ?? null,
  };
}

function matchesRecording(target: TrackIdentity, candidate: { title: string; artist: string }) {
  const title = normalizeRoomSearch(target.title);
  const artist = normalizeRoomSearch(target.artist);
  const otherArtist = normalizeRoomSearch(candidate.artist);
  return !!title && normalizeRoomSearch(candidate.title) === title
    && (!artist || (!!otherArtist && (artist.includes(otherArtist) || otherArtist.includes(artist))));
}

export async function resolveRoomTrack(track: TrackIdentity): Promise<string | null> {
  const state = useApp.getState();
  const exact = track.trackId ? state.tracks.get(track.trackId) : undefined;
  if (exact?.status === 'ok') return exact.id;
  if (track.source && track.externalId) {
    const same = [...state.tracks.values()].find((item) =>
      item.status === 'ok' && item.provider === track.source && item.sourceExternalId === track.externalId);
    if (same) return same.id;
  }

  const cKey = cacheKeyOf(track);
  const cached = resolvedCache.get(cKey);
  if (cached && cached.expiresAt > Date.now() && state.tracks.get(cached.trackId)?.status === 'ok') {
    return cached.trackId;
  }

  const remember = (id: string) => {
    resolvedCache.set(cKey, { trackId: id, expiresAt: Date.now() + RESOLUTION_TTL_MS });
    return id;
  };

  // Fast 0ms local library match before issuing any remote API calls.
  const local = [...state.tracks.values()].find((item) => item.status === 'ok' && matchesRecording(track, item));
  if (local) return remember(local.id);

  const existingFlight = inFlightResolutions.get(cKey);
  if (existingFlight) return existingFlight;

  const flight = (async (): Promise<string | null> => {
    const query = `${track.artist} ${track.title}`.trim();
    const { catalogPlayer, publicPlayer } = await import('../store/catalog.ts');
    if (track.source === 'yandex' && state.providers.some((p) => p.id === 'yandex' && p.status === 'connected')) {
      try {
        if (track.externalId) {
          return remember((await prepareRoomYandexTrack(track.externalId)).id);
        }
        const { tracks } = await api.catalogSearch(query, 'track');
        const found = tracks.find((item) => item.playable && matchesRecording(track, item));
        if (found) return remember(await catalogPlayer.ensure(found));
      } catch { /* Try a copy available to this listener. */ }
    }

    if ((track.source === 'youtube' || track.source === 'soundcloud') && track.externalId) {
      try {
        const { trackId } = await api.publicPrepare(track.source, track.externalId);
        state.upsertTrack(await api.track(trackId));
        return remember(trackId);
      } catch { /* Continue with a catalog search. */ }
    }
    if (!query) return null;

    const sources: ('ytmusic' | 'soundcloud')[] = track.source === 'soundcloud'
      ? ['soundcloud', 'ytmusic']
      : ['ytmusic', 'soundcloud'];

    for (const searchSource of sources) {
      try {
        const items = (await api.publicSearch(searchSource, query)).items;
        const found = items.find((item) => item.playable && item.externalId === track.externalId)
          ?? items.find((item) => item.playable && matchesRecording(track, item))
          ?? (searchSource === 'ytmusic' ? items.find((item) => item.playable) : undefined);
        if (found) {
          const { asCatalog } = await import('./public-tracks.ts');
          return remember(await publicPlayer.ensure(asCatalog(found)));
        }
      } catch { /* Try fallback public source */ }
    }
    return null;
  })();

  inFlightResolutions.set(cKey, flight);
  try {
    return await flight;
  } finally {
    if (inFlightResolutions.get(cKey) === flight) inFlightResolutions.delete(cKey);
  }
}

/** Silently pre-resolves the host's upcoming track so track transitions in the room feel instant. */
export function prewarmRoomTrack(nextTrack?: ListenRoomNextTrack | null): void {
  if (!nextTrack?.title) return;
  const key = `${nextTrack.source ?? ''}|${nextTrack.externalId ?? ''}|${nextTrack.title}|${nextTrack.artist}`;
  if (prewarmedKeys.has(key)) return;
  prewarmedKeys.add(key);
  if (prewarmedKeys.size > 50) {
    const first = prewarmedKeys.values().next().value;
    if (first) prewarmedKeys.delete(first);
  }
  void resolveRoomTrack({
    trackId: null,
    title: nextTrack.title,
    artist: nextTrack.artist,
    source: nextTrack.source ?? null,
    externalId: nextTrack.externalId ?? null,
  }).catch(() => {});
}

/** Fetches a fresh randomized batch of tracks from this listener's Yandex Wave or local My Wave. */
export async function fetchLocalWaveBatch(count = 3, excludeKeys?: Set<string>): Promise<RoomTrack[]> {
  const state = useApp.getState();
  const yandex = state.providers.some((p) => p.id === 'yandex' && (p.status === 'connected' || (p.hasSecret && p.status === 'error')));
  const out: RoomTrack[] = [];
  const seen = new Set(excludeKeys ?? []);

  const pushUnique = (item: RoomTrack) => {
    const key = `${normalizeRoomSearch(item.title)}|${normalizeRoomSearch(item.artist)}`;
    if (!item.title || seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  if (yandex) {
    try {
      const w = await api.yandexWave(null, { count: Math.max(count, 4) });
      for (const item of w.items ?? []) {
        const local = item.trackId ? state.tracks.get(item.trackId) : undefined;
        if (local) {
          pushUnique(roomTrackFromLibrary(local));
        } else {
          pushUnique({
            trackId: `yandex:${item.yandexId}`,
            title: item.title,
            artist: item.artist,
            coverUrl: null,
            source: 'yandex',
            externalId: item.yandexId,
          });
        }
      }
    } catch { /* fallback to local wave */ }
  }

  if (out.length < count) {
    try {
      const currentId = state.player.queue[state.player.index]?.trackId ?? null;
      const w = await api.waveNext({ currentId, session: [], count: Math.max(count, 4) });
      for (const pick of w.picks ?? []) {
        const t = trackOf(pick.id);
        if (t) pushUnique(roomTrackFromLibrary(t));
      }
    } catch { /* ignore */ }
  }

  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.slice(0, count);
}
