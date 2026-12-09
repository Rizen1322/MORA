import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type ExternalTrack, type PublicTrack, type Track } from '../src/lib/api.ts';
import { fetchHomeRecommendations } from '../src/lib/home-recommendations.ts';

const seed = { id: 'one', title: 'First', artist: 'Example', saved: true, status: 'ok', reaction: 1, addedAt: 1, playCount: 0 } as Track;
const notSaved = { ...seed, id: 'unsaved', saved: false };
const library = new Map([[seed.id, seed], [notSaved.id, notSaved]]);

function onlineTrack(source: PublicTrack['source'], externalId: string, title: string, artist = seed.artist): PublicTrack {
  return { source, audioProvider: source === 'soundcloud' ? 'soundcloud' : 'youtube', externalId, title, artist, playable: true, libraryTrackId: null } as PublicTrack;
}

afterEach(() => vi.restoreAllMocks());

describe('Home recommendations follow the Wave source', () => {
  it('uses the collection preview and leaves temporary or missing results out', async () => {
    const local = vi.spyOn(api, 'waveNext').mockResolvedValue({ picks: [{ id: seed.id }, { id: notSaved.id }, { id: 'missing' }] as Awaited<ReturnType<typeof api.waveNext>>['picks'] });
    const yandex = vi.spyOn(api, 'yandexWavePreview');
    const publicSearch = vi.spyOn(api, 'publicSearch');
    const signal = new AbortController().signal;
    await expect(fetchHomeRecommendations('own', library, undefined, signal)).resolves.toEqual({ kind: 'own', tracks: [seed] });
    expect(local).toHaveBeenCalledWith({ currentId: null, session: [], count: 5, preview: true }, signal);
    expect(yandex).not.toHaveBeenCalled();
    expect(publicSearch).not.toHaveBeenCalled();
  });

  it('requests metadata from the Yandex preview only', async () => {
    const item = { externalId: '4:5', title: 'Yandex track' } as ExternalTrack;
    vi.spyOn(api, 'yandexWavePreview').mockResolvedValue({ items: [item] });
    const local = vi.spyOn(api, 'waveNext');
    const publicSearch = vi.spyOn(api, 'publicSearch');
    await expect(fetchHomeRecommendations('yandex', library, undefined, new AbortController().signal)).resolves.toEqual({ kind: 'yandex', tracks: [item] });
    expect(local).not.toHaveBeenCalled();
    expect(publicSearch).not.toHaveBeenCalled();
  });

  it('uses online catalogs, verifies artist matches, and skips duplicate seed songs', async () => {
    const related = onlineTrack('ytmusic', 'related', 'Related', 'Another Artist');
    const cloud = onlineTrack('soundcloud', 'cloud', 'A different track');
    const unrelated = onlineTrack('soundcloud', 'irrelevant', 'Wrong match', 'Unrelated');
    const original = onlineTrack('ytmusic', 'seed', seed.title);
    vi.spyOn(api, 'publicSearch').mockImplementation(async (source) => ({ items: source === 'soundcloud' ? [cloud, unrelated] : [original] }));
    const radio = vi.spyOn(api, 'publicRadio').mockResolvedValue({ items: [original, related] });
    const yandex = vi.spyOn(api, 'yandexWavePreview');
    const result = await fetchHomeRecommendations('online', library, undefined, new AbortController().signal);
    expect(result.kind).toBe('online');
    expect(result.tracks).toHaveLength(2);
    expect(result.tracks).toEqual(expect.arrayContaining([related, cloud]));
    expect(radio).toHaveBeenCalledWith('seed', expect.any(AbortSignal));
    expect(yandex).not.toHaveBeenCalled();
  });

  it('uses another liked artist when the first one has no fresh SoundCloud results', async () => {
    const second = { ...seed, id: 'two', addedAt: 0, artist: 'Other Artist', title: 'Another seed' };
    const nextLibrary = new Map([[seed.id, seed], [second.id, second]]);
    const related = onlineTrack('ytmusic', 'related', 'Related', 'Discovery');
    const cloud = onlineTrack('soundcloud', 'cloud', 'New song', second.artist);
    const publicSearch = vi.spyOn(api, 'publicSearch').mockImplementation(async (source, query) => {
      if (source !== 'soundcloud') return { items: [onlineTrack('ytmusic', 'seed', seed.title)] };
      return { items: query === second.artist ? [cloud] : [onlineTrack('soundcloud', 'original', seed.title)] };
    });
    vi.spyOn(api, 'publicRadio').mockResolvedValue({ items: [related] });

    const result = await fetchHomeRecommendations('online', nextLibrary, undefined, new AbortController().signal);
    expect(result.tracks).toEqual(expect.arrayContaining([related, cloud]));
    expect(publicSearch).toHaveBeenCalledWith('soundcloud', second.artist, expect.any(AbortSignal));
  });
});
