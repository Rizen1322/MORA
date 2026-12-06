import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import type { Services } from '../src/app.ts';
import { registerListenRoomRoutes } from '../src/routes/listen-room.ts';

it('keeps the active LAN room when another client creates, leaves or closes by mistake', async () => {
  const app = Fastify();
  registerListenRoomRoutes(app, { events: { emit: vi.fn() } } as unknown as Services);
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url: `/api/room/${url}`, payload });
  try {
    const created = (await post('create', { hostName: 'Host' })).json();
    const { code } = created.room;
    const guest = (await post('join', { code, name: 'Guest' })).json();
    expect((await post('create', { hostName: 'Another host' })).statusCode).toBe(409);
    expect((await post('leave', { code })).json().room.members).toHaveLength(2);
    expect((await post('close', { code, hostToken: guest.memberId })).statusCode).toBe(403);
    expect((await post('sync', { code, playing: true })).statusCode).toBe(403);
    expect((await post('sync', { code, hostToken: created.hostToken, trackId: 'yandex:123', source: 'yandex', externalId: '123', playing: true })).json()
      .room.playback).toMatchObject({ externalId: '123', source: 'yandex', playing: true });
    const title = 'A long recording title that should remain intact in the shared queue';
    const added = (await post('queue', { code, trackId: 'yandex:123', source: 'yandex', externalId: '123', title })).json();
    expect(added.room.queue[0]).toMatchObject({ externalId: '123', source: 'yandex', title });
    expect((await post('leave', { code, memberId: guest.memberId })).json().room.members).toHaveLength(1);
    expect((await post('close', { code, hostToken: created.hostToken })).statusCode).toBe(200);
    expect((await app.inject('/api/room')).json()).toEqual({ room: null });
  } finally { await app.close(); }
});
