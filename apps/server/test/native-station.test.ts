import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import type { Services } from '../src/app.ts';
import { registerNativeStationRoutes } from '../src/routes/native-station.ts';

it('uses only local wave candidates offline while preserving the requested station', async () => {
  const app = Fastify();
  const next = vi.fn(() => [{ id: 'downloaded' }]);
  const wave = vi.fn();
  const services = { cfg: { desktopPlaybackToken: 'secret' }, db: { prepare: () => ({ get: () => undefined }) },
    wave: { next }, providers: { yandex: { wave } } } as unknown as Services;
  registerNativeStationRoutes(app, services);
  try {
    const response = await app.inject({ method: 'POST', url: '/internal/desktop/station-next',
      headers: { 'x-mora-desktop-token': 'secret' },
      payload: { kind: 'yandex', offline: true, session: ['played', 'current'], currentId: 'current', exclude: ['queued'], count: 1 } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ context: { type: 'yandex-wave' }, entries: [{ trackId: 'downloaded', origin: 'wave' }] });
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ offline: true, session: ['played', 'current'], exclude: ['queued', 'current'] }));
    expect(wave).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

it('replaces a restricted station candidate without discarding playable recommendations', async () => {
  const app = Fastify();
  const item = (id: string) => ({ externalId: id, title: id, artist: id, playable: true, audioProvider: 'youtube' });
  const prepareProgressive = vi.fn(async (_provider: string, id: string) => {
    if (id === 'locked') throw Error('Источник требует вход в аккаунт для этой записи');
    return `local-${id}`;
  });
  const services = { cfg: { desktopPlaybackToken: 'secret' }, db: { prepare: () => ({ get: () => undefined, all: () => [] }) },
    lib: { listDTO: () => [], sources: () => [] }, publicMusic: { search: async () => [item('seed')], radio: async () => [item('locked'), item('safe')], prepareProgressive } } as unknown as Services;
  registerNativeStationRoutes(app, services);
  try {
    const response = await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers: { 'x-mora-desktop-token': 'secret' }, payload: { kind: 'online', seed: { title: 'seed', artist: 'seed' }, exclude: [], count: 3 } });
    expect(response.statusCode).toBe(200);
    expect(response.json().entries.map((entry: { trackId: string }) => entry.trackId)).toEqual(['local-seed', 'local-safe']);
  } finally { await app.close(); }
});

it('uses catalog recommendations on the private iOS route', async () => {
  const app = Fastify();
  const item = (id: string) => ({ externalId: id, title: id, artist: id, playable: true, audioProvider: 'youtube' });
  const radio = vi.fn(async () => [item('fresh')]);
  const prepareProgressive = vi.fn(async (_provider: string, id: string) => `local-${id}`);
  const services = { cfg: {}, db: { prepare: () => ({ get: () => undefined, all: () => [] }) },
    lib: { listDTO: () => [], sources: () => [] },
    publicMusic: { search: async () => [item('seed')], radio, prepareProgressive } } as unknown as Services;
  vi.stubGlobal('moraHost', { internalToken: 'ios-token' });
  registerNativeStationRoutes(app, services);
  const request = { method: 'POST' as const, url: '/api/mobile/station-next', payload: { kind: 'online', exclude: [], seed: item('seed') } };
  try {
    expect((await app.inject(request)).statusCode).toBe(403);
    const response = await app.inject({ ...request, headers: { 'x-mora-native': 'ios-token' } });
    expect(response.statusCode).toBe(200);
    expect(response.json().entries.map((entry: { trackId: string }) => entry.trackId)).toEqual(['local-seed', 'local-fresh']);
    expect(radio).toHaveBeenCalledWith('seed', expect.any(AbortSignal));
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

it('carries artist spacing over the native queue refill boundary including collaborations', async () => {
  const app = Fastify();
  const item = (id: string, artist: string) => ({ externalId: id, title: id, artist, playable: true, audioProvider: 'youtube' });
  const library = [{ id: 'queued', title: 'queued', artist: 'PHARAOH', reaction: 1, status: 'ok', addedAt: 1, playCount: 10, lastPlayedAt: null }];
  const prepareProgressive = vi.fn(async (_provider: string, id: string) => `local-${id}`);
  const services = { cfg: { desktopPlaybackToken: 'secret' }, db: { prepare: () => ({ get: () => undefined, all: () => [] }) },
    lib: { listDTO: () => library, sources: () => [] }, publicMusic: { search: async () => [item('queued', 'PHARAOH')],
      radio: async () => [item('repeat', 'PHARAOH'), item('collab', 'Boulevard Depo, PHARAOH'), item('fresh', 'ROCKET')], prepareProgressive } } as unknown as Services;
  registerNativeStationRoutes(app, services);
  try {
    const response = await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers: { 'x-mora-desktop-token': 'secret' }, payload: { kind: 'online', currentId: 'queued', exclude: ['queued'], count: 2 } });
    expect(response.statusCode).toBe(200);
    expect(response.json().entries[0].trackId).toBe('local-fresh');
  } finally { await app.close(); }
});

it('protects and validates station requests and carries Yandex attribution', async () => {
  const app = Fastify();
  const wave = vi.fn(async () => ({ sessionId: 'session', batchId: 'batch', items: [{ trackId: 'new', yandexId: '42:1' }, { trackId: 'queued', yandexId: '10:2' }] }));
  const services = { cfg: { desktopPlaybackToken: 'secret' }, db: { prepare: () => ({ get: () => undefined }) },
    lib: { listDTO: () => [], sources: (id: string) => id === 'queued' ? [{ provider: 'yandex', kind: 'remote', external_id: '10:2' }] : [] },
    providers: { yandex: { wave } } } as unknown as Services;
  registerNativeStationRoutes(app, services);
  const payload = { kind: 'yandex', exclude: ['queued'], yandexSessionId: 'previous', count: 2 };
  try {
    expect((await app.inject({ method: 'POST', url: '/internal/desktop/station-next', payload })).statusCode).toBe(403);
    const headers = { 'x-mora-desktop-token': 'secret' };
    expect((await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers, payload: { ...payload, count: 7 } })).statusCode).toBe(400);
    const response = await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ context: { type: 'yandex-wave' }, yandexSessionId: 'session', entries: [{ trackId: 'new', yandexId: '42:1', yandexSessionId: 'session', yandexBatchId: 'batch' }] });
    expect(wave).toHaveBeenCalledWith('previous', ['10:2'], expect.objectContaining({ exclude: ['10:2'] }));
    await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers, payload: { ...payload, count: 3 } });
    // One parallel round of full imports per refill.
    expect(wave).toHaveBeenLastCalledWith('previous', ['10:2'], expect.objectContaining({ count: 2 }));
    for (const yandexSeed of ['artist:123', 'track:456']) {
      await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers, payload: { ...payload, yandexSeed } });
      expect(wave).toHaveBeenLastCalledWith('previous', ['10:2'], expect.objectContaining({ primarySeed: yandexSeed }));
    }
  } finally { await app.close(); }
});

