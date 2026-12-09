import { expect, it, vi } from 'vitest';
import { YandexProvider } from '../src/providers/yandex.ts';
import type { ProviderStore } from '../src/providers/base.ts';
import { Library, type TrackRow, type SourceRow } from '../src/library.ts';
import type { AppConfig } from '../src/config.ts';

it('gives an old Yandex track without a saved cover a recoverable player URL', () => {
  const library = Object.assign(Object.create(Library.prototype), { mixingPolicy: new Map([['yandex', true]]) }) as Library;
  const track = { id: 'local-yandex', provider: 'yandex', cover_id: null } as TrackRow;
  const source = { kind: 'remote', provider: 'yandex', meta: '{}' } as SourceRow;
  expect(library.dto(track, 0, { status: 'none' }, source).coverUrl).toBe('/api/tracks/local-yandex/cover');
});

it('retries a failed Yandex cover and shares concurrent recovery without downloading the recording', async () => {
  const row = { id: 'local-yandex', provider: 'yandex', cover_id: null as string | null };
  let saved = false;
  const saveCover = vi.fn(async () => { saved = true; return 'cover.jpg'; });
  const library = { get: () => row, coverPath: () => saved ? '/cached/cover.jpg' : null,
    sources: () => [{ kind: 'remote', provider: 'yandex', external_id: '123:10', meta: '{}' }], saveCover,
    setCover: vi.fn((_id: string, coverId: string) => { row.cover_id = coverId; }) } as unknown as Library;
  const provider = new YandexProvider({ load: () => ({ secret: { token: 'fixture-token' } }) } as unknown as ProviderStore,
    library, { dataDir: 'unused', ffmpeg: '', ffprobe: '' } as AppConfig);
  const internals = provider as unknown as { call: (...args: any[]) => Promise<unknown>;
    audio: { cover(url: string): Promise<{ data: Buffer; type: string } | null>; prepare: (...args: any[]) => Promise<unknown> } };
  const metadata = vi.spyOn(internals, 'call').mockResolvedValue([{ id: '123', title: 'Вечно в Дороге', durationMs: 180000,
    available: true, artists: [{ name: 'Fixture' }], coverUri: 'avatars.yandex.net/get-music-content/fixture/%%', albums: [{ id: 10, coverUri: '' }] }]);
  const image = { data: Buffer.from('fixture image'), type: 'image/jpeg' };
  const cover = vi.spyOn(internals.audio, 'cover').mockResolvedValueOnce(null).mockResolvedValue(image);
  const audio = vi.spyOn(internals.audio, 'prepare');
  expect(await provider.ensureCover(row.id)).toBeNull();
  expect(await Promise.all([provider.ensureCover(row.id), provider.ensureCover(row.id)])).toEqual(['/cached/cover.jpg', '/cached/cover.jpg']);
  expect(cover).toHaveBeenCalledTimes(2);
  expect(cover).toHaveBeenLastCalledWith('https://avatars.yandex.net/get-music-content/fixture/400x400');
  expect(metadata).toHaveBeenCalledTimes(2);
  expect(saveCover).toHaveBeenCalledWith(image.data, image.type);
  expect(await provider.ensureCover(row.id)).toBe('/cached/cover.jpg');
  expect(cover).toHaveBeenCalledTimes(2);
  expect(audio).not.toHaveBeenCalled();
});

it('returns an imported Yandex track before its cover arrives and saves the cover afterwards', async () => {
  const row = { id: 'imported', provider: 'yandex', cover_id: null as string | null };
  let release!: (image: { data: Buffer; type: string }) => void;
  const added: Record<string, unknown>[] = [];
  const library = { tracksBySource: () => [], get: () => row, coverPath: () => row.cover_id ? '/cached/cover.jpg' : null,
    addRemote: vi.fn((input: Record<string, unknown>) => { added.push(input); return { id: row.id }; }),
    sources: () => [{ kind: 'remote', provider: 'yandex', external_id: '123:10', meta: JSON.stringify({ coverUrl: 'https://avatars.yandex.net/fixture/400x400' }) }],
    saveCover: vi.fn(async () => 'cover.jpg'), setCover: vi.fn((_id: string, coverId: string) => { row.cover_id = coverId; }) } as unknown as Library;
  const provider = new YandexProvider({ load: () => ({ secret: { token: 'fixture-token' } }) } as unknown as ProviderStore,
    library, { dataDir: 'unused', ffmpeg: '', ffprobe: '' } as AppConfig);
  const internals = provider as unknown as { call: (...args: any[]) => Promise<unknown>;
    audio: { cover(url: string): Promise<{ data: Buffer; type: string } | null>; prepare: (...args: any[]) => Promise<unknown> } };
  vi.spyOn(internals, 'call').mockResolvedValue([{ id: '123', title: 'Fixture', durationMs: 180000, available: true,
    artists: [{ name: 'Fixture' }], albums: [{ id: 10, coverUri: 'avatars.yandex.net/fixture/%%' }] }]);
  vi.spyOn(internals.audio, 'prepare').mockResolvedValue({ file: 'a.mp3', hash: 'a'.repeat(64), size: 1, bitrate: 320, probe: { duration: 180 } });
  vi.spyOn(internals.audio, 'cover').mockImplementation(() => new Promise(resolve => { release = resolve; }));
  expect(await provider.importTrack({ externalId: '123:10', title: '', artist: '', album: '', duration: 0, coverUrl: null, pageUrl: null, license: null, playable: true })).toBe('imported');
  expect(added[0]).toMatchObject({ coverId: null, meta: { coverUrl: 'https://avatars.yandex.net/fixture/400x400' } });
  expect(row.cover_id).toBeNull();
  release({ data: Buffer.from('image'), type: 'image/jpeg' });
  await vi.waitFor(() => expect(row.cover_id).toBe('cover.jpg'));
});

