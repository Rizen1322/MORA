import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';
import { networkFetch } from '../rust-network.ts';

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
  open: boolean;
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

interface NodeWs {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(event: 'open' | 'message' | 'close' | 'error', handler: (ev: { data?: unknown }) => void): void;
}
type NodeWsCtor = new (url: string) => NodeWs;

interface RelaySocketEntry {
  ws: NodeWs;
  wsWrite: boolean;
}

const activeRelaySockets = new Map<string, RelaySocketEntry>();
const WS_FAST_PATH_RE = /^\/room\/([A-Z0-9]{4,10})\/(react|chat|sync|command)$/i;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MEMBER_STALE_MS = 45 * 1000;
const HOST_STALE_MS = 60 * 1000;
const REACTION_TTL_MS = 15 * 1000;
const DJ_MODES = new Set<ListenRoomDjMode>(['host', 'collaborative', 'round-robin']);

function makeRoomCode(): string {
  const bytes = randomBytes(6);
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

function cleanName(raw: unknown, fallback: string, limit = 48): string {
  const value = typeof raw === 'string' ? raw.trim().slice(0, limit) : '';
  return value || fallback;
}

function cleanCover(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 400);
  if (!trimmed) return null;
  return /^(?:https?:\/\/|\/api\/)/i.test(trimmed) ? trimmed : null;
}

function sanitizeNext(raw: unknown): ListenRoomNextTrack | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const title = cleanName(r.title, '', 160);
  if (!title) return null;
  return {
    title,
    artist: cleanName(r.artist, '', 160),
    album: cleanName(r.album, '', 160),
    coverUrl: cleanCover(r.coverUrl),
    duration: Number.isFinite(r.duration) ? Math.max(0, Number(r.duration)) : null,
    source: typeof r.source === 'string' ? r.source.slice(0, 32) : null,
    externalId: typeof r.externalId === 'string' ? r.externalId.slice(0, 128) : null,
  };
}

function sanitizeUpcoming(raw: unknown): ListenRoomNextTrack[] {
  if (!Array.isArray(raw)) return [];
  const out: ListenRoomNextTrack[] = [];
  for (const entry of raw.slice(0, 8)) {
    const clean = sanitizeNext(entry);
    if (clean) out.push(clean);
  }
  return out;
}

async function relayFetch(url: string, init: RequestInit): Promise<Response> {
  const attempt = async (fn: typeof fetch) =>
    fn(url, { ...init, signal: AbortSignal.timeout(6000) });

  try {
    return await attempt(networkFetch);
  } catch {
    try {
      return await attempt(fetch);
    } catch {
      await new Promise((r) => setTimeout(r, 250));
      return attempt(fetch);
    }
  }
}

function trackKeyOf(pb: Pick<ListenRoomPlayback, 'trackId' | 'title' | 'artist'>): string {
  return `${pb.trackId || ''}|${pb.title || ''}|${pb.artist || ''}`;
}

function interleaveRoundRobin(queue: ListenRoomQueueItem[]): ListenRoomQueueItem[] {
  if (queue.length <= 2) return queue;
  const order: string[] = [];
  const buckets = new Map<string, ListenRoomQueueItem[]>();
  for (const item of queue) {
    const owner = item.addedById || item.addedBy || 'host';
    let list = buckets.get(owner);
    if (!list) {
      list = [];
      buckets.set(owner, list);
      order.push(owner);
    }
    list.push(item);
  }
  const out: ListenRoomQueueItem[] = [];
  let added = true;
  while (added) {
    added = false;
    for (const owner of order) {
      const list = buckets.get(owner);
      if (list && list.length > 0) {
        out.push(list.shift()!);
        added = true;
      }
    }
  }
  return out;
}

function parseRelayUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if ((parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) || parsed.username || parsed.password) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function registerListenRoomRoutes(app: FastifyInstance, { events }: Services): void {
  let room: ListenRoom | null = null;
  let hostToken: string | null = null;
  let pendingHostClaimId: string | null = null;

  const promoteHost = (target: ListenRoomMember) => {
    if (!room) return;
    room.members = [target, ...room.members.filter((m) => m.id !== target.id)];
    room.hostName = target.name;
    hostToken = randomUUID();
    pendingHostClaimId = target.id;
  };

  const setMembers = (members: ListenRoomMember[]) => {
    if (!room) return;
    room.members = members;
    if (room.skipVotes?.voters.length) {
      const active = new Set(members.map(m => m.id));
      room.skipVotes.voters = room.skipVotes.voters.filter(id => active.has(id));
    }
  };

  const prune = (now = Date.now()) => {
    if (!room) return;
    if (Array.isArray(room.reactions)) {
      room.reactions = room.reactions.filter((r) => now - r.at <= REACTION_TTL_MS).slice(-40);
    }
    if (room.members.length > 1) {
      const host = room.members[0];
      const hostStale = host?.lastSeen && now - host.lastSeen > HOST_STALE_MS;
      const activeGuests = room.members.slice(1).filter((m) => !m.lastSeen || now - m.lastSeen <= MEMBER_STALE_MS);
      if (hostStale && activeGuests.length > 0) {
        setMembers(activeGuests);
        room.hostName = activeGuests[0].name;
        hostToken = randomUUID();
        pendingHostClaimId = activeGuests[0].id;
        events.emit({ type: 'room', code: room.code });
      } else if (activeGuests.length + 1 !== room.members.length) {
        setMembers([host, ...activeGuests]);
      }
    }
  };

  const touchMember = (memberId?: string, now = Date.now()) => {
    if (!room || !memberId) return;
    const member = room.members.find((m) => m.id === memberId);
    if (member) member.lastSeen = now;
  };

  const claimPayloadFor = (memberId?: string) =>
    memberId && memberId === pendingHostClaimId && room?.members[0]?.id === memberId && hostToken
      ? { claimedHostToken: hostToken }
      : {};

  app.get<{ Querystring: { memberId?: string } }>('/api/room', async (request) => {
    const now = Date.now();
    if (!room) return { room: null };
    touchMember(request.query?.memberId, now);
    prune(now);
    return { room, serverNow: Date.now(), ...claimPayloadFor(request.query?.memberId) };
  });

  /**
   * Same-origin SSE stream bridging either local LAN room events OR a remote
   * Cloudflare Durable Object WebSocket without loosening WebView CSP (`connect-src 'self'`).
   */
  app.get<{ Querystring: { mode?: string; code?: string; memberId?: string; relayUrl?: string } }>(
    '/api/room/events',
    async (request, reply) => {
      const mode = request.query?.mode === 'local' ? 'local' : 'relay';
      const code = typeof request.query?.code === 'string' ? request.query.code.trim().toUpperCase() : '';
      const memberId = typeof request.query?.memberId === 'string' ? request.query.memberId.trim() : '';

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const writeEvent = (event: string, data: unknown) => {
        if (raw.destroyed) return;
        try {
          const payload = typeof data === 'string' ? data : JSON.stringify(data);
          raw.write(event === 'message' ? `data: ${payload}\n\n` : `event: ${event}\ndata: ${payload}\n\n`);
        } catch { /* socket closed */ }
      };

      if (mode === 'local') {
        const pushLocal = () => {
          if (!room || (code && room.code !== code)) return;
          writeEvent('message', { type: 'room', room, serverNow: Date.now(), ...claimPayloadFor(memberId) });
        };
        pushLocal();
        const unsub = events.on((ev) => {
          if (ev.type === 'room') pushLocal();
        });
        const keepalive = setInterval(() => {
          if (!raw.destroyed) {
            try { raw.write(': ping\n\n'); } catch { /* ignore */ }
          }
        }, 25_000);
        request.raw.on('close', () => {
          clearInterval(keepalive);
          unsub();
        });
        return;
      }

      const parsed = parseRelayUrl(typeof request.query?.relayUrl === 'string' ? request.query.relayUrl : '');
      const WsCtor = (globalThis as unknown as { WebSocket?: NodeWsCtor }).WebSocket;
      if (!parsed || !/^[A-Z0-9]{4,10}$/i.test(code) || !WsCtor) {
        writeEvent('fallback', { reason: 'unsupported' });
        raw.end();
        return;
      }

      const wsOrigin = parsed.origin.replace(/^http/i, 'ws');
      const socketKey = `${parsed.origin}|${code}`;
      const qs = memberId ? `?memberId=${encodeURIComponent(memberId)}` : '';
      let ws: NodeWs | null = null;
      let pingTimer: ReturnType<typeof setInterval> | undefined;
      let closed = false;
      const entry: RelaySocketEntry = { ws: null as unknown as NodeWs, wsWrite: false };

      const teardown = () => {
        if (closed) return;
        closed = true;
        if (pingTimer) clearInterval(pingTimer);
        if (activeRelaySockets.get(socketKey) === entry) {
          activeRelaySockets.delete(socketKey);
        }
        try { ws?.close(1000, 'SSE closed'); } catch { /* ignore */ }
        if (!raw.destroyed) {
          try { raw.end(); } catch { /* ignore */ }
        }
      };

      const sendPing = () => {
        if (ws && ws.readyState === 1) {
          try { ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); } catch { /* ignore */ }
        }
      };

      try {
        ws = new WsCtor(`${wsOrigin}/room/${encodeURIComponent(code)}/ws${qs}`);
        entry.ws = ws;
        activeRelaySockets.set(socketKey, entry);
        ws.addEventListener('open', () => {
          sendPing();
          pingTimer = setInterval(sendPing, 10_000);
        });
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data !== 'string') return;
          try {
            const parsedMsg = JSON.parse(ev.data) as {
              type?: string;
              t?: number;
              serverNow?: number;
              caps?: string[];
            };
            if (Array.isArray(parsedMsg?.caps) && parsedMsg.caps.includes('ws-write')) {
              entry.wsWrite = true;
            }
            if (parsedMsg?.type === 'pong') {
              const rttMs = typeof parsedMsg.t === 'number' && Number.isFinite(parsedMsg.t)
                ? Math.max(0, Date.now() - parsedMsg.t)
                : undefined;
              writeEvent('message', {
                type: 'pong',
                ...(rttMs !== undefined ? { rttMs } : {}),
                serverNow: parsedMsg.serverNow,
              });
              return;
            }
          } catch { /* forward raw string if non-JSON */ }
          writeEvent('message', ev.data);
        });
        ws.addEventListener('error', () => {
          writeEvent('fallback', { reason: 'ws-error' });
          teardown();
        });
        ws.addEventListener('close', () => {
          writeEvent('fallback', { reason: 'ws-close' });
          teardown();
        });
      } catch {
        writeEvent('fallback', { reason: 'ws-init' });
        teardown();
      }

      request.raw.on('close', teardown);
    },
  );

  app.post<{ Body: { hostName?: string } }>('/api/room/create', async (request, reply) => {
    if (room) return reply.code(409).send({ error: 'На этом сервере уже открыта комната. Войдите по её коду.' });
    const hostName = cleanName(request.body?.hostName, 'Хост');
    const hostId = randomUUID();
    hostToken = randomUUID();
    pendingHostClaimId = null;
    const now = Date.now();
    room = {
      code: makeRoomCode(),
      hostName,
      open: true,
      djMode: 'host',
      createdAt: now,
      members: [{ id: hostId, name: hostName, joinedAt: now, lastSeen: now }],
      queue: [],
      reactions: [],
      messages: [],
      skipVotes: { trackKey: '||', voters: [] },
      pendingCommand: null,
      nextTrack: null,
      upcoming: [],
      sharedWave: false,
      playback: { trackId: null, title: '', artist: '', album: '', coverUrl: null, duration: null, speed: 1, contextLabel: null, source: null, externalId: null, playing: false, positionSec: 0, updatedAt: now },
    };
    events.emit({ type: 'room', code: room.code });
    return { room, memberId: hostId, hostToken, serverNow: Date.now() };
  });

  app.post<{ Body: { code?: string; name?: string } }>('/api/room/join', async (request, reply) => {
    const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
    if (!room || !code || room.code !== code) {
      return reply.code(404).send({ error: 'Комната не найдена' });
    }
    if (!room.open) {
      return reply.code(403).send({ error: 'Комната закрыта для новых участников' });
    }
    const now = Date.now();
    prune(now);
    const name = cleanName(request.body?.name, `Гость ${room.members.length + 1}`);
    const memberId = randomUUID();
    room.members.push({ id: memberId, name, joinedAt: now, lastSeen: now });
    events.emit({ type: 'room', code: room.code });
    return { room, memberId, serverNow: Date.now() };
  });

  app.post<{ Body: { code?: string; hostToken?: string; open?: boolean } }>('/api/room/status', async (request, reply) => {
    if (!room || room.code !== request.body?.code) return reply.code(404).send({ error: 'Комната не найдена' });
    if (request.body?.hostToken !== hostToken) return reply.code(403).send({ error: 'Только хост может менять доступ' });
    pendingHostClaimId = null;
    room.open = request.body?.open === true;
    events.emit({ type: 'room', code: room.code });
    return { room, serverNow: Date.now() };
  });

  app.post<{ Body: { code?: string; hostToken?: string; djMode?: string } }>(
    '/api/room/dj-mode',
    async (request, reply) => {
      if (!room || room.code !== request.body?.code) return reply.code(404).send({ error: 'Комната не найдена' });
      if (request.body?.hostToken !== hostToken) return reply.code(403).send({ error: 'Только хост может менять режим DJ' });
      pendingHostClaimId = null;
      const mode = DJ_MODES.has(request.body?.djMode as ListenRoomDjMode) ? (request.body!.djMode as ListenRoomDjMode) : 'host';
      room.djMode = mode;
      if (mode === 'round-robin') room.queue = interleaveRoundRobin(room.queue);
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string; hostToken?: string; type?: string; index?: number } }>(
    '/api/room/command',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) return reply.code(404).send({ error: 'Комната не найдена' });
      const isHost = !!hostToken && request.body?.hostToken === hostToken;
      const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : '';
      const member = room.members.find((m) => m.id === memberId);
      if (!isHost && (!member || room.djMode !== 'collaborative')) {
        return reply.code(403).send({ error: 'Управление доступно хосту или в совместном режиме DJ' });
      }
      const type = request.body?.type === 'toggle' || request.body?.type === 'play-index' ? request.body.type : 'next';
      const by = isHost ? room.hostName : (member?.name ?? 'Участник');
      touchMember(memberId, Date.now());
      room.pendingCommand = {
        seq: (room.pendingCommand?.seq ?? 0) + 1,
        type,
        ...(type === 'play-index' && Number.isFinite(request.body?.index) ? { index: Math.max(0, Number(request.body!.index)) } : {}),
        by,
        at: Date.now(),
      };
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string } }>(
    '/api/room/vote-skip',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) return reply.code(404).send({ error: 'Комната не найдена' });
      const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : '';
      if (!memberId || !room.members.some((m) => m.id === memberId)) {
        return reply.code(403).send({ error: 'Участник не найден' });
      }
      const now = Date.now();
      touchMember(memberId, now);
      prune(now);
      const currentKey = trackKeyOf(room.playback);
      if (!room.skipVotes || room.skipVotes.trackKey !== currentKey) {
        room.skipVotes = { trackKey: currentKey, voters: [] };
      }
      if (!room.skipVotes.voters.includes(memberId)) {
        room.skipVotes.voters = [...room.skipVotes.voters, memberId];
      }
      const threshold = room.members.length <= 2 ? 1 : Math.ceil(room.members.length / 2);
      if (room.skipVotes.voters.length >= threshold) {
        room.skipVotes = { trackKey: currentKey, voters: [] };
        room.pendingCommand = {
          seq: (room.pendingCommand?.seq ?? 0) + 1,
          type: 'next',
          by: 'Голосование',
          at: now,
        };
      }
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string; from?: string; text?: string } }>(
    '/api/room/chat',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) return reply.code(404).send({ error: 'Комната не найдена' });
      const text = cleanName(request.body?.text, '', 240);
      if (!text) return reply.code(400).send({ error: 'Пустое сообщение' });
      const now = Date.now();
      const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : null;
      const member = memberId ? room.members.find((m) => m.id === memberId) : null;
      const from = member?.name || cleanName(request.body?.from, room.hostName, 32);
      touchMember(memberId ?? undefined, now);
      room.messages = [...(room.messages ?? []).slice(-39), { id: randomUUID(), from, memberId, text, at: now }];
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; hostToken?: string; targetMemberId?: string } }>(
    '/api/room/transfer-host',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) return reply.code(404).send({ error: 'Комната не найдена' });
      if (request.body?.hostToken !== hostToken) return reply.code(403).send({ error: 'Только хост может передать права' });
      const target = room.members.find((m) => m.id === request.body?.targetMemberId);
      if (!target) return reply.code(404).send({ error: 'Участник не найден' });
      promoteHost(target);
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string; trackId?: string; title?: string; artist?: string; coverUrl?: string | null; source?: string; externalId?: string; addedBy?: string; playNext?: boolean } }>(
    '/api/room/queue',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) {
        return reply.code(404).send({ error: 'Комната не найдена' });
      }
      const trackId = typeof request.body?.trackId === 'string' ? request.body.trackId.trim() : '';
      if (!trackId) {
        return reply.code(400).send({ error: 'Укажите trackId' });
      }
      const now = Date.now();
      touchMember(request.body?.memberId, now);
      const item: ListenRoomQueueItem = {
        id: randomUUID(),
        trackId,
        title: cleanName(request.body?.title, trackId, 160),
        artist: cleanName(request.body?.artist, 'Неизвестный исполнитель', 160),
        coverUrl: cleanCover(request.body?.coverUrl),
        source: typeof request.body?.source === 'string' ? request.body.source : null,
        externalId: typeof request.body?.externalId === 'string' ? request.body.externalId : null,
        addedBy: cleanName(request.body?.addedBy, room.hostName),
        addedById: typeof request.body?.memberId === 'string' ? request.body.memberId : null,
        addedAt: now,
      };
      if (request.body?.playNext === true) {
        room.queue = [item, ...room.queue.slice(0, 99)];
      } else {
        const nextQueue = [...room.queue.slice(-99), item];
        room.queue = room.djMode === 'round-robin' ? interleaveRoundRobin(nextQueue) : nextQueue;
      }
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string; hostToken?: string; itemId?: string } }>(
    '/api/room/queue/promote',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) return reply.code(404).send({ error: 'Комната не найдена' });
      const isHost = !!hostToken && request.body?.hostToken === hostToken;
      const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : '';
      const isMember = !!memberId && room.members.some((m) => m.id === memberId);
      if (!isHost && !(room.djMode === 'collaborative' && isMember)) {
        return reply.code(403).send({ error: 'Только хост или общий DJ может менять порядок очереди' });
      }
      const itemId = typeof request.body?.itemId === 'string' ? request.body.itemId : '';
      const idx = room.queue.findIndex((q) => q.id === itemId);
      if (idx > 0) {
        const [item] = room.queue.splice(idx, 1);
        room.queue = [item, ...room.queue];
        events.emit({ type: 'room', code: room.code });
      }
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string; hostToken?: string } }>(
    '/api/room/queue/shuffle',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) return reply.code(404).send({ error: 'Комната не найдена' });
      const isHost = !!hostToken && request.body?.hostToken === hostToken;
      const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : '';
      const isMember = !!memberId && room.members.some((m) => m.id === memberId);
      if (!isHost && !(room.djMode === 'collaborative' && isMember)) {
        return reply.code(403).send({ error: 'Только хост или общий DJ может перемешивать очередь' });
      }
      const copy = [...room.queue];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      room.queue = copy;
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string; hostToken?: string; itemId?: string } }>(
    '/api/room/queue/remove',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) return reply.code(404).send({ error: 'Комната не найдена' });
      const itemId = typeof request.body?.itemId === 'string' ? request.body.itemId : '';
      const target = room.queue.find((q) => q.id === itemId);
      if (!target) return { room, serverNow: Date.now() };
      const isHost = !!hostToken && request.body?.hostToken === hostToken;
      const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : '';
      if (!isHost && (!memberId || (target.addedById && target.addedById !== memberId))) {
        return reply.code(403).send({ error: 'Можно удалить только свой трек или быть хостом' });
      }
      room.queue = room.queue.filter((q) => q.id !== itemId);
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; hostToken?: string } }>(
    '/api/room/queue/clear',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) return reply.code(404).send({ error: 'Комната не найдена' });
      if (request.body?.hostToken !== hostToken) return reply.code(403).send({ error: 'Только хост может очистить очередь' });
      room.queue = [];
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string; from?: string; emoji?: string } }>(
    '/api/room/react',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) return reply.code(404).send({ error: 'Комната не найдена' });
      const emoji = cleanName(request.body?.emoji, '', 12);
      if (!emoji) return reply.code(400).send({ error: 'Укажите реакцию' });
      const now = Date.now();
      const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : '';
      const member = room.members.find((m) => m.id === memberId);
      const from = member?.name || cleanName(request.body?.from, room.hostName, 32);
      touchMember(memberId, now);
      prune(now);
      room.reactions = [...(room.reactions ?? []).slice(-39), { id: randomUUID(), emoji, from, at: now }];
      events.emit({ type: 'room', code: room.code });
      return { room, serverNow: Date.now() };
    },
  );

  app.post<{
    Body: {
      code?: string;
      hostToken?: string;
      trackId?: string | null;
      title?: string;
      artist?: string;
      album?: string;
      coverUrl?: string | null;
      duration?: number | null;
      speed?: number;
      contextLabel?: string | null;
      source?: string;
      externalId?: string;
      playing?: boolean;
      positionSec?: number;
      nextTrack?: unknown;
      upcoming?: unknown;
      sharedWave?: boolean;
    };
  }>(
    '/api/room/sync',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) {
        return reply.code(404).send({ error: 'Комната не найдена' });
      }
      if (request.body?.hostToken !== hostToken) return reply.code(403).send({ error: 'Только хост может синхронизировать позицию' });
      const now = Date.now();
      pendingHostClaimId = null;
      touchMember(room.members[0]?.id, now);
      prune(now);
      const nextPlayback: ListenRoomPlayback = {
        trackId: typeof request.body?.trackId === 'string' && request.body.trackId ? request.body.trackId : null,
        title: typeof request.body?.title === 'string' ? request.body.title.slice(0, 160) : '',
        artist: typeof request.body?.artist === 'string' ? request.body.artist.slice(0, 160) : '',
        album: typeof request.body?.album === 'string' ? request.body.album.slice(0, 160) : '',
        coverUrl: cleanCover(request.body?.coverUrl),
        duration: Number.isFinite(request.body?.duration) ? Math.max(0, Number(request.body?.duration)) : null,
        speed: Number.isFinite(request.body?.speed) ? Math.min(2, Math.max(0.5, Number(request.body?.speed))) : 1,
        contextLabel: cleanName(request.body?.contextLabel, '', 64) || null,
        source: typeof request.body?.source === 'string' ? request.body.source : null,
        externalId: typeof request.body?.externalId === 'string' ? request.body.externalId : null,
        playing: request.body?.playing === true,
        positionSec: Number.isFinite(request.body?.positionSec) ? Math.max(0, Number(request.body?.positionSec)) : 0,
        updatedAt: now,
      };
      if (trackKeyOf(nextPlayback) !== trackKeyOf(room.playback)) {
        room.skipVotes = { trackKey: trackKeyOf(nextPlayback), voters: [] };
      }
      room.playback = nextPlayback;
      if (request.body?.nextTrack !== undefined) {
        room.nextTrack = sanitizeNext(request.body.nextTrack);
      }
      if (request.body?.upcoming !== undefined) {
        room.upcoming = sanitizeUpcoming(request.body.upcoming);
      }
      if (typeof request.body?.sharedWave === 'boolean') {
        room.sharedWave = request.body.sharedWave;
      }
      events.emit({ type: 'room', code: room.code });
      return { ok: true, room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string; transfer?: boolean } }>('/api/room/leave', async (request) => {
    if (!room || room.code !== request.body?.code) return { room: null, serverNow: Date.now() };
    const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : '';
    const code = room.code;
    if (!memberId) return { room, serverNow: Date.now() };
    if (room.members[0]?.id === memberId) {
      if (request.body?.transfer === true && room.members.length > 1) {
        const remaining = room.members.filter((m) => m.id !== memberId);
        promoteHost(remaining[0]);
        setMembers(remaining);
        events.emit({ type: 'room', code });
        return { room: null, serverNow: Date.now() };
      }
      return { room, serverNow: Date.now() };
    }
    setMembers(room.members.filter((m) => m.id !== memberId));
    events.emit({ type: 'room', code });
    return { room, serverNow: Date.now() };
  });

  app.post<{ Body: { code?: string; hostToken?: string } }>('/api/room/close', async (request, reply) => {
    const code = request.body?.code;
    if (!room || room.code !== code) return { ok: true, serverNow: Date.now() };
    if (request.body?.hostToken !== hostToken) return reply.code(403).send({ error: 'Только хост может закрыть комнату' });
    room = null;
    hostToken = null;
    pendingHostClaimId = null;
    events.emit({ type: 'room', code });
    return { ok: true, serverNow: Date.now() };
  });

  app.post<{ Body: { relayUrl?: string; path?: string; method?: string; body?: unknown } }>(
    '/api/room/relay',
    async (request, reply) => {
      const rawUrl = typeof request.body?.relayUrl === 'string' ? request.body.relayUrl.trim() : '';
      const relPath = typeof request.body?.path === 'string' ? request.body.path.trim() : '';
      const method = request.body?.method === 'POST' ? 'POST' : request.body?.method === 'GET' ? 'GET' : null;
      if (!method) return reply.code(400).send({ error: 'Некорректный HTTP-метод' });
      const parsed = parseRelayUrl(rawUrl);
      if (!parsed) {
        return reply.code(400).send({ error: 'Relay-сервер должен использовать корректный HTTPS URL' });
      }
      if (!/^\/room(?:\/[A-Za-z0-9_-]+){0,4}(?:\?memberId=[A-Za-z0-9_-]{1,80})?$/.test(relPath)) {
        return reply.code(400).send({ error: 'Некорректный путь Relay API' });
      }
      if (method === 'POST') {
        const fastMatch = relPath.match(WS_FAST_PATH_RE);
        if (fastMatch) {
          const [, code, action] = fastMatch;
          const sock = activeRelaySockets.get(`${parsed.origin}|${code.toUpperCase()}`);
          if (sock?.wsWrite && sock.ws.readyState === 1) {
            try {
              sock.ws.send(JSON.stringify({ type: action.toLowerCase(), body: request.body?.body ?? {} }));
              return { ok: true, fastPath: true, serverNow: Date.now() };
            } catch { /* fall back to HTTP below */ }
          }
        }
      }
      try {
        const upstream = await relayFetch(`${parsed.origin}${relPath}`, {
          method,
          headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
          body: method === 'POST' && request.body?.body !== undefined ? JSON.stringify(request.body.body) : undefined,
        });
        const text = await upstream.text();
        let data: unknown;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          return upstream.ok
            ? reply.code(502).send({ error: 'Relay-сервер вернул некорректный ответ (не JSON)' })
            : reply.code(upstream.status).send({ error: `Relay вернул ошибку (${upstream.status})` });
        }
        return reply.code(upstream.status).send(data ?? {});
      } catch (e) {
        return reply.code(502).send({ error: `Relay недоступен: ${(e as Error).message}` });
      }
    },
  );
}