it('starts an explicit online seed and prepares only the requested selections', async () => {
  const app = Fastify();
  const item = (id: string) => ({ externalId: id, title: id, artist: id, playable: true, audioProvider: 'youtube' });
  const prepareProgressive = vi.fn(async (_provider: string, id: string) => `local-${id}`);
  const services = { cfg: { desktopPlaybackToken: 'secret' }, db: { prepare: () => ({ get: () => undefined, all: () => [] }) },
    lib: { listDTO: () => [], sources: () => [] }, publicMusic: { search: async () => [item('seed')], radio: async () => Array.from({ length: 18 }, (_, i) => item(`other${i}`)), prepareProgressive } } as unknown as Services;
  registerNativeStationRoutes(app, services);
  try {
    const response = await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers: { 'x-mora-desktop-token': 'secret' }, payload: { kind: 'online', seed: { title: 'seed', artist: 'seed' }, exclude: [], count: 2 } });
    expect(response.statusCode).toBe(200);
    expect(response.json().entries[0].trackId).toBe('local-seed');
    expect(prepareProgressive).toHaveBeenCalledTimes(2);
  } finally { await app.close(); }
});

it('keeps a similar-to-track station anchored to its seed across refills', async () => {
  const app = Fastify();
  const item = (id: string) => ({ externalId: id, title: id, artist: id, playable: true, audioProvider: 'youtube' });
  const search = vi.fn(async (_source: string, query: string) => query.includes('anchor') ? [item('anchor')] : [item('taste')]);
  const radio = vi.fn(async () => [item('similar-1'), item('similar-2')]);
  const prepareProgressive = vi.fn(async (_provider: string, id: string) => `local-${id}`);
  const library = [{ id: 'liked', title: 'liked', artist: 'favourite', reaction: 1, status: 'ok', addedAt: 1, playCount: 5, lastPlayedAt: null }];
  const services = { cfg: { desktopPlaybackToken: 'secret' }, db: { prepare: () => ({ get: () => undefined, all: () => [] }) },
    lib: { listDTO: () => library, sources: () => [] }, publicMusic: { search, radio, prepareProgressive } } as unknown as Services;
  registerNativeStationRoutes(app, services);
  const headers = { 'x-mora-desktop-token': 'secret' };
  try {
    const response = await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers,
      payload: { kind: 'online', seed: { title: 'anchor', artist: 'anchor' }, anchor: 'seed', currentId: 'played', exclude: ['played'], count: 1 } });
    expect(response.statusCode).toBe(200);
    // The refill ranks around the requested track, never around the listener's liked seeds.
    expect(search.mock.calls.map(([, query]) => query)).toEqual(['anchor anchor']);
    expect(radio).toHaveBeenCalledWith('anchor', expect.anything());
    expect(response.json().entries).toHaveLength(1);
    expect(response.json().entries[0].trackId).toMatch(/^local-similar-/);
    const invalid = await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers,
      payload: { kind: 'online', anchor: 'seed', exclude: [], count: 1 } });
    expect(invalid.statusCode).toBe(400);
  } finally { await app.close(); }
});

