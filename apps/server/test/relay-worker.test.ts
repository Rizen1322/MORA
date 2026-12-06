import { expect, it } from 'vitest';

const fakeState = () => {
  const store = new Map<string, unknown>();
  return {
    storage: {
      get: async (keys: string[]) => new Map(keys.filter((key) => store.has(key)).map((key) => [key, store.get(key)])),
      put: async (values: Record<string, unknown>) => { for (const [key, value] of Object.entries(values)) store.set(key, value); },
      deleteAll: async () => { store.clear(); },
    },
  };
};

interface RoomBody {
  room: { members: { id: string }[] };
  memberId: string;
  hostToken?: string;
}

const request = (path: string, body: object) => new Request(`https://relay.example${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const read = async (response: Response) => (await response.json()) as RoomBody;

it('keeps the relay room when its host leaves the page, and removes only a leaving guest', async () => {
  const { RoomDurableObject } = await import('../../../relay/cloudflare-worker/worker.js');
  const room = new RoomDurableObject(fakeState());
  const created = await read(await room.fetch(request('/room/ABC123/create', { hostName: 'Host' })));
  expect(created.hostToken).toBeTruthy();
  const joined = await read(await room.fetch(request('/room/ABC123/join', { name: 'Guest' })));
  expect(joined.room.members).toHaveLength(2);

  const hostLeft = await read(await room.fetch(request('/room/ABC123/leave', { memberId: created.memberId })));
  expect(hostLeft.room.members).toHaveLength(2);
  expect((await room.fetch(new Request('https://relay.example/room/ABC123'))).status).toBe(200);

  const guestLeft = await read(await room.fetch(request('/room/ABC123/leave', { memberId: joined.memberId })));
  expect(guestLeft.room.members).toHaveLength(1);

  await room.fetch(request('/room/ABC123/close', { hostToken: created.hostToken }));
  expect((await room.fetch(new Request('https://relay.example/room/ABC123'))).status).toBe(404);
});
