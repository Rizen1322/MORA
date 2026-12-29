import { expect, it, vi } from 'vitest';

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
    queue: { id: string; trackId: string; addedBy?: string }[];
    reactions?: { id: string; emoji: string; from: string }[];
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

it.each(['join', 'close'])('settles a deferred room save superseded by %s', async action => {
  const { RoomDurableObject } = await import('../../../relay/cloudflare-worker/worker.js');
  vi.useFakeTimers();
  try {
    const pending: Promise<unknown>[] = [];
    const state = { ...fakeState(), waitUntil: (p: Promise<unknown>) => pending.push(p) };
    const room = new RoomDurableObject(state);
    const post = (name: string, body: object) => room.fetch(request('/room/TIMERS/' + name, body));
    const host = await read(await post('create', {}));
    await post('chat', { memberId: host.memberId, text: 'hello' });
    expect(pending).toHaveLength(1);
    let settled = false;
    void pending[0].then(() => { settled = true; });
    await post(action, { hostToken: host.hostToken, name: 'Guest' });
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(true);
    expect((await state.storage.get(['room'])).has('room')).toBe(action !== 'close');
  } finally { vi.useRealTimers(); }
});

it('drops votes from guests who left or expired', async () => {
  const { RoomDurableObject } = await import('../../../relay/cloudflare-worker/worker.js');
  const room = new RoomDurableObject(fakeState());
  const post = async (name: string, body: object) => read(await room.fetch(request('/room/VOTERS/' + name, body)));
  const time = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  try {
    const host = await post('create', {});
    const guest = await post('join', { name: 'A' });
    const other = await post('join', { name: 'B' });
    await post('join', { name: 'C' });
    await post('vote-skip', { memberId: guest.memberId });
    await post('leave', { memberId: guest.memberId });
    const voted = await post('vote-skip', { memberId: other.memberId });
    expect(voted.room.pendingCommand).toBeNull();
    expect(voted.room.skipVotes?.voters).toEqual([other.memberId]);
    time.mockReturnValue(150_000);
    const fresh = await post('join', { name: 'D' });
    expect(fresh.room.members[0].id).toBe(host.memberId);
    expect(fresh.room.skipVotes?.voters).toEqual([]);
  } finally { time.mockRestore(); }
});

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

it('supports playNext insertion, queue promote, queue shuffle, and retains up to 40 reactions', async () => {
  const { RoomDurableObject } = await import('../../../relay/cloudflare-worker/worker.js');
  const room = new RoomDurableObject(fakeState());
  const host = await read(await room.fetch(request('/room/QWE456/create', { hostName: 'DJ' })));
  const guest = await read(await room.fetch(request('/room/QWE456/join', { name: 'Guest' })));

  await room.fetch(request('/room/QWE456/queue', { trackId: 't1', title: 'T1', artist: 'A', memberId: host.memberId }));
  await room.fetch(request('/room/QWE456/queue', { trackId: 't2', title: 'T2', artist: 'A', memberId: host.memberId }));
  const insertedTop = await read(await room.fetch(request('/room/QWE456/queue', {
    trackId: 't0', title: 'Urgent', artist: 'A', memberId: guest.memberId, playNext: true,
  })));
  expect(insertedTop.room.queue.map((q) => q.trackId)).toEqual(['t0', 't1', 't2']);

  // Promote last item to top (requires host or collaborative DJ)
  const forbidden = await room.fetch(request('/room/QWE456/queue/promote', { itemId: insertedTop.room.queue[2].id, memberId: guest.memberId }));
  expect(forbidden.status).toBe(403);

  const promoted = await read(await room.fetch(request('/room/QWE456/queue/promote', {
    itemId: insertedTop.room.queue[2].id, hostToken: host.hostToken,
  })));
  expect(promoted.room.queue.map((q) => q.trackId)).toEqual(['t2', 't0', 't1']);

  const shuffled = await read(await room.fetch(request('/room/QWE456/queue/shuffle', { hostToken: host.hostToken })));
  expect(shuffled.room.queue.map((q) => q.trackId).sort()).toEqual(['t0', 't1', 't2']);

  // Rapid reaction burst retains >12 and caps at 40
  let latestReactions = 0;
  for (let i = 0; i < 45; i++) {
    const r = await read(await room.fetch(request('/room/QWE456/react', { emoji: '🔥', memberId: guest.memberId })));
    latestReactions = r.room.reactions?.length ?? 0;
  }
  expect(latestReactions).toBe(40);
});
