import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';

export interface ListenRoomMember {
  id: string;
  name: string;
  joinedAt: number;
}

export interface ListenRoomQueueItem {
  id: string;
  trackId: string;
  title: string;
  artist: string;
  addedBy: string;
  addedAt: number;
}

export interface ListenRoomPlayback {
  trackId: string | null;
  title: string;
  artist: string;
  playing: boolean;
  positionSec: number;
  updatedAt: number;
}

export interface ListenRoom {
  code: string;
  hostName: string;
  createdAt: number;
  members: ListenRoomMember[];
  queue: ListenRoomQueueItem[];
  playback: ListenRoomPlayback;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeRoomCode(): string {
  const bytes = randomBytes(6);
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

function cleanName(raw: unknown, fallback: string): string {
  const value = typeof raw === 'string' ? raw.trim().slice(0, 48) : '';
  return value || fallback;
}

export function registerListenRoomRoutes(app: FastifyInstance, { events }: Services): void {
  let room: ListenRoom | null = null;

  app.get('/api/room', async () => ({ room }));

  app.post<{ Body: { hostName?: string } }>('/api/room/create', async (request) => {
    const hostName = cleanName(request.body?.hostName, 'Хост');
    const hostId = randomUUID();
    const now = Date.now();
    room = {
      code: makeRoomCode(),
      hostName,
      createdAt: now,
      members: [{ id: hostId, name: hostName, joinedAt: now }],
      queue: [],
      playback: { trackId: null, title: '', artist: '', playing: false, positionSec: 0, updatedAt: now },
    };
    events.emit({ type: 'room', code: room.code });
    return { room, memberId: hostId };
  });

  app.post<{ Body: { code?: string; name?: string } }>('/api/room/join', async (request, reply) => {
    const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
    if (!room || !code || room.code !== code) {
      return reply.code(404).send({ error: 'Комната не найдена' });
    }
    const name = cleanName(request.body?.name, `Гость ${room.members.length + 1}`);
    const memberId = randomUUID();
    room.members.push({ id: memberId, name, joinedAt: Date.now() });
    events.emit({ type: 'room', code: room.code });
    return { room, memberId };
  });

  app.post<{ Body: { code?: string; trackId?: string; title?: string; artist?: string; addedBy?: string } }>(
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
      const item: ListenRoomQueueItem = {
        id: randomUUID(),
        trackId,
        title: cleanName(request.body?.title, trackId),
        artist: cleanName(request.body?.artist, 'Неизвестный исполнитель'),
        addedBy: cleanName(request.body?.addedBy, room.hostName),
        addedAt: Date.now(),
      };
      room.queue = [...room.queue.slice(-99), item];
      events.emit({ type: 'room', code: room.code });
      return { room };
    },
  );

  app.post<{ Body: { code?: string; trackId?: string | null; title?: string; artist?: string; playing?: boolean; positionSec?: number } }>(
    '/api/room/sync',
    async (request, reply) => {
      const code = typeof request.body?.code === 'string' ? request.body.code.trim().toUpperCase() : '';
      if (!room || room.code !== code) {
        return reply.code(404).send({ error: 'Комната не найдена' });
      }
      room.playback = {
        trackId: typeof request.body?.trackId === 'string' && request.body.trackId ? request.body.trackId : null,
        title: typeof request.body?.title === 'string' ? request.body.title.slice(0, 160) : '',
        artist: typeof request.body?.artist === 'string' ? request.body.artist.slice(0, 160) : '',
        playing: request.body?.playing === true,
        positionSec: Number.isFinite(request.body?.positionSec) ? Math.max(0, Number(request.body?.positionSec)) : 0,
        updatedAt: Date.now(),
      };
      events.emit({ type: 'room', code: room.code });
      return { ok: true, room };
    },
  );

  app.post<{ Body: { memberId?: string } }>('/api/room/leave', async (request) => {
    if (!room) return { room: null };
    const memberId = typeof request.body?.memberId === 'string' ? request.body.memberId : '';
    const code = room.code;
    const isHost = room.members[0]?.id === memberId;
    if (!memberId || isHost) {
      room = null;
    } else {
      room.members = room.members.filter((m) => m.id !== memberId);
      if (room.members.length === 0) room = null;
    }
    events.emit({ type: 'room', code });
    return { room };
  });

  app.post('/api/room/close', async () => {
    const code = room?.code ?? '';
    room = null;
    if (code) events.emit({ type: 'room', code });
    return { ok: true };
  });
}