it('rechecks committed local dislikes after a Yandex station request completes', async () => {
  const app = Fastify();
  let reaction = 0;
  const services = { cfg: { desktopPlaybackToken: 'secret' }, db: { prepare: () => ({ get: () => undefined }) },
    lib: { listDTO: () => [{ id: 'blocked', reaction }], sources: () => [] },
    providers: { yandex: { wave: async () => {
      reaction = -1;
      return { sessionId: 'session', batchId: 'batch', items: [{ trackId: 'blocked', yandexId: '42:1' }, { trackId: 'safe', yandexId: '43:1' }] };
    } } } } as unknown as Services;
  registerNativeStationRoutes(app, services);
  try {
    const response = await app.inject({ method: 'POST', url: '/internal/desktop/station-next', headers: { 'x-mora-desktop-token': 'secret' }, payload: { kind: 'yandex', exclude: [] } });
    expect(response.statusCode).toBe(200);
    expect(response.json().entries.map((e: { trackId: string }) => e.trackId)).toEqual(['safe']);
  } finally { await app.close(); }
});

it('interleaves SoundCloud related tracks into online wave and respects dislikes/spacing', async () => {
  const app = Fastify();
  const yt = (id: string, artist: string) => ({ externalId: id, title: id, artist, playable: true, audioProvider: 'youtube', duration: 180 });
  const sc = (id: string, artist: string) => ({ externalId: id, title: id, artist, playable: true, audioProvider: 'soundcloud', duration: 180 });
  const library = [
    { id: 'liked-sc', title: 'seed', artist: 'Artist A', reaction: 1, status: 'ok', addedAt: 1, playCount: 5, lastPlayedAt: null },
    { id: 'disliked-sc', title: 'sc-blocked', artist: 'Blocked Artist', reaction: -1, status: 'ok', addedAt: 1, playCount: 1, lastPlayedAt: null },
  ];
  const radio = vi.fn(async () => [yt('yt-1', 'Artist Y1'), yt('yt-2', 'Artist Y2')]);
  const radioSoundCloud = vi.fn(async () => [sc('sc-blocked', 'Blocked Artist'), sc('sc-1', 'Artist S1')]);
  const prepareProgressive = vi.fn(async (provider: string, id: string) => `${provider}-${id}`);
  const services = {
    cfg: { desktopPlaybackToken: 'secret' },
    db: { prepare: () => ({ get: () => undefined, all: () => [] }) },
    lib: {
      listDTO: () => library,
      sources: (id: string) => id === 'liked-sc' ? [{ provider: 'soundcloud', kind: 'remote', external_id: '9001' }] : [],
    },
    publicMusic: {
      search: vi.fn(async (source: string) => source === 'ytmusic' ? [yt('yt-seed', 'Artist A')] : []),
      radio,
      radioSoundCloud,
      prepareProgressive,
    },
  } as unknown as Services;
  registerNativeStationRoutes(app, services);
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/internal/desktop/station-next',
      headers: { 'x-mora-desktop-token': 'secret' },
      payload: { kind: 'online', exclude: [], count: 3 },
    });
    expect(response.statusCode).toBe(200);
    expect(radioSoundCloud).toHaveBeenCalledWith('9001', expect.any(AbortSignal));
    const ids = response.json().entries.map((e: { trackId: string }) => e.trackId);
    expect(ids).toContain('youtube-yt-1');
    expect(ids).toContain('soundcloud-sc-1');
    expect(ids).not.toContain('soundcloud-sc-blocked');
  } finally { await app.close(); }
});

it('falls back to SoundCloud recommendations in online wave when YouTube Music fails', async () => {
  const app = Fastify();
  const sc = (id: string, artist: string) => ({ externalId: id, title: id, artist, playable: true, audioProvider: 'soundcloud', duration: 200 });
  const prepareProgressive = vi.fn(async (provider: string, id: string) => `${provider}-${id}`);
  const services = {
    cfg: { desktopPlaybackToken: 'secret' },
    db: { prepare: () => ({ get: () => undefined, all: () => [] }) },
    lib: { listDTO: () => [], sources: () => [] },
    publicMusic: {
      search: vi.fn(async (source: string) => {
        if (source === 'ytmusic') throw new Error('YTM timeout');
        return [sc('101', 'SC Seed')];
      }),
      radio: vi.fn(async () => []),
      radioSoundCloud: vi.fn(async () => [sc('202', 'SC Next')]),
      prepareProgressive,
    },
  } as unknown as Services;
  registerNativeStationRoutes(app, services);
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/internal/desktop/station-next',
      headers: { 'x-mora-desktop-token': 'secret' },
      payload: { kind: 'online', seed: { title: 'track', artist: 'SC Seed' }, exclude: [], count: 2 },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().entries.map((e: { trackId: string }) => e.trackId)).toEqual(['soundcloud-101', 'soundcloud-202']);
  } finally { await app.close(); }
});
