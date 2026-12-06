import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useT } from '../i18n/index.ts';
import type { ListenRoom } from '../lib/api.ts';
import {
  getRoomTelemetry,
  nextTrackFromLibrary,
  prewarmRoomTrack,
  resolveRoomTrack,
  roomJoin,
  roomQueueAfter,
  roomReact,
  roomStatus,
  roomSync,
  roomTrackFromLibrary,
  type RoomMode,
} from '../lib/room-client.ts';
import { controller, trackOf, useApp } from '../store/app.ts';
import { useRoomStore, type RoomConnectionState, type RoomMembership } from '../store/room.ts';

type Membership = RoomMembership;

const STORAGE_KEY = 'mora.listenRoom.membership.v1';

function parseMembership(raw: string | null): Membership | null {
  try {
    const saved = JSON.parse(raw ?? 'null') as Membership | null;
    if (saved && (saved.mode === 'local' || saved.mode === 'relay') && /^[A-Z0-9]{6}$/.test(saved.code)
      && typeof saved.memberId === 'string' && saved.memberId && typeof saved.relayUrl === 'string'
      && typeof saved.hostToken === 'string' && typeof saved.syncEnabled === 'boolean') {
      return typeof saved.name === 'string' ? saved : { ...saved, name: '' };
    }
  } catch { /* Storage may be disabled. */ }
  return null;
}

export function storedMembership(): Membership | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const saved = parseMembership(localStorage.getItem(STORAGE_KEY));
    if (saved) return saved;
  } catch { /* Storage may be disabled. */ }
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const legacy = parseMembership(sessionStorage.getItem(STORAGE_KEY));
    if (!legacy) return null;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(legacy));
    return legacy;
  } catch { /* Storage may be disabled. */ }
  return null;
}

function persistMembership(membership: Membership | null): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (membership) localStorage.setItem(STORAGE_KEY, JSON.stringify(membership));
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* Storage may be disabled. */ }
}

const RoomContext = createContext<{
  room: ListenRoom | null;
  membership: Membership | null;
  reconnecting: boolean;
  connectionState: RoomConnectionState;
  pingMs: number | null;
  clockOffsetMs: number;
  isHost: boolean;
  attach: (room: ListenRoom, session: Omit<Membership, 'code' | 'syncEnabled'>) => void;
  clear: () => void;
  updateRoom: (next: ListenRoom) => void;
  setSyncEnabled: (enabled: boolean) => void;
  resyncNow: () => Promise<void>;
  sendReaction: (emoji: string) => Promise<void>;
} | null>(null);

export function useListenRoom() {
  const context = useContext(RoomContext);
  if (!context) throw Error('ListenRoomProvider is missing');
  return context;
}

const playingKey = (pb: ListenRoom['playback']) =>
  JSON.stringify([pb.trackId, pb.source, pb.externalId, pb.title, pb.artist]);

const targetPosition = (pb: ListenRoom['playback'], clockOffsetMs = 0) => {
  const nowServer = Date.now() + clockOffsetMs;
  const elapsed = pb.playing ? Math.min(10, Math.max(0, (nowServer - pb.updatedAt) / 1000)) : 0;
  return Math.max(0, pb.positionSec + elapsed * (pb.speed ?? 1));
};

function contextLabelFor(context?: { type?: string; label?: string } | null): string | null {
  if (!context?.type) return null;
  if (context.type === 'wave') return 'Моя волна';
  if (context.type === 'yandex-wave') return 'Яндекс Волна';
  if (context.type === 'online-radio') return 'Онлайн-радио';
  return context.label ?? null;
}

