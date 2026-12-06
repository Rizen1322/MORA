import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type ListenRoom } from '../src/lib/api.ts';
import { roomChat, roomCreate, roomRemoveQueueItem } from '../src/lib/room-client.ts';

function sampleRoom(code = 'ABC123'): ListenRoom {
  return {
    code,
    hostName: 'Host',
    open: true,
    djMode: 'host',
    createdAt: 1000,
    members: [{ id: 'm1', name: 'Host', joinedAt: 1000 }],
    queue: [],
    reactions: [],
    messages: [],
    playback: {
      trackId: null,
      title: '',
      artist: '',
      playing: false,
      positionSec: 0,
      updatedAt: 1000,
    },
  };
}

describe('room-client requireRoom guard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws a descriptive error when relay returns 200 {} without .room', async () => {
    vi.spyOn(api, 'roomRelay').mockResolvedValue({});

    await expect(
      roomRemoveQueueItem('relay', 'https://mora-listen-relay.morarelay.workers.dev', 'ABC123', 'item-1', { memberId: 'm1' }),
    ).rejects.toThrow(/wrangler deploy/i);

    await expect(
      roomChat('relay', 'https://mora-listen-relay.morarelay.workers.dev', 'ABC123', 'hi', { memberId: 'm1' }),
    ).rejects.toThrow(/wrangler deploy/i);

    await expect(
      roomCreate('relay', 'https://mora-listen-relay.morarelay.workers.dev', 'Host'),
    ).rejects.toThrow(/wrangler deploy/i);
  });

  it('returns the room when relay returns a valid room object', async () => {
    const room = sampleRoom('XYZ789');
    vi.spyOn(api, 'roomRelay').mockResolvedValue({ room, serverNow: 1234 });

    const updated = await roomRemoveQueueItem(
      'relay',
      'https://mora-listen-relay.morarelay.workers.dev',
      'XYZ789',
      'item-1',
      { memberId: 'm1' },
    );
    expect(updated.code).toBe('XYZ789');

    const created = await roomCreate('relay', 'https://mora-listen-relay.morarelay.workers.dev', 'Host');
    expect(created.room.code).toBe('XYZ789');
  });
});
