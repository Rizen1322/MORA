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
  room: {
    djMode?: string;
    members: { id: string; name?: string }[];
    queue: { trackId: string; addedBy?: string }[];
    messages?: { text: string; from: string }[];
    skipVotes?: { trackKey: string; voters: string[] };
    pendingCommand?: { seq: number; type: string; by: string } | null;
  };
  memberId: string;
  hostToken?: string;
  claimedHostToken?: string;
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

it('supports round-robin DJ queue, vote skip, mini-chat, and automatic host handover', async () => {
  const { RoomDurableObject } = await import('../../../relay/cloudflare-worker/worker.js');
  const room = new RoomDurableObject(fakeState());
  const host = await read(await room.fetch(request('/room/XYZ789/create', { hostName: 'Host' })));
  const g1 = await read(await room.fetch(request('/room/XYZ789/join', { name: 'Alice' })));
  const g2 = await read(await room.fetch(request('/room/XYZ789/join', { name: 'Bob' })));

  // Round-robin queue interleaving across contributors
  await room.fetch(request('/room/XYZ789/queue', { trackId: 'h1', title: 'H1', artist: 'A', memberId: host.memberId, addedBy: 'Host' }));
  await room.fetch(request('/room/XYZ789/queue', { trackId: 'h2', title: 'H2', artist: 'A', memberId: host.memberId, addedBy: 'Host' }));
  await room.fetch(request('/room/XYZ789/queue', { trackId: 'a1', title: 'A1', artist: 'B', memberId: g1.memberId, addedBy: 'Alice' }));
  const rr = await read(await room.fetch(request('/room/XYZ789/dj-mode', { hostToken: host.hostToken, djMode: 'round-robin' })));
  expect(rr.room.djMode).toBe('round-robin');
  expect(rr.room.queue.map((q) => q.trackId)).toEqual(['h1', 'a1', 'h2']);

  // Chat message
  const chatted = await read(await room.fetch(request('/room/XYZ789/chat', { memberId: g1.memberId, text: 'Топ трек!' })));
  expect(chatted.room.messages).toHaveLength(1);
  expect(chatted.room.messages![0]).toMatchObject({ from: 'Alice', text: 'Топ трек!' });

  // Vote skip with 3 members -> needs ceil(3/2) = 2 votes
  const v1 = await read(await room.fetch(request('/room/XYZ789/vote-skip', { memberId: g1.memberId })));
  expect(v1.room.skipVotes?.voters).toHaveLength(1);
  expect(v1.room.pendingCommand).toBeNull();
  const v2 = await read(await room.fetch(request('/room/XYZ789/vote-skip', { memberId: g2.memberId })));
  expect(v2.room.pendingCommand).toMatchObject({ type: 'next', seq: 1 });
  expect(v2.room.skipVotes?.voters).toEqual([]);

  // Explicit host exit (`transfer: true`) promotes Alice and exposes claimedHostToken on poll
  await room.fetch(request('/room/XYZ789/leave', { memberId: host.memberId, transfer: true }));
  const poll = await read(await room.fetch(new Request(`https://relay.example/room/XYZ789?memberId=${g1.memberId}`)));
  expect(poll.room.members[0].id).toBe(g1.memberId);
  expect(poll.claimedHostToken).toBeTruthy();
  expect(poll.claimedHostToken).not.toBe(host.hostToken);
});
