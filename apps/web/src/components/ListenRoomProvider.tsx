import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useT } from '../i18n/index.ts';
import type { ListenRoom, ListenRoomDjMode } from '../lib/api.ts';
import {
  applyServerClockSample,
  applyWsPongSample,
  consumeClaimedHostToken,
  DEFAULT_RELAY_URL,
  fetchLocalWaveBatch,
  getRoomTelemetry,
  loadRoomPrefs,
  nextTrackFromLibrary,
  normalizeRelayUrl,
  normalizeRoomSearch,
  prewarmRoomTrack,
  resolveRoomTrack,
  roomAddQueue,
  roomChat,
  roomCommand,
  roomJoin,
  roomLeave,
  roomPromoteQueueItem,
  roomQueueAfter,
  roomReact,
  roomSetDjMode,
  roomShuffleQueue,
  roomStatus,
  roomSync,
  roomTrackFromLibrary,
  roomTransferHost,
  roomVoteSkip,
  saveRoomPrefs,
  type RoomMode,
  type RoomTrack,
} from '../lib/room-client.ts';
import { desktop } from '../lib/desktop.ts';
import { go } from '../lib/router.ts';
import { emitLocalReactionBurst } from './RoomReactionStage.tsx';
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

export interface ListenRoomContextValue {
  room: ListenRoom | null;
  membership: Membership | null;
  reconnecting: boolean;
  realtime: boolean;
  connectionState: RoomConnectionState;
  pingMs: number | null;
  clockOffsetMs: number;
  isHost: boolean;
  attach: (room: ListenRoom, session: Omit<Membership, 'code' | 'syncEnabled'>) => void;
  clear: () => void;
  updateRoom: (next: ListenRoom | null | undefined) => void;
  setSyncEnabled: (enabled: boolean) => void;
  resyncNow: () => Promise<void>;
  sendReaction: (emoji: string) => Promise<void>;
  sendChat: (text: string) => Promise<void>;
  voteSkip: () => Promise<void>;
  sendCommand: (type: 'next' | 'toggle' | 'play-index', index?: number) => Promise<void>;
  setDjMode: (djMode: ListenRoomDjMode) => Promise<void>;
  transferHost: (targetMemberId: string) => Promise<void>;
  enqueueToRoom: (track: RoomTrack, opts?: { playNext?: boolean; silentToast?: boolean }) => Promise<boolean>;
  promoteQueueItem: (itemId: string) => Promise<void>;
  shuffleQueue: () => Promise<void>;
  sharedWave: boolean;
  setSharedWave: (enabled: boolean) => void;
  toggleSharedWave: () => Promise<void>;
}

const RoomContext = createContext<ListenRoomContextValue | null>(null);

export function useOptionalListenRoom(): ListenRoomContextValue | null {
  try {
    return useContext(RoomContext);
  } catch {
    return null;
  }
}