export function ListenRoomProvider({ children }: { children: ReactNode }) {
  const { tr } = useT();
  const [membership, setMembership] = useState(storedMembership);
  const [room, setRoom] = useState<ListenRoom | null>(null);
  const [connectionState, setConnectionState] = useState<RoomConnectionState>(() => (membership ? 'connecting' : 'idle'));
  const [pingMs, setPingMs] = useState<number | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const autoEnqueueGuests = useRoomStore((s) => s.autoEnqueueGuests);

  const revision = useRef(0);
  const latest = useRef({ membership, room });
  latest.current = { membership, room };
  const mirror = useRef<{ key: string; localId: string | null; retryAt: number } | null>(null);
  const resolving = useRef(false);
  const seenQueueIds = useRef<Set<string>>(new Set());
  const pollNowRef = useRef<() => Promise<void>>(async () => {});
  const hostPushRef = useRef<() => Promise<void>>(async () => {});

  const code = membership?.code;
  const memberId = membership?.memberId;
  const mode = membership?.mode;
  const relayUrl = membership?.relayUrl;
  const hostToken = membership?.hostToken;
  const memberName = membership?.name;
  const syncEnabled = membership?.syncEnabled;
  const isHost = !!hostToken;
  const reconnecting = connectionState === 'reconnecting' || connectionState === 'connecting';

  useEffect(() => {
    useRoomStore.getState().setSnapshot({
      room,
      membership,
      connectionState,
      pingMs,
      clockOffsetMs,
    });
  }, [clockOffsetMs, connectionState, membership, pingMs, room]);

  const applyTelemetry = useCallback(() => {
    const t = getRoomTelemetry();
    setPingMs(t.rttMs);
    setClockOffsetMs(t.clockOffsetMs);
  }, []);

  const clear = useCallback(() => {
    revision.current++;
    latest.current = { membership: null, room: null };
    mirror.current = null;
    seenQueueIds.current.clear();
    setMembership(null);
    setRoom(null);
    setConnectionState('idle');
    setPingMs(null);
    setClockOffsetMs(0);
  }, []);

  const attach = useCallback((next: ListenRoom, session: Omit<Membership, 'code' | 'syncEnabled'>) => {
    revision.current++;
    mirror.current = null;
    seenQueueIds.current = new Set(next.queue.map((q) => q.id));
    const member = { ...session, code: next.code, syncEnabled: true };
    latest.current = { membership: member, room: next };
    setRoom(next);
    setMembership(member);
    setConnectionState('connected');
    applyTelemetry();
  }, [applyTelemetry]);

  const updateRoom = useCallback((next: ListenRoom) => {
    if (latest.current.membership?.code !== next.code) return;
    revision.current++;
    setRoom(next);
    setConnectionState('connected');
    applyTelemetry();
  }, [applyTelemetry]);

  useEffect(() => {
    persistMembership(membership);
  }, [membership]);

  // Adaptive polling with exponential backoff and live RTT/clock skew telemetry.
  useEffect(() => {
    if (!code || !memberId || !mode || relayUrl === undefined) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polling = false;
    let failCount = 0;

    const schedule = (delayMs: number) => {
      if (abort.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void poll(); }, delayMs);
    };

    const poll = async () => {
      if (polling || abort.signal.aborted) return;
      polling = true;
      const request = revision.current;
      const isCurrent = () => !abort.signal.aborted && request === revision.current;
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]);
        const next = await roomStatus(mode, relayUrl, code, signal, memberId);
        if (!isCurrent()) return;
        if (!next?.members.some((member) => member.id === memberId)) {
          if (!next || hostToken || !next.open) {
            clear();
            return;
          }
          const joined = await roomJoin(mode, relayUrl, code, memberName || undefined);
          if (!isCurrent()) return;
          setMembership((old) => old ? { ...old, memberId: joined.memberId } : null);
          setRoom(joined.room);
          setConnectionState('connected');
          applyTelemetry();
          return;
        }
        failCount = 0;
        setRoom(next);
        setConnectionState('connected');
        applyTelemetry();
      } catch {
        if (isCurrent()) {
          failCount = Math.min(4, failCount + 1);
          setConnectionState('reconnecting');
        }
      } finally {
        polling = false;
        if (!abort.signal.aborted) {
          const delay = failCount === 0 ? 2000 : Math.min(8000, 2000 * Math.pow(1.6, failCount));
          schedule(delay);
        }
      }
    };

    pollNowRef.current = poll;
    void poll();
    const onOnline = () => { failCount = 0; void poll(); };
    window.addEventListener('online', onOnline);
    return () => {
      abort.abort();
      clearTimeout(timer);
      window.removeEventListener('online', onOnline);
    };
  }, [applyTelemetry, clear, code, hostToken, memberId, memberName, mode, relayUrl]);

  // Event-driven host sync + heartbeat.
  useEffect(() => {
    if (!code || !mode || relayUrl === undefined || !isHost || (!syncEnabled && mode !== 'relay')) return;
    let sending = false;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let lastPos = -1;
    let lastKey = '';

    const push = async () => {
      if (sending) return;
      sending = true;
      try {
        const snap = controller.state;
        const tid = syncEnabled ? snap.queue[snap.index]?.trackId ?? null : null;
        const track = tid ? trackOf(tid) : undefined;
        const nextId = syncEnabled ? snap.queue[snap.index + 1]?.trackId ?? null : null;
        const nextObj = nextId ? trackOf(nextId) : undefined;
        const base = track ? roomTrackFromLibrary(track) : { trackId: tid };
        const updated = await roomSync(mode, relayUrl, hostToken ?? '', {
          ...base,
          code,
          album: track?.album || undefined,
          duration: track?.duration || null,
          contextLabel: syncEnabled ? contextLabelFor(snap.context) : null,
          playing: !!tid && snap.status === 'playing',
          positionSec: tid ? snap.position : 0,
          nextTrack: nextObj ? nextTrackFromLibrary(nextObj) : null,
        });
        if (updated) {
          setRoom(updated);
          applyTelemetry();
        }
      } catch { /* Next tick retries. */ }
      finally { sending = false; }
    };

    hostPushRef.current = push;
    void push();

    const unsub = useApp.subscribe((state) => {
      if (!syncEnabled) return;
      const p = state.player;
      const tid = p.queue[p.index]?.trackId ?? '';
      const key = `${tid}|${p.status}|${p.context?.type ?? ''}|${p.queue[p.index + 1]?.trackId ?? ''}`;
      const posJump = Math.abs(p.position - lastPos) > 1.8 && p.status === 'playing';
      const pausedSeek = p.status !== 'playing' && Math.abs(p.position - lastPos) > 0.6;
      lastPos = p.position;
      if (key !== lastKey || posJump || pausedSeek) {
        lastKey = key;
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => { void push(); }, 220);
      }
    });

    const interval = setInterval(() => void push(), syncEnabled ? 2500 : 60_000);
    return () => {
      clearTimeout(debounceTimer);
      clearInterval(interval);
      unsub();
    };
  }, [applyTelemetry, code, hostToken, isHost, mode, relayUrl, syncEnabled]);

  // Host auto-enqueues guest tracks into live MORA playback queue when autoEnqueueGuests is enabled.
  useEffect(() => {
    if (!room || !isHost || !autoEnqueueGuests) return;
    const fresh = room.queue.filter((item) => {
      if (seenQueueIds.current.has(item.id)) return false;
      seenQueueIds.current.add(item.id);
      return !item.addedById || item.addedById !== memberId;
    });
    if (!fresh.length) return;
    for (const item of fresh) {
      void resolveRoomTrack(item).then((trackId) => {
        if (trackId) controller.addToQueue([trackId]);
      }).catch(() => {});
    }
  }, [autoEnqueueGuests, isHost, memberId, room]);

  // Guest playback mirror & drift correction + nextTrack pre-warming.
  useEffect(() => {
    if (!room || !memberId || isHost || !syncEnabled) return;
    if (room.nextTrack?.title) {
      prewarmRoomTrack(room.nextTrack);
    }
    const playback = room.playback;
    if (!playback.trackId && !playback.title) return;
    const key = playingKey(playback);
    const snap = controller.state;
    const activeId = snap.queue[snap.index]?.trackId;
    if (activeId && (activeId === playback.trackId || (mirror.current?.key === key && mirror.current.localId === activeId))
      && !snap.error) {
      if (snap.status === 'loading' || snap.status === 'buffering') return;
      const position = targetPosition(playback, clockOffsetMs);
      if (Math.abs(snap.position - position) > 2.2) controller.seek(position);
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
      await controller.playTracks([id], 0, { type: 'library', label: `${tr('Комната', 'Room')} ${room.code}`, room: true },
        undefined, { paused: !now.room.playback.playing, position: targetPosition(now.room.playback, clockOffsetMs) });
      mirror.current = { key, localId: id, retryAt: Date.now() + 8000 };
      resolving.current = false;
      for (const item of roomQueueAfter(now.room)) {
        if (mirror.current?.key !== key || latest.current.membership?.memberId !== memberId) return;
        const queued = await resolveRoomTrack(item).catch(() => null);
        if (!queued || mirror.current?.key !== key || latest.current.membership?.memberId !== memberId) return;
        if (latest.current.room && playingKey(latest.current.room.playback) !== key) return;
        if (controller.state.queue.some((entry) => entry.trackId === queued)) continue;
        controller.addToQueue([queued]);
      }
    }).catch(() => { /* Keep polling when this recording is temporarily unavailable. */ })
      .finally(() => { resolving.current = false; });
  }, [clockOffsetMs, isHost, memberId, room, syncEnabled, tr]);

  const resyncNow = useCallback(async () => {
    if (!code || !mode || relayUrl === undefined) return;
    if (isHost) {
      await hostPushRef.current();
    } else {
      mirror.current = null;
      await pollNowRef.current();
      const current = latest.current.room;
      if (current?.playback.trackId || current?.playback.title) {
        const expected = targetPosition(current.playback, getRoomTelemetry().clockOffsetMs);
        controller.seek(expected);
      }
    }
  }, [code, isHost, mode, relayUrl]);

  const sendReaction = useCallback(async (emoji: string) => {
    const m = latest.current.membership;
    const r = latest.current.room;
    if (!m || !r) return;
    const senderName = r.members.find((x) => x.id === m.memberId)?.name ?? r.hostName;
    try {
      const next = await roomReact(m.mode, m.relayUrl, r.code, emoji, { memberId: m.memberId, from: senderName });
      updateRoom(next);
    } catch { /* non-fatal reaction failure */ }
  }, [updateRoom]);

  return <RoomContext.Provider value={{
    room,
    membership,
    reconnecting,
    connectionState,
    pingMs,
    clockOffsetMs,
    isHost,
    attach,
    clear,
    updateRoom,
    setSyncEnabled: (enabled) => setMembership((old) => old ? { ...old, syncEnabled: enabled } : null),
    resyncNow,
    sendReaction,
  }}>{children}</RoomContext.Provider>;
}
