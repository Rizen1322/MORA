import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useT } from '../i18n/index.ts';
import type { ListenRoom } from '../lib/api.ts';
import { resolveRoomTrack, roomStatus, roomSync, roomTrackFromLibrary, type RoomMode } from '../lib/room-client.ts';
import { controller, trackOf } from '../store/app.ts';

interface Membership {
  mode: RoomMode;
  relayUrl: string;
  code: string;
  memberId: string;
  hostToken: string;
  syncEnabled: boolean;
}

const SESSION_KEY = 'mora.listenRoom.membership.v1';
function restoredMembership(): Membership | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null') as Membership | null;
    if (saved && (saved.mode === 'local' || saved.mode === 'relay') && /^[A-Z0-9]{6}$/.test(saved.code)
      && typeof saved.memberId === 'string' && saved.memberId && typeof saved.relayUrl === 'string'
      && typeof saved.hostToken === 'string' && typeof saved.syncEnabled === 'boolean') return saved;
  } catch { /* Storage may be disabled. */ }
  return null;
}

const RoomContext = createContext<{
  room: ListenRoom | null;
  membership: Membership | null;
  reconnecting: boolean;
  isHost: boolean;
  attach: (room: ListenRoom, session: Omit<Membership, 'code' | 'syncEnabled'>) => void;
  clear: () => void;
  updateRoom: (next: ListenRoom) => void;
  setSyncEnabled: (enabled: boolean) => void;
} | null>(null);

export function useListenRoom() {
  const context = useContext(RoomContext);
  if (!context) throw Error('ListenRoomProvider is missing');
  return context;
}

const playingKey = (pb: ListenRoom['playback']) =>
  JSON.stringify([pb.trackId, pb.source, pb.externalId, pb.title, pb.artist]);
const targetPosition = (pb: ListenRoom['playback']) =>
  pb.positionSec + (pb.playing ? Math.min(8, Math.max(0, (Date.now() - pb.updatedAt) / 1000)) : 0);

export function ListenRoomProvider({ children }: { children: ReactNode }) {
  const { tr } = useT();
  const [membership, setMembership] = useState(restoredMembership);
  const [room, setRoom] = useState<ListenRoom | null>(null);
  const [reconnecting, setReconnecting] = useState(!!membership);
  const revision = useRef(0);
  const latest = useRef({ membership, room });
  latest.current = { membership, room };
  const mirror = useRef<{ key: string; localId: string | null; retryAt: number } | null>(null);
  const resolving = useRef(false);
  const code = membership?.code;
  const memberId = membership?.memberId;
  const mode = membership?.mode;
  const relayUrl = membership?.relayUrl;
  const hostToken = membership?.hostToken;
  const syncEnabled = membership?.syncEnabled;
  const isHost = !!hostToken;

  const clear = useCallback(() => {
    revision.current++;
    latest.current = { membership: null, room: null };
    mirror.current = null;
    setMembership(null);
    setRoom(null);
    setReconnecting(false);
  }, []);

  const attach = (next: ListenRoom, session: Omit<Membership, 'code' | 'syncEnabled'>) => {
    revision.current++;
    mirror.current = null;
    const member = { ...session, code: next.code, syncEnabled: true };
    latest.current = { membership: member, room: next };
    setRoom(next);
    setMembership(member);
    setReconnecting(false);
  };

  const updateRoom = (next: ListenRoom) => {
    if (latest.current.membership?.code !== next.code) return;
    revision.current++;
    setRoom(next);
  };

  useEffect(() => {
    try {
      if (membership) sessionStorage.setItem(SESSION_KEY, JSON.stringify(membership));
      else sessionStorage.removeItem(SESSION_KEY);
    } catch { /* Storage may be disabled. */ }
  }, [membership]);

  useEffect(() => {
    if (!code || !memberId || !mode || relayUrl === undefined) return;
    const abort = new AbortController();
    let polling = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      const request = revision.current;
      const isCurrent = () => !abort.signal.aborted && request === revision.current;
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]);
        const next = await roomStatus(mode, relayUrl, code, signal);
        if (!isCurrent()) return;
        if (!next?.members.some((member) => member.id === memberId)) {
          clear();
          return;
        }
        setRoom(next);
        setReconnecting(false);
      } catch {
        if (isCurrent()) setReconnecting(true);
      } finally { polling = false; }
    };
    void poll();
    const timer = setInterval(() => void poll(), 3000);
    window.addEventListener('online', poll);
    return () => {
      abort.abort();
      clearInterval(timer);
      window.removeEventListener('online', poll);
    };
  }, [clear, code, memberId, mode, relayUrl]);

  useEffect(() => {
    if (!code || !mode || relayUrl === undefined || !isHost || (!syncEnabled && mode !== 'relay')) return;
    let sending = false;
    const push = async () => {
      if (sending) return;
      sending = true;
      try {
        const snap = controller.state;
        const tid = syncEnabled ? snap.queue[snap.index]?.trackId ?? null : null;
        const track = tid ? trackOf(tid) : undefined;
        await roomSync(mode, relayUrl, hostToken ?? '', {
          ...(track ? roomTrackFromLibrary(track) : { trackId: tid }),
          code,
          playing: !!tid && snap.status === 'playing',
          positionSec: tid ? snap.position : 0,
        });
      } catch { /* The next heartbeat will retry. */ }
      finally { sending = false; }
    };
    void push();
    // Keep an open relay room alive even while its host doesn't broadcast music.
    const timer = setInterval(() => void push(), syncEnabled ? 2000 : 60_000);
    return () => clearInterval(timer);
  }, [code, hostToken, isHost, mode, relayUrl, syncEnabled]);

  useEffect(() => {
    if (!room || !memberId || isHost || !syncEnabled) return;
    const playback = room.playback;
    if (!playback.trackId && !playback.title) return;
    const key = playingKey(playback);
    const snap = controller.state;
    const activeId = snap.queue[snap.index]?.trackId;
    if (activeId && (activeId === playback.trackId || (mirror.current?.key === key && mirror.current.localId === activeId))
      && !snap.error) {
      if (snap.status === 'loading' || snap.status === 'buffering') return;
      const position = targetPosition(playback);
      if (Math.abs(snap.position - position) > 3.5) controller.seek(position);
      if (playback.playing && snap.status !== 'playing') void controller.resume().catch(() => {});
      else if (!playback.playing && snap.status === 'playing') controller.pause();
      return;
    }
    if (resolving.current || (mirror.current?.key === key && Date.now() < mirror.current.retryAt)) return;
    resolving.current = true;
    mirror.current = { key, localId: null, retryAt: Date.now() + 8000 };
    void resolveRoomTrack(playback).then(async (id) => {
      const now = latest.current;
      if (!id || !now.room || now.membership?.memberId !== memberId || !now.membership.syncEnabled
        || playingKey(now.room.playback) !== key) return;
      await controller.playTracks([id], 0, { type: 'library', label: `${tr('Комната', 'Room')} ${room.code}` },
        undefined, { paused: !now.room.playback.playing, position: targetPosition(now.room.playback) });
      mirror.current = { key, localId: id, retryAt: Date.now() + 8000 };
    }).catch(() => { /* Keep polling when this recording is temporarily unavailable. */ })
      .finally(() => { resolving.current = false; });
  }, [isHost, memberId, room, syncEnabled, tr]);

  return <RoomContext.Provider value={{
    room, membership, reconnecting, isHost, attach, clear, updateRoom,
    setSyncEnabled: (enabled) => setMembership((old) => old ? { ...old, syncEnabled: enabled } : null),
  }}>{children}</RoomContext.Provider>;
}
