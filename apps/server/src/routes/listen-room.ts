import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';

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
  createdAt: number;
  members: ListenRoomMember[];
  queue: ListenRoomQueueItem[];
  reactions?: ListenRoomReaction[];
  nextTrack?: ListenRoomNextTrack | null;
  playback: ListenRoomPlayback;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MEMBER_STALE_MS = 45 * 1000;
const REACTION_TTL_MS = 15 * 1000;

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

export function registerListenRoomRoutes(app: FastifyInstance, { events }: Services): void {
  let room: ListenRoom | null = null;
  let hostToken: string | null = null;

  const prune = (now = Date.now()) => {
    if (!room) return;
    if (Array.isArray(room.reactions)) {
      room.reactions = room.reactions.filter((r) => now - r.at <= REACTION_TTL_MS).slice(-12);
    }
    if (room.members.length > 1) {
      room.members = room.members.filter((m, i) => i === 0 || !m.lastSeen || now - m.lastSeen <= MEMBER_STALE_MS);
    }
  };

  const touchMember = (memberId?: string, now = Date.now()) => {
    if (!room || !memberId) return;
    const member = room.members.find((m) => m.id === memberId);
    if (member) member.lastSeen = now;
  };

  app.get<{ Querystring: { memberId?: string } }>('/api/room', async (request) => {
    const now = Date.now();
    if (!room) return { room: null };
    touchMember(request.query?.memberId, now);
    prune(now);
    return { room, serverNow: Date.now() };
  });

  app.post<{ Body: { hostName?: string } }>('/api/room/create', async (request, reply) => {
    if (room) return reply.code(409).send({ error: 'На этом сервере уже открыта комната. Войдите по её коду.' });
    const hostName = cleanName(request.body?.hostName, 'Хост');
    const hostId = randomUUID();
    hostToken = randomUUID();
    const now = Date.now();
    room = {
      code: makeRoomCode(),
      hostName,
      open: true,
      createdAt: now,
      members: [{ id: hostId, name: hostName, joinedAt: now, lastSeen: now }],
      queue: [],
      reactions: [],
      nextTrack: null,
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
    room.open = request.body?.open === true;
    events.emit({ type: 'room', code: room.code });
    return { room, serverNow: Date.now() };
  });

  app.post<{ Body: { code?: string; memberId?: string; trackId?: string; title?: string; artist?: string; coverUrl?: string | null; source?: string; externalId?: string; addedBy?: string } }>(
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
      room.queue = [...room.queue.slice(-99), item];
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
      room.reactions = [...(room.reactions ?? []).slice(-11), { id: randomUUID(), emoji, from, at: now }];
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
      touchMember(room.members[0]?.id, now);
      prune(now);
      room.playback = {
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
      if (request.body?.nextTrack !== undefined) {
        room.nextTrack = sanitizeNext(request.body.nextTrack);
      }
      events.emit({ type: 'room', code: room.code });
      return { ok: true, room, serverNow: Date.now() };
    },
  );

  app.post<{ Body: { code?: string; memberId?: string } }>('/api/room/leave', async (request) => {
    if (!room || room.code !== request.body?.code) return { room: null, serverNow: Date.now() };
    const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : '';
    const code = room.code;
    if (!memberId || room.members[0]?.id === memberId) return { room, serverNow: Date.now() };
    room.members = room.members.filter((m) => m.id !== memberId);
    events.emit({ type: 'room', code });
    return { room, serverNow: Date.now() };
  });

  app.post<{ Body: { code?: string; hostToken?: string } }>('/api/room/close', async (request, reply) => {
    const code = request.body?.code;
    if (!room || room.code !== code) return { ok: true, serverNow: Date.now() };
    if (request.body?.hostToken !== hostToken) return reply.code(403).send({ error: 'Только хост может закрыть комнату' });
    room = null;
    hostToken = null;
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
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return reply.code(400).send({ error: 'Некорректный URL Relay-сервера' });
      }
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if ((parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) || parsed.username || parsed.password) {
        return reply.code(400).send({ error: 'Relay-сервер должен использовать HTTPS' });
      }
      if (!/^\/room(?:\/[A-Za-z0-9_-]+){0,4}(?:\?memberId=[A-Za-z0-9_-]{1,80})?$/.test(relPath)) {
        return reply.code(400).send({ error: 'Некорректный путь Relay API' });
      }
      try {
        const upstream = await fetch(`${parsed.origin}${relPath}`, {
          method,
          headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
          body: method === 'POST' && request.body?.body !== undefined ? JSON.stringify(request.body.body) : undefined,
          signal: AbortSignal.timeout(10000),
        });
        const data = await upstream.json().catch(() => ({}));
        return reply.code(upstream.status).send(data);
      } catch (e) {
        return reply.code(502).send({ error: `Relay недоступен: ${(e as Error).message}` });
      }
    },
  );
}
