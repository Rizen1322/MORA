import { beforeEach, expect, it, vi } from 'vitest';
import { api, ApiError, type Track } from '../src/lib/api.ts';
import { resolveRoomLink, resolveRoomTrack, roomStatus, roomTrackLink, yandexRoomLink } from '../src/lib/room-client.ts';

const state = vi.hoisted(() => ({
  tracks: new Map<string, Track>(),
  providers: [{ id: 'yandex', status: 'connected' }],
  upsertTrack: vi.fn(),
}));
vi.mock('../src/store/app.ts', () => ({
  trackOf: (id: string) => state.tracks.get(id),
  useApp: { getState: () => state },
}));
vi.mock('../src/store/catalog.ts', () => ({
  catalogPlayer: { ensure: vi.fn() },
  publicPlayer: { ensure: vi.fn() },
}));
beforeEach(() => {
  vi.restoreAllMocks();
  state.tracks.clear();
  state.upsertTrack.mockClear();
});

it('distinguishes a missing lobby from a temporary relay outage', async () => {
  const relay = vi.spyOn(api, 'roomRelay');
  relay.mockRejectedValueOnce(new ApiError('Relay unavailable', 502));
  relay.mockRejectedValueOnce(new ApiError('Room not found', 404));
  await expect(roomStatus('relay', 'https://relay.example', 'ABC123')).rejects.toMatchObject({ status: 502 });
  await expect(roomStatus('relay', 'https://relay.example', 'ABC123')).resolves.toBeNull();
});

it('imports the exact Yandex recording from the shared queue', async () => {
  const imported = { id: 'guest-library-id', status: 'ok', provider: 'yandex', sourceExternalId: '987:65' } as Track;
  const prepare = vi.spyOn(api, 'providerImport').mockResolvedValue({ trackId: imported.id });
  vi.spyOn(api, 'track').mockResolvedValue(imported);
  const publicSearch = vi.spyOn(api, 'publicSearch');
  const externalId = yandexRoomLink(' https://music.yandex.ru/album/65/track/987?utm_source=share ');
  expect(externalId).toBe('987:65');
  expect(yandexRoomLink('https://example.com/album/65/track/987')).toBeNull();
  await expect(resolveRoomTrack({ trackId: 'host-library-id', title: 'Track', artist: 'Artist', source: 'yandex', externalId }))
    .resolves.toBe(imported.id);
  expect(prepare).toHaveBeenCalledWith('yandex', expect.objectContaining({ externalId: '987:65' }), true);
  expect(state.upsertTrack).toHaveBeenCalledWith(imported);
  expect(publicSearch).not.toHaveBeenCalled();
});

it.each([
  ['youtube', 'https://youtu.be/5IC-IHxp8lU?t=26', 'https://www.youtube.com/watch?v=5IC-IHxp8lU', '5IC-IHxp8lU'],
  ['soundcloud', 'https://soundcloud.com/artist/song?utm_source=share', 'https://soundcloud.com/artist/song', '123456789'],
] as const)('adds a %s link to the room with the provider ID', async (provider, input, url, externalId) => {
  const resolve = vi.spyOn(api, 'publicResolveLink').mockResolvedValue({
    audioProvider: provider, externalId, title: 'Track', artist: 'Artist', libraryTrackId: null,
  } as Awaited<ReturnType<typeof api.publicResolveLink>>);
  const link = roomTrackLink(input)!;
  expect(link).toEqual({ provider, url });
  await expect(resolveRoomLink(link)).resolves.toMatchObject({ trackId: `${provider}:${externalId}`, source: provider, externalId });
  expect(resolve).toHaveBeenCalledWith(url);
});
