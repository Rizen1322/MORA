import { publicTrackLink } from '@automix/core/public-track-link.ts';
import { api, ApiError, type ListenRoom, type ListenRoomQueueItem, type PublicTrack, type Track } from './api.ts';
import { trackOf, useApp } from '../store/app.ts';

export type RoomMode = 'local' | 'relay';

export const DEFAULT_RELAY_URL = 'https://mora-listen-relay.morarelay.workers.dev';
const STORAGE_KEY = 'mora.listenRoom.v1';

export interface StoredRoomPrefs {
  mode: RoomMode;
  relayUrl: string;
  name: string;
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

async function relayReq<T>(relayUrl: string, path: string, method: 'GET' | 'POST' = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const base = normalizeRelayUrl(relayUrl);
  if (!base) throw Error('Укажите URL Relay-сервера');
  return api.roomRelay<T>(base, path, method, body, signal ?? AbortSignal.timeout(12_000));
}

export async function roomStatus(mode: RoomMode, relayUrl: string, code: string, signal?: AbortSignal): Promise<ListenRoom | null> {
  if (!code) return null;
  if (mode === 'local') {
    const { room } = await api.roomStatus(signal);
    return room?.code === code ? room : null;
  }
  try {
    return (await relayReq<{ room: ListenRoom | null }>(relayUrl, `/room/${encodeURIComponent(code)}`, 'GET', undefined, signal)).room;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function roomCreate(mode: RoomMode, relayUrl: string, hostName?: string): Promise<{ room: ListenRoom; memberId: string; hostToken?: string }> {
  if (mode === 'local') return api.roomCreate(hostName);
  return relayReq<{ room: ListenRoom; memberId: string; hostToken: string }>(relayUrl, '/room/create', 'POST', { hostName });
}

export async function roomJoin(mode: RoomMode, relayUrl: string, code: string, name?: string): Promise<{ room: ListenRoom; memberId: string }> {
  const clean = code.trim().toUpperCase();
  if (mode === 'local') return api.roomJoin(clean, name);
  return relayReq<{ room: ListenRoom; memberId: string }>(relayUrl, `/room/${encodeURIComponent(clean)}/join`, 'POST', { name });
}

export async function roomSetOpen(mode: RoomMode, relayUrl: string, code: string, hostToken: string, open: boolean): Promise<ListenRoom> {
  if (mode === 'local') return (await api.roomSetOpen(code, hostToken, open)).room;
  return (await relayReq<{ room: ListenRoom }>(relayUrl, `/room/${encodeURIComponent(code)}/status`, 'POST', { hostToken, open })).room;
}

export async function roomAddQueue(
  mode: RoomMode,
  relayUrl: string,
  payload: { code: string; trackId: string; title?: string; artist?: string; source?: string | null; externalId?: string | null; addedBy?: string },
): Promise<ListenRoom> {
  if (mode === 'local') return (await api.roomAddQueue(payload)).room;
  return (await relayReq<{ room: ListenRoom }>(relayUrl, `/room/${encodeURIComponent(payload.code)}/queue`, 'POST', payload)).room;
}

export async function roomSync(
  mode: RoomMode,
  relayUrl: string,
  hostToken: string,
  payload: { code: string; trackId: string | null; title?: string; artist?: string; source?: string | null; externalId?: string | null; playing: boolean; positionSec: number },
): Promise<ListenRoom | null> {
  if (mode === 'local') return (await api.roomSync({ ...payload, hostToken })).room;
  return (await relayReq<{ room: ListenRoom }>(relayUrl, `/room/${encodeURIComponent(payload.code)}/sync`, 'POST', { ...payload, hostToken })).room;
}

export async function roomLeave(mode: RoomMode, relayUrl: string, code: string, memberId: string): Promise<ListenRoom | null> {
  if (mode === 'local') return (await api.roomLeave(code, memberId)).room;
  return (await relayReq<{ room: ListenRoom | null }>(relayUrl, `/room/${encodeURIComponent(code)}/leave`, 'POST', { memberId })).room;
}

export async function roomClose(mode: RoomMode, relayUrl: string, code: string, hostToken: string): Promise<void> {
  if (mode === 'local') {
    await api.roomClose(code, hostToken);
    return;
  }
  await relayReq(relayUrl, `/room/${encodeURIComponent(code)}/close`, 'POST', { hostToken });
}

export type RoomTrack = Pick<ListenRoomQueueItem, 'trackId' | 'title' | 'artist' | 'source' | 'externalId'>;
type TrackIdentity = Omit<RoomTrack, 'trackId'> & { trackId: string | null };
export const normalizeRoomSearch = (s: string) => s.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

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
    title: track.title, artist: track.artist, source: track.audioProvider, externalId: track.externalId,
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

export function roomTrackFromLibrary(track: Track): RoomTrack {
  const recording = track.binding ? trackOf(track.binding.assetId) ?? track : track;
  return {
    trackId: track.id,
    title: recording.title,
    artist: recording.artist,
    source: recording.provider,
    externalId: recording.sourceExternalId ?? null,
  };
}

/** The shared queue entries after the host's current track, so a guest shows the same next track. */
export function roomQueueAfter(room: ListenRoom): ListenRoomQueueItem[] {
  const playback = room.playback;
  const title = normalizeRoomSearch(playback.title), artist = normalizeRoomSearch(playback.artist);
  const index = room.queue.findIndex((item) =>
    (!!playback.trackId && item.trackId === playback.trackId)
    || (!!playback.externalId && item.source === playback.source && item.externalId === playback.externalId)
    || (!!title && normalizeRoomSearch(item.title) === title && normalizeRoomSearch(item.artist) === artist));
  return index < 0 ? [] : room.queue.slice(index + 1, index + 4);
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
  const query = `${track.artist} ${track.title}`.trim();
  const { catalogPlayer, publicPlayer } = await import('../store/catalog.ts');
  if (track.source === 'yandex' && state.providers.some((p) => p.id === 'yandex' && p.status === 'connected')) {
    try {
      if (track.externalId) {
        return (await prepareRoomYandexTrack(track.externalId)).id;
      }
      const { tracks } = await api.catalogSearch(query, 'track');
      const found = tracks.find((item) => item.playable && matchesRecording(track, item));
      if (found) return await catalogPlayer.ensure(found);
    } catch { /* Try a copy available to this listener. */ }
  }
  const local = [...state.tracks.values()].find((item) => item.status === 'ok' && matchesRecording(track, item));
  if (local) return local.id;

  if ((track.source === 'youtube' || track.source === 'soundcloud') && track.externalId) {
    try {
      const { trackId } = await api.publicPrepare(track.source, track.externalId);
      state.upsertTrack(await api.track(trackId));
      return trackId;
    } catch { /* Continue with a catalog search. */ }
  }
  if (!query) return null;
  const searchSource = track.source === 'soundcloud' ? 'soundcloud' : 'ytmusic';
  const items = (await api.publicSearch(searchSource, query)).items;
  const found = items.find((item) => item.playable && item.externalId === track.externalId)
    ?? items.find((item) => item.playable && matchesRecording(track, item));
  if (!found) return null;
  const { asCatalog } = await import('./public-tracks.ts');
  return publicPlayer.ensure(asCatalog(found));
}