it('falls back to /tracks and ogImage when cached meta.coverUrl fails or album edition is missing', async () => {
  const row = { id: 'stale-cover', provider: 'yandex', cover_id: null as string | null };
  let saved = false;
  const saveCover = vi.fn(async () => { saved = true; return 'recovered.jpg'; });
  const library = { get: () => row, coverPath: () => saved ? '/cached/recovered.jpg' : null,
    sources: () => [{ kind: 'remote', provider: 'yandex', external_id: '123:999',
      meta: JSON.stringify({ coverUrl: 'https://avatars.yandex.net/stale/400x400' }) }],
    saveCover,
    setCover: vi.fn((_id: string, coverId: string) => { row.cover_id = coverId; }) } as unknown as Library;
  const provider = new YandexProvider({ load: () => ({ secret: { token: 'fixture-token' } }) } as unknown as ProviderStore,
    library, { dataDir: 'unused', ffmpeg: '', ffprobe: '' } as AppConfig);
  const internals = provider as unknown as { call: (...args: any[]) => Promise<unknown>;
    audio: { cover(url: string): Promise<{ data: Buffer; type: string } | null> } };
  vi.spyOn(internals, 'call').mockResolvedValue([{ id: '123', title: 'Awful Things', durationMs: 214000,
    available: true, artists: [{ name: 'Lil Peep' }], ogImage: '//avatars.yandex.net/get-music-content/fresh/%%',
    albums: [{ id: 10, coverUri: '' }] }]);
  const image = { data: Buffer.from('fresh image'), type: 'image/jpeg' };
  const cover = vi.spyOn(internals.audio, 'cover').mockImplementation(async (url) =>
    url === 'https://avatars.yandex.net/get-music-content/fresh/400x400' ? image : null);
  expect(await provider.ensureCover(row.id)).toBe('/cached/recovered.jpg');
  expect(cover).toHaveBeenCalledTimes(2);
  expect(cover).toHaveBeenNthCalledWith(1, 'https://avatars.yandex.net/stale/400x400');
  expect(cover).toHaveBeenNthCalledWith(2, 'https://avatars.yandex.net/get-music-content/fresh/400x400');
  expect(saveCover).toHaveBeenCalledWith(image.data, image.type);
});

it('uses fallbackCover when Yandex returns no coverUri or ogImage at all', async () => {
  const row = {
    id: 'no-yandex-art',
    provider: 'yandex',
    cover_id: null as string | null,
    title: 'Awful Things',
    artist: 'Lil Peep, Lil Tracy',
    album: "Come Over When You're Sober, Pt. 1",
  };
  let saved = false;
  const saveCover = vi.fn(async () => { saved = true; return 'fallback.jpg'; });
  const library = { get: () => row, coverPath: () => saved ? '/cached/fallback.jpg' : null,
    sources: () => [{ kind: 'remote', provider: 'yandex', external_id: '48299833:6581004', meta: '{}' }],
    saveCover,
    setCover: vi.fn((_id: string, coverId: string) => { row.cover_id = coverId; }) } as unknown as Library;
  const provider = new YandexProvider({ load: () => ({ secret: { token: 'fixture-token' } }) } as unknown as ProviderStore,
    library, { dataDir: 'unused', ffmpeg: '', ffprobe: '' } as AppConfig);
  const internals = provider as unknown as {
    call: (...args: any[]) => Promise<unknown>;
    fallbackCover: (artist: string, title: string, album: string) => Promise<{ data: Buffer; type: string } | null>;
  };
  vi.spyOn(internals, 'call').mockResolvedValue([{
    id: '48299833', title: 'Awful Things', durationMs: 214000, available: true,
    artists: [{ name: 'Lil Peep' }, { name: 'Lil Tracy' }],
    albums: [{ id: 6581004, title: "Come Over When You're Sober, Pt. 1", ogImage: '' }],
  }]);
  const fallbackImg = { data: Buffer.from('itunes cover'), type: 'image/jpeg' };
  const fb = vi.spyOn(internals, 'fallbackCover').mockResolvedValue(fallbackImg);
  expect(await provider.ensureCover(row.id)).toBe('/cached/fallback.jpg');
  expect(fb).toHaveBeenCalledWith('Lil Peep, Lil Tracy', 'Awful Things', "Come Over When You're Sober, Pt. 1");
  expect(saveCover).toHaveBeenCalledWith(fallbackImg.data, 'image/jpeg');
});

