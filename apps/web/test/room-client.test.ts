import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type ListenRoom } from '../src/lib/api.ts';
import {
  roomAddQueue,
  roomChat,
  roomCreate,
  roomPromoteQueueItem,
  roomRemoveQueueItem,
  roomShuffleQueue,
  roomTrackFromCatalog,
} from '../src/lib/room-client.ts';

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

  it('supports playNext, queue promote, queue shuffle, and roomTrackFromCatalog', async () => {
    const room = sampleRoom('PRO999');
    const spy = vi.spyOn(api, 'roomRelay').mockResolvedValue({ room, serverNow: 2000 });

    await roomAddQueue('relay', 'https://mora-listen-relay.morarelay.workers.dev', {
      code: 'PRO999',
      trackId: 'yandex:123',
      title: 'Song',
      artist: 'Artist',
      playNext: true,
    });
    expect(spy).toHaveBeenCalledWith(
      'https://mora-listen-relay.morarelay.workers.dev',
      '/room/PRO999/queue',
      'POST',
      expect.objectContaining({ playNext: true, trackId: 'yandex:123' }),
      expect.any(AbortSignal),
    );

    await roomPromoteQueueItem('relay', 'https://mora-listen-relay.morarelay.workers.dev', 'PRO999', 'item-9', { hostToken: 'ht' });
    expect(spy).toHaveBeenCalledWith(
      'https://mora-listen-relay.morarelay.workers.dev',
      '/room/PRO999/queue/promote',
      'POST',
      { itemId: 'item-9', hostToken: 'ht' },
      expect.any(AbortSignal),
    );

    await roomShuffleQueue('relay', 'https://mora-listen-relay.morarelay.workers.dev', 'PRO999', { hostToken: 'ht' });
    expect(spy).toHaveBeenCalledWith(
      'https://mora-listen-relay.morarelay.workers.dev',
      '/room/PRO999/queue/shuffle',
      'POST',
      { hostToken: 'ht' },
      expect.any(AbortSignal),
    );

    expect(roomTrackFromCatalog({
      externalId: '555',
      title: 'Track',
      artist: 'Performer',
      coverUrl: 'https://avatars.yandex.net/get-music-content/1/200x200',
    }, 'yandex')).toEqual({
      trackId: 'yandex:555',
      title: 'Track',
      artist: 'Performer',
      coverUrl: 'https://avatars.yandex.net/get-music-content/1/200x200',
      source: 'yandex',
      externalId: '555',
    });
  });
});