export function useListenRoom(): ListenRoomContextValue {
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
  const [realtime, setRealtime] = useState(false);
  const [pingMs, setPingMs] = useState<number | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [sharedWaveEnabled, setSharedWaveEnabled] = useState(false);
  const sharedWaveRef = useRef(false);
  sharedWaveRef.current = sharedWaveEnabled;
  const lastSharedContributionAt = useRef(0);
  const contributingSharedWave = useRef(false);
  const autoEnqueueGuests = useRoomStore((s) => s.autoEnqueueGuests);

  const revision = useRef(0);
  const latest = useRef({ membership, room });
  latest.current = { membership, room };
  const realtimeRef = useRef(false);
  realtimeRef.current = realtime;
  const mirror = useRef<{ key: string; localId: string | null; retryAt: number } | null>(null);
  const resolving = useRef(false);
  const seenQueueIds = useRef<Set<string>>(new Set());
  const queueInitializedCode = useRef<string | null>(null);
  const lastCommandSeq = useRef(0);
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
      realtime,
      pingMs,
      clockOffsetMs,
    });
  }, [clockOffsetMs, connectionState, membership, pingMs, realtime, room]);

  const handleHostClaim = useCallback((claimed?: string | null) => {
    const token = claimed || consumeClaimedHostToken();
    if (!token) return;
    setMembership((old) => {
      if (!old || old.hostToken === token) return old;
      useApp.getState().toast(tr('Вы стали хостом комнаты', 'You are now the room host'), 'success');
      lastCommandSeq.current = latest.current.room?.pendingCommand?.seq ?? lastCommandSeq.current;
      return { ...old, hostToken: token };
    });
  }, [tr]);

  const applyTelemetry = useCallback((claimed?: string | null) => {
    const t = getRoomTelemetry();
    setPingMs(t.rttMs);
    setClockOffsetMs(t.clockOffsetMs);
    handleHostClaim(claimed ?? t.claimedHostToken);
  }, [handleHostClaim]);

  const clear = useCallback(() => {
    revision.current++;
    latest.current = { membership: null, room: null };
    mirror.current = null;
    queueInitializedCode.current = null;
    seenQueueIds.current.clear();
    lastCommandSeq.current = 0;
    setMembership(null);
    setRoom(null);
    setRealtime(false);
    setConnectionState('idle');
    setPingMs(null);
    setClockOffsetMs(0);
    setSharedWaveEnabled(false);
    lastSharedContributionAt.current = 0;
  }, []);

  const attach = useCallback((next: ListenRoom, session: Omit<Membership, 'code' | 'syncEnabled'>) => {
    if (!next?.code) throw Error('Relay-сервер вернул неполный ответ (нет данных комнаты)');
    revision.current++;
    mirror.current = null;
    queueInitializedCode.current = next.code;
    seenQueueIds.current = new Set((next.queue ?? []).map((q) => q.id));
    lastCommandSeq.current = next.pendingCommand?.seq ?? 0;
    const member = { ...session, code: next.code, syncEnabled: true };
    latest.current = { membership: member, room: next };
    setRoom(next);
    setMembership(member);
    setConnectionState('connected');
    applyTelemetry();
  }, [applyTelemetry]);

  const updateRoom = useCallback((next: ListenRoom | null | undefined) => {
    if (!next?.code || latest.current.membership?.code !== next.code) return;
    revision.current++;
    setRoom(next);
    setConnectionState('connected');
    applyTelemetry();
  }, [applyTelemetry]);

  useEffect(() => {
    persistMembership(membership);
  }, [membership]);

  // Publish active Relay room to Desktop Discord Rich Presence (`party` + `secrets.join`).
  useEffect(() => {
    if (!desktop?.reportRoom) return;
    if (room && membership?.mode === 'relay') {
      desktop.reportRoom({
        code: room.code,
        relayUrl: membership.relayUrl,
        memberCount: room.members.length,
        maxMembers: 16,
        open: room.open,
        hostName: room.hostName,
      });
    } else {
      desktop.reportRoom(null);
    }
    return () => {
      desktop?.reportRoom?.(null);
    };
  }, [membership?.mode, membership?.relayUrl, room]);

  // Auto-join Listen Together room when user clicks "Join" / "Ask to Join" in Discord.
  useEffect(() => {
    if (!desktop?.onDiscordRoomJoin) return;
    let joining = false;
    return desktop.onDiscordRoomJoin((invite) => {
      const cleanCode = invite?.code?.trim().toUpperCase();
      if (!cleanCode || joining) return;
      if (latest.current.membership?.code === cleanCode) {
        go('/room');
        useApp.getState().toast(tr(`Вы уже в комнате ${cleanCode}`, `Already in room ${cleanCode}`));
        return;
      }
      joining = true;
      void controller.unlockAudio().catch(() => {});
      void (async () => {
        try {
          const curMember = latest.current.membership;
          if (curMember && curMember.code !== cleanCode) {
            await roomLeave(curMember.mode, curMember.relayUrl, curMember.code, curMember.memberId, false).catch(() => {});
          }
          const prefs = loadRoomPrefs();
          const targetRelay = normalizeRelayUrl(invite.relayUrl || '') || prefs.relayUrl || DEFAULT_RELAY_URL;
          const displayName = prefs.name.trim() || undefined;
          const res = await roomJoin('relay', targetRelay, cleanCode, displayName);
          attach(res.room, {
            mode: 'relay',
            relayUrl: targetRelay,
            memberId: res.memberId,
            hostToken: '',
            name: displayName ?? '',
          });
          saveRoomPrefs({ mode: 'relay', relayUrl: targetRelay });
          go('/room');
          useApp.getState().toast(
            tr(`Вы подключились к комнате ${res.room.code} из Discord`, `Joined room ${res.room.code} from Discord`),
            'success',
          );
        } catch (e) {
          useApp.getState().toast((e as Error).message, 'error');
        } finally {
          joining = false;
        }
      })();
    });
  }, [attach, tr]);

  // Real-time SSE bridge (LAN EventHub or Cloudflare Durable Object WebSocket).
  useEffect(() => {
    if (!code || !memberId || !mode || relayUrl === undefined || typeof EventSource === 'undefined') {
      setRealtime(false);
      return;
    }
    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let backoffMs = 800;

    const connect = () => {
      if (closed || source) return;
      clearTimeout(reconnectTimer);
      const params = new URLSearchParams({
        mode,
        code,
        memberId,
        ...(mode === 'relay' ? { relayUrl } : {}),
      });
      source = new EventSource(`/api/room/events?${params.toString()}`);

      source.addEventListener('message', (ev) => {
        if (closed || typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            room?: ListenRoom;
            rttMs?: number;
            serverNow?: number;
            claimedHostToken?: string;
          };
          backoffMs = 800;
          if (msg.type === 'pong') {
            applyWsPongSample(msg.rttMs, msg.serverNow);
            const t = getRoomTelemetry();
            setPingMs(t.rttMs);
            setClockOffsetMs(t.clockOffsetMs);
            setRealtime(true);
            return;
          }
          const now = Date.now();
          if (typeof msg.serverNow === 'number' && Number.isFinite(msg.serverNow)) {
            applyServerClockSample(msg.serverNow, now, now);
            setClockOffsetMs(getRoomTelemetry().clockOffsetMs);
          }
          if (msg.type === 'room' && msg.room) {
            if (latest.current.membership?.code !== msg.room.code) return;
            setRoom(msg.room);
            setRealtime(true);
            setConnectionState('connected');
            handleHostClaim(msg.claimedHostToken);
          }
        } catch { /* ignore malformed push frame */ }
      });

      const dropToPoll = () => {
        source?.close();
        source = null;
        if (!closed) {
          setRealtime(false);
          clearTimeout(reconnectTimer);
          const delay = backoffMs;
          backoffMs = Math.min(10_000, Math.round(backoffMs * 2));
          reconnectTimer = setTimeout(connect, delay);
        }
      };

      source.addEventListener('fallback', dropToPoll);
      source.onerror = dropToPoll;
    };

    const reconnectNow = () => {
      if (closed || source) return;
      backoffMs = 800;
      connect();
    };

    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        reconnectNow();
      }
    };

    connect();
    window.addEventListener('online', reconnectNow);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      closed = true;
      clearTimeout(reconnectTimer);
      window.removeEventListener('online', reconnectNow);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      source?.close();
      source = null;
      setRealtime(false);
    };
  }, [code, handleHostClaim, memberId, mode, relayUrl]);

  // Adaptive HTTP polling: 12s heartbeat when WebSocket/SSE stream is active, 2s..8s fallback otherwise.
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
          const base = realtimeRef.current ? 12_000 : 2000;
          const delay = failCount === 0 ? base : Math.min(8000, 2000 * Math.pow(1.6, failCount));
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

  // Event-driven host sync (0ms on track/play/pause change, 100ms debounce on seek, drift-aware heartbeat).
  useEffect(() => {
    if (!code || !mode || relayUrl === undefined || !isHost || (!syncEnabled && mode !== 'relay')) return;
    let sending = false;
    let queuedPush = false;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let lastPos = -1;
    let lastKey = '';
    let lastPushed: { key: string; pos: number; playing: boolean; at: number } | null = null;

    const push = async (force = false) => {
      if (sending) {
        queuedPush = true;
        return;
      }
      const snap = controller.state;
      const tid = syncEnabled ? snap.queue[snap.index]?.trackId ?? null : null;
      const upcomingTracks = syncEnabled
        ? snap.queue
          .slice(snap.index + 1, snap.index + 7)
          .map((entry) => trackOf(entry.trackId))
          .filter((t): t is NonNullable<typeof t> => !!t)
        : [];
      const upcomingPayload = upcomingTracks.map(nextTrackFromLibrary);
      const upcomingSig = upcomingPayload.map((u) => u.title).join(',');
      const pushKey = `${tid ?? ''}|${snap.status}|${snap.context?.type ?? ''}|${upcomingSig}|${sharedWaveRef.current ? 1 : 0}`;
      const isPlaying = !!tid && snap.status === 'playing';
      const posNow = tid ? snap.position : 0;

      if (!force && lastPushed && lastPushed.key === pushKey && lastPushed.playing === isPlaying) {
        const expected = lastPushed.pos + (isPlaying ? (Date.now() - lastPushed.at) / 1000 : 0);
        if (Math.abs(posNow - expected) < 0.45 && Date.now() - lastPushed.at < 12_000) {
          return;
        }
      }

      sending = true;
      try {
        const track = tid ? trackOf(tid) : undefined;
        const nextObj = upcomingTracks[0];
        const base = track ? roomTrackFromLibrary(track) : { trackId: tid };
        const updated = await roomSync(mode, relayUrl, hostToken ?? '', {
          ...base,
          code,
          album: track?.album || undefined,
          duration: track?.duration || null,
          contextLabel: syncEnabled ? (sharedWaveRef.current ? tr('Общая волна', 'Shared Wave') : contextLabelFor(snap.context)) : null,
          playing: isPlaying,
          positionSec: posNow,
          nextTrack: nextObj ? nextTrackFromLibrary(nextObj) : null,
          upcoming: upcomingPayload,
          sharedWave: sharedWaveRef.current,
        });
        lastPushed = { key: pushKey, pos: posNow, playing: isPlaying, at: Date.now() };
        if (updated) {
          setRoom(updated);
          applyTelemetry();
        }
      } catch { /* Next tick retries. */ }
      finally {
        sending = false;
        if (queuedPush) {
          queuedPush = false;
          void push(true);
        }
      }
    };

    hostPushRef.current = () => push(true);
    void push(true);

    const unsub = useApp.subscribe((state) => {
      if (!syncEnabled) return;
      const p = state.player;
      const tid = p.queue[p.index]?.trackId ?? '';
      const upSig = p.queue.slice(p.index + 1, p.index + 7).map((entry) => entry.trackId).join(',');
      const key = `${tid}|${p.status}|${p.context?.type ?? ''}|${upSig}|${sharedWaveRef.current ? 1 : 0}`;
      const posJump = Math.abs(p.position - lastPos) > 1.4 && p.status === 'playing';
      const pausedSeek = p.status !== 'playing' && Math.abs(p.position - lastPos) > 0.5;
      lastPos = p.position;
      if (key !== lastKey) {
        lastKey = key;
        clearTimeout(debounceTimer);
        void push(true);
      } else if (posJump || pausedSeek) {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => { void push(true); }, 100);
      }
    });

    const interval = setInterval(() => void push(false), syncEnabled ? 4000 : 60_000);
    return () => {
      clearTimeout(debounceTimer);
      clearInterval(interval);
      unsub();
    };
  }, [applyTelemetry, code, hostToken, isHost, mode, relayUrl, syncEnabled]);

  // Execute collaborative / vote-skip commands on the host's live player.
  useEffect(() => {
    const cmd = room?.pendingCommand;
    if (!room || !isHost || !cmd) return;
    if (cmd.seq <= lastCommandSeq.current) return;
    lastCommandSeq.current = cmd.seq;

    if (cmd.type === 'next') {
      useApp.getState().toast(tr(`${cmd.by}: следующий трек`, `${cmd.by}: skipped track`));
      void controller.nextTrack();
    } else if (cmd.type === 'toggle') {
      controller.toggle();
    }
  }, [isHost, room, tr]);

  // Notify all members when friends queue tracks, and auto-enqueue them onto the host's live player.
  useEffect(() => {
    if (!room) return;
    if (queueInitializedCode.current !== room.code) {
      queueInitializedCode.current = room.code;
      seenQueueIds.current = new Set((room.queue ?? []).map((item) => item.id));
      return;
    }
    const fresh = (room.queue ?? []).filter((item) => {
      if (seenQueueIds.current.has(item.id)) return false;
      seenQueueIds.current.add(item.id);
      return (!item.addedById || item.addedById !== memberId) || (sharedWaveEnabled && item.addedBy?.endsWith('· Волна'));
    });
    if (!fresh.length) return;
    for (const item of fresh) {
      const isWaveContrib = !!item.addedBy?.endsWith('· Волна');
      const isOwn = !!item.addedById && item.addedById === memberId;
      if (!isWaveContrib && !isOwn) {
        const who = item.addedBy || tr('Участник', 'Member');
        useApp.getState().toast(tr(`${who} добавил(а) «${item.title}» в очередь комнаты`, `${who} added "${item.title}" to the room queue`));
      }
      if (isHost && (autoEnqueueGuests || (sharedWaveEnabled && isWaveContrib))) {
        const atTop = room.queue[0]?.id === item.id && room.queue.length > 1;
        void resolveRoomTrack(item).then((trackId) => {
          if (trackId && !controller.state.queue.some((e) => e.trackId === trackId)) {
            controller.addToQueue([trackId], atTop);
          }
        }).catch(() => {});
      }
    }
  }, [autoEnqueueGuests, isHost, memberId, room, sharedWaveEnabled, tr]);

  // Guest playback mirror & drift correction + nextTrack & host wave queue mirroring.
  useEffect(() => {
    if (!room || !memberId || isHost || !syncEnabled) return;

    const mergedUpcoming = (() => {
      const list: Array<{ trackId: string | null; title: string; artist: string; source?: string | null; externalId?: string | null; coverUrl?: string | null }> = [];
      const seen = new Set<string>();
      const pushUnique = (item: { trackId?: string | null; title: string; artist: string; source?: string | null; externalId?: string | null; coverUrl?: string | null }) => {
        const k = `${normalizeRoomSearch(item.title)}|${normalizeRoomSearch(item.artist)}`;
        if (!item.title || seen.has(k)) return;
        seen.add(k);
        list.push({
          trackId: item.trackId ?? null,
          title: item.title,
          artist: item.artist,
          source: item.source ?? null,
          externalId: item.externalId ?? null,
          coverUrl: item.coverUrl ?? null,
        });
      };
      for (const qItem of roomQueueAfter(room)) pushUnique(qItem);
      for (const up of room.upcoming ?? []) pushUnique(up);
      if (room.nextTrack?.title) pushUnique(room.nextTrack);
      return list.slice(0, 6);
    })();

    for (const up of mergedUpcoming.slice(0, 2)) {
      prewarmRoomTrack({
        title: up.title,
        artist: up.artist,
        coverUrl: up.coverUrl,
        source: up.source,
        externalId: up.externalId,
      });
    }

    const playback = room.playback;
    if (!playback.trackId && !playback.title) return;
    const key = playingKey(playback);

    const syncGuestUpcomingQueue = async () => {
      for (const item of mergedUpcoming) {
        if (latest.current.membership?.memberId !== memberId) return;
        if (latest.current.room && playingKey(latest.current.room.playback) !== key) return;
        const queued = await resolveRoomTrack(item).catch(() => null);
        if (!queued || latest.current.membership?.memberId !== memberId) return;
        if (latest.current.room && playingKey(latest.current.room.playback) !== key) return;
        if (controller.state.queue.some((entry) => entry.trackId === queued)) continue;
        controller.addToQueue([queued]);
      }
    };

    const snap = controller.state;
    const activeId = snap.queue[snap.index]?.trackId;
    if (activeId && (activeId === playback.trackId || (mirror.current?.key === key && mirror.current.localId === activeId))
      && !snap.error) {
      if (snap.status === 'loading' || snap.status === 'buffering') return;
      const position = targetPosition(playback, clockOffsetMs);
      if (Math.abs(snap.position - position) > 1.2) controller.seek(position);
      if (playback.playing && snap.status !== 'playing') void controller.resume().catch(() => {});
      else if (!playback.playing && snap.status === 'playing') controller.pause();
      if (mergedUpcoming.length > 0 && !resolving.current) {
        void syncGuestUpcomingQueue();
      }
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
      await syncGuestUpcomingQueue();
    }).catch(() => { /* Keep polling when this recording is temporarily unavailable. */ })
      .finally(() => { resolving.current = false; });
  }, [clockOffsetMs, isHost, memberId, room, syncEnabled, tr]);

  // Shared Wave ("Общая волна"): every member contributes shuffled tracks from their own wave into round-robin queue.
  useEffect(() => {
    if (!room || !memberId || !membership) return;
    const activeShared = isHost ? sharedWaveEnabled : !!room.sharedWave;
    if (!activeShared) return;
    if (room.queue.length >= 6) return;
    if (contributingSharedWave.current) return;
    const now = Date.now();
    if (now - lastSharedContributionAt.current < 18_000) return;
    const lastTwo = room.queue.slice(-2);
    if (room.members.length > 1 && lastTwo.length === 2 && lastTwo.every((item) => item.addedById === memberId)) {
      return;
    }

    contributingSharedWave.current = true;
    lastSharedContributionAt.current = now;
    const exclude = new Set<string>();
    if (room.playback.title) {
      exclude.add(`${normalizeRoomSearch(room.playback.title)}|${normalizeRoomSearch(room.playback.artist)}`);
    }
    for (const qItem of room.queue) {
      exclude.add(`${normalizeRoomSearch(qItem.title)}|${normalizeRoomSearch(qItem.artist)}`);
    }

    void (async () => {
      try {
        const batch = await fetchLocalWaveBatch(2, exclude);
        const senderName = room.members.find((x) => x.id === memberId)?.name ?? membership.name ?? room.hostName;
        for (const track of batch) {
          const curRoom = latest.current.room;
          if (!curRoom || (isHost ? !sharedWaveRef.current : !curRoom.sharedWave)) break;
          const next = await roomAddQueue(membership.mode, membership.relayUrl, {
            ...track,
            code: curRoom.code,
            memberId,
            addedBy: `${senderName} · Волна`,
          });
          for (const item of next.queue ?? []) seenQueueIds.current.add(item.id);
          updateRoom(next);
        }
      } catch { /* retry next window */ }
      finally {
        contributingSharedWave.current = false;
      }
    })();
  }, [isHost, memberId, membership, room, sharedWaveEnabled, updateRoom]);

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
    emitLocalReactionBurst(emoji, senderName);
    try {
      const updated = await roomReact(m.mode, m.relayUrl, r.code, emoji, { memberId: m.memberId, from: senderName });
      if (updated) updateRoom(updated);
    } catch { /* non-fatal */ }
  }, [updateRoom]);

  const enqueueToRoom = useCallback(async (track: RoomTrack, opts?: { playNext?: boolean; silentToast?: boolean }) => {
    const m = latest.current.membership;
    const r = latest.current.room;
    if (!m || !r) return false;
    const senderName = r.members.find((x) => x.id === m.memberId)?.name ?? m.name ?? r.hostName;
    try {
      const next = await roomAddQueue(m.mode, m.relayUrl, {
        ...track,
        code: r.code,
        memberId: m.memberId,
        addedBy: senderName,
        ...(opts?.playNext ? { playNext: true } : {}),
      });
      for (const item of next.queue ?? []) seenQueueIds.current.add(item.id);
      updateRoom(next);
      if (!opts?.silentToast) {
        useApp.getState().toast(
          opts?.playNext
            ? tr(`«${track.title}» сыграет следующим в комнате`, `"${track.title}" will play next in the room`)
            : tr(`«${track.title}» добавлен в очередь комнаты`, `"${track.title}" added to room queue`),
        );
      }
      return true;
    } catch (e) {
      useApp.getState().toast((e as Error).message, 'error');
      return false;
    }
  }, [tr, updateRoom]);

  const promoteQueueItem = useCallback(async (itemId: string) => {
    const m = latest.current.membership;
    const r = latest.current.room;
    if (!m || !r) return;
    try {
      updateRoom(await roomPromoteQueueItem(m.mode, m.relayUrl, r.code, itemId, {
        memberId: m.memberId,
        hostToken: m.hostToken || undefined,
      }));
    } catch (e) {
      useApp.getState().toast((e as Error).message, 'error');
    }
  }, [updateRoom]);

  const shuffleQueue = useCallback(async () => {
    const m = latest.current.membership;
    const r = latest.current.room;
    if (!m || !r) return;
    try {
      updateRoom(await roomShuffleQueue(m.mode, m.relayUrl, r.code, {
        memberId: m.memberId,
        hostToken: m.hostToken || undefined,
      }));
      useApp.getState().toast(tr('Очередь комнаты перемешана', 'Room queue shuffled'));
    } catch (e) {
      useApp.getState().toast((e as Error).message, 'error');
    }
  }, [tr, updateRoom]);

  const sendChat = useCallback(async (text: string) => {
    const m = latest.current.membership;
    const r = latest.current.room;
    const clean = text.trim();
    if (!m || !r || !clean) return;
    const senderName = r.members.find((x) => x.id === m.memberId)?.name ?? r.hostName;
    const optId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setRoom((prev) => {
      if (!prev || prev.code !== r.code) return prev;
      return {
        ...prev,
        messages: [...(prev.messages ?? []).slice(-39), { id: optId, from: senderName, memberId: m.memberId, text: clean, at: Date.now() }],
      };
    });
    try {
      const updated = await roomChat(m.mode, m.relayUrl, r.code, clean, { memberId: m.memberId, from: senderName });
      if (updated) updateRoom(updated);
    } catch (e) {
      setRoom((prev) => prev ? { ...prev, messages: (prev.messages ?? []).filter((msg) => msg.id !== optId) } : prev);
      useApp.getState().toast((e as Error).message, 'error');
    }
  }, [updateRoom]);

  const voteSkip = useCallback(async () => {
    const m = latest.current.membership;
    const r = latest.current.room;
    if (!m || !r) return;
    try {
      updateRoom(await roomVoteSkip(m.mode, m.relayUrl, r.code, m.memberId));
    } catch (e) {
      useApp.getState().toast((e as Error).message, 'error');
    }
  }, [updateRoom]);

  const sendCommand = useCallback(async (type: 'next' | 'toggle' | 'play-index', index?: number) => {
    const m = latest.current.membership;
    const r = latest.current.room;
    if (!m || !r) return;
    try {
      const updated = await roomCommand(m.mode, m.relayUrl, r.code, {
        memberId: m.memberId,
        hostToken: m.hostToken || undefined,
        type,
        index,
      });
      if (updated) updateRoom(updated);
    } catch (e) {
      useApp.getState().toast((e as Error).message, 'error');
    }
  }, [updateRoom]);

  const setDjMode = useCallback(async (djMode: ListenRoomDjMode) => {
    const m = latest.current.membership;
    const r = latest.current.room;
    if (!m || !r || !m.hostToken) return;
    try {
      updateRoom(await roomSetDjMode(m.mode, m.relayUrl, r.code, m.hostToken, djMode));
    } catch (e) {
      useApp.getState().toast((e as Error).message, 'error');
    }
  }, [updateRoom]);

  const toggleSharedWave = useCallback(async () => {
    const m = latest.current.membership;
    const r = latest.current.room;
    if (!m || !r || !m.hostToken) return;
    const nextEnabled = !sharedWaveRef.current;
    sharedWaveRef.current = nextEnabled;
    setSharedWaveEnabled(nextEnabled);
    lastSharedContributionAt.current = 0;

    if (nextEnabled) {
      if (r.djMode !== 'round-robin') {
        try {
          updateRoom(await roomSetDjMode(m.mode, m.relayUrl, r.code, m.hostToken, 'round-robin'));
        } catch { /* ignore */ }
      }
      const snap = controller.state;
      if (!snap.queue[snap.index]) {
        const batch = await fetchLocalWaveBatch(3);
        const ids: string[] = [];
        for (const item of batch) {
          const resolved = await resolveRoomTrack(item).catch(() => null);
          if (resolved) ids.push(resolved);
        }
        if (ids.length > 0) {
          await controller.unlockAudio().catch(() => {});
          await controller.playTracks(ids, 0, { type: 'library', label: tr('Общая волна', 'Shared Wave') });
        }
      }
      useApp.getState().toast(
        tr('Общая волна включена — миксуются волны всех участников', 'Shared Wave on — blending everyone’s waves'),
        'success',
      );
    } else {
      useApp.getState().toast(tr('Общая волна выключена', 'Shared Wave paused'));
    }
    await hostPushRef.current();
  }, [tr, updateRoom]);

  const transferHost = useCallback(async (targetMemberId: string) => {
    const m = latest.current.membership;
    const r = latest.current.room;
    if (!m || !r || !m.hostToken) return;
    try {
      const next = await roomTransferHost(m.mode, m.relayUrl, r.code, m.hostToken, targetMemberId);
      setMembership((old) => old ? { ...old, hostToken: '' } : null);
      updateRoom(next);
      useApp.getState().toast(tr('Права хоста переданы', 'Host privileges transferred'), 'success');
    } catch (e) {
      useApp.getState().toast((e as Error).message, 'error');
    }
  }, [tr, updateRoom]);

  return <RoomContext.Provider value={{
    room,
    membership,
    reconnecting,
    realtime,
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
    sendChat,
    voteSkip,
    sendCommand,
    setDjMode,
    transferHost,
    enqueueToRoom,
    promoteQueueItem,
    shuffleQueue,
    sharedWave: isHost ? sharedWaveEnabled : !!room?.sharedWave,
    setSharedWave: setSharedWaveEnabled,
    toggleSharedWave,
  }}>{children}</RoomContext.Provider>;
}