it('falls through to Deezer cover fallback when iTunes returns null', async () => {
  const row = {
    id: 'deezer-fallback',
    provider: 'yandex',
    cover_id: null as string | null,
    title: 'Awful Things',
    artist: 'Lil Peep, Lil Tracy',
    album: "Come Over When You're Sober, Pt. 1",
  };
  let saved = false;
  const saveCover = vi.fn(async () => { saved = true; return 'deezer.jpg'; });
  const library = { get: () => row, coverPath: () => saved ? '/cached/deezer.jpg' : null,
    sources: () => [{ kind: 'remote', provider: 'yandex', external_id: '48299833:6581004', meta: '{}' }],
    saveCover,
    setCover: vi.fn((_id: string, coverId: string) => { row.cover_id = coverId; }) } as unknown as Library;
  const provider = new YandexProvider({ load: () => ({ secret: { token: 'fixture-token' } }) } as unknown as ProviderStore,
    library, { dataDir: 'unused', ffmpeg: '', ffprobe: '' } as AppConfig);
  const internals = provider as unknown as {
    call: (...args: any[]) => Promise<unknown>;
    fallbackCoverItunes: (a: string, t: string, al: string) => Promise<{ data: Buffer; type: string } | null>;
    fallbackCoverDeezer: (a: string, t: string, al: string) => Promise<{ data: Buffer; type: string } | null>;
  };
  vi.spyOn(internals, 'call').mockResolvedValue([{ id: '48299833', title: 'Awful Things', durationMs: 214000, available: true, albums: [] }]);
  const itunes = vi.spyOn(internals, 'fallbackCoverItunes').mockResolvedValue(null);
  const deezerImg = { data: Buffer.from('deezer cover'), type: 'image/jpeg' };
  const deezer = vi.spyOn(internals, 'fallbackCoverDeezer').mockResolvedValue(deezerImg);
  expect(await provider.ensureCover(row.id)).toBe('/cached/deezer.jpg');
  expect(itunes).toHaveBeenCalledWith('lil peep', 'awful things', 'come over when you re sober pt 1');
  expect(deezer).toHaveBeenCalledWith('lil peep', 'awful things', 'come over when you re sober pt 1');
  expect(saveCover).toHaveBeenCalledWith(deezerImg.data, 'image/jpeg');
});

it('evicts fallback covers by bytes and retries transient misses after a minute', async () => {
  const provider = new YandexProvider({} as ProviderStore, {} as Library, { dataDir: 'unused', ffmpeg: '', ffprobe: '' } as AppConfig);
  const image = { data: Buffer.alloc(4 * 1024 * 1024), type: 'image/jpeg' };
  const internals = provider as unknown as {
    fallbackCoverItunes(artist: string, title: string): Promise<typeof image | null>;
    fallbackCoverDeezer(): Promise<typeof image | null>;
  };
  const search = vi.spyOn(internals, 'fallbackCoverItunes').mockImplementation(async (_artist, title) => title === 'missing' ? null : image);
  const deezer = vi.spyOn(internals, 'fallbackCoverDeezer').mockResolvedValue(null);
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    for (let n = 0; n < 4; n++) await provider.fallbackCover('Artist', `Cover ${n}`);
    await provider.fallbackCover('Artist', 'Cover 0');
    await provider.fallbackCover('Artist', 'Cover 4');
    await provider.fallbackCover('Artist', 'Cover 0');
    expect(search).toHaveBeenCalledTimes(5);
    await provider.fallbackCover('Artist', 'Cover 1');
    expect(search).toHaveBeenCalledTimes(6);
    await provider.fallbackCover('Artist', 'Missing');
    await provider.fallbackCover('Artist', 'Missing');
    expect(deezer).toHaveBeenCalledTimes(1);
    now.mockReturnValue(60_000);
    await provider.fallbackCover('Artist', 'Missing');
    expect(deezer).toHaveBeenCalledTimes(2);
  } finally { now.mockRestore(); }
});
