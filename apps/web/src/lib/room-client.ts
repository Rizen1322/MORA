import { api, type ListenRoom } from './api.ts';
import { controller, trackOf, useApp } from '../store/app.ts';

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

async function relayReq<T>(relayUrl: string, path: string, method = 'GET', body?: unknown): Promise<T> {
  const base = normalizeRelayUrl(relayUrl);
  if (!base) throw Error('Укажите URL Relay-сервера');
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Error((data as { error?: string }).error || `Relay HTTP ${res.status}`);
  return data as T;
}

export async function roomStatus(mode: RoomMode, relayUrl: string, code: string): Promise<ListenRoom | null> {
  if (mode === 'local') return (await api.roomStatus()).room;
  if (!code) return null;
  try {
    return (await relayReq<{ room: ListenRoom | null }>(relayUrl, `/room/${encodeURIComponent(code)}`)).room;
  } catch {
    return null;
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
  if (mode === 'local') return (await api.roomSetOpen(open)).room;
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
  if (mode === 'local') return (await api.roomSync(payload)).room;
  return (await relayReq<{ room: ListenRoom }>(relayUrl, `/room/${encodeURIComponent(payload.code)}/sync`, 'POST', { ...payload, hostToken })).room;
}

export async function roomLeave(mode: RoomMode, relayUrl: string, code: string, memberId: string): Promise<ListenRoom | null> {
  if (mode === 'local') return (await api.roomLeave(memberId)).room;
  return (await relayReq<{ room: ListenRoom | null }>(relayUrl, `/room/${encodeURIComponent(code)}/leave`, 'POST', { memberId })).room;
}

export async function roomClose(mode: RoomMode, relayUrl: string, code: string, hostToken: string): Promise<void> {
  if (mode === 'local') {
    await api.roomClose();
    return;
  }
  await relayReq(relayUrl, `/room/${encodeURIComponent(code)}/close`, 'POST', { hostToken });
}

const norm = (s: string) => s.normalize('NFKD').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Resolves a room's playing track across different friends' libraries:
 * 1) exact local ID, 2) fuzzy title+artist match in local library, 3) public search (YouTube Music).
 * Returns the local resolved trackId if playback started.
 */
export async function resolveAndPlayRoomTrack(
  pb: ListenRoom['playback'],
  roomLabel: string,
): Promise<string | null> {
  if (pb.trackId && trackOf(pb.trackId)) {
    await controller.playTracks([pb.trackId], 0, { type: 'library', label: roomLabel });
    return pb.trackId;
  }

  const targetTitle = norm(pb.title);
  const targetArtist = norm(pb.artist);
  if (targetTitle) {
    for (const track of useApp.getState().tracks.values()) {
      if (norm(track.title) === targetTitle && (!targetArtist || norm(track.artist).includes(targetArtist) || targetArtist.includes(norm(track.artist)))) {
        await controller.playTracks([track.id], 0, { type: 'library', label: roomLabel });
        return track.id;
      }
    }
  }

  const query = `${pb.artist} ${pb.title}`.trim();
  if (!query) return null;
  try {
    const found = (await api.publicSearch('ytmusic', query)).items.find((t) => t.playable);
    if (!found) return null;
    const [{ asCatalog }, { publicPlayer }] = await Promise.all([
      import('./public-tracks.ts'),
      import('../store/catalog.ts'),
    ]);
    const cat = asCatalog(found);
    await publicPlayer.play([cat], 0, { type: 'search', label: roomLabel });
    return controller.state.queue[controller.state.index]?.trackId ?? null;
  } catch {
    return null;
  }
}
