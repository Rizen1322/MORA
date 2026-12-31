import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import type { Services } from '../src/app.ts';
vi.mock('../src/automix.ts', () => ({ getSettings: () => ({ automix: { enabled: true } }) }));
import { nativeSources, registerNativeSources } from '../src/native-sources.ts';

it('hands off the whole known queue rather than just the next two songs, preserving order', async () => {
  const resolve = vi.fn(async (source: { external_id: string }) => ({ kind: 'direct', url: `https://audio.test/${source.external_id}.mp3` }));
  const services = { db: {}, lib: {
    get: () => null,
    media: (id: string) => ({ id, duration: 180, content_hash: id, provider: 'test', title: id, artist: 'artist', cover_id: null }),
    sources: (id: string) => [{ provider: 'test', kind: 'remote', external_id: id, meta: '{}' }],
    mixingPolicy: new Map([['test', true]]),
  }, automix: { ratingStats: () => ({ version: 'listener-test', features: {} }) }, providers: { get: () => ({ nativeSource: resolve }) }, analysis: { get: () => null }, publicMusic: { cachedAudioPath: () => null } } as unknown as Services;
  const entries = Array.from({ length: 8 }, (_, i) => ({ trackId: `track${i}`, entryId: `entry${i}`, file: i + 10 }));
  const manifest = await nativeSources(services, entries, 'previous');
  expect(manifest.items.map(t => t.entryId)).toEqual(entries.map(e => e.entryId));
  expect(resolve).toHaveBeenCalledTimes(8);
  expect(manifest.items.every(t => t.source.kind === 'direct')).toBe(true);
  expect(manifest.items.map(t => t.recordingId)).toEqual(entries.map(e => e.trackId));
  expect(manifest.feedback).toEqual({ version: 'listener-test', features: {} });
});
it('rejects malformed queue file keys before querying any provider', async () => {
  await expect(nativeSources({} as Services, [{ trackId: 'x', entryId: 'x', file: -1 }], 'x')).rejects.toThrow('Неверная очередь');
});

it('skips a deleted or zero-duration future track without losing valid occurrences', async () => {
  const services = svc(async () => ({ kind: 'direct', url: 'https://audio.test/live.mp3' }));
  const original = services.lib.media.bind(services.lib);
  vi.spyOn(services.lib, 'media').mockImplementation(id => {
    const track = original(id);
    return id === 'deleted' ? null : id === 'empty' && track ? { ...track, duration: 0 } : track;
  });
  const tracks = ['deleted', 'live', 'empty', 'live'];
  const manifest = await nativeSources(services, tracks.map((trackId, file) => ({ trackId, file, entryId: String(file) })), 'current');
  expect(manifest.items.map(item => item.entryId)).toEqual(['1', '3']);
});

afterEach(() => { vi.useRealTimers(); });
const svc = (resolve: (source: { external_id: string }) => Promise<unknown>) => ({ db: {}, lib: {
  get: () => null,
  media: (id: string) => ({ id, duration: 180, content_hash: id, provider: 'test', title: id, artist: 'artist', cover_id: null }),
  sources: (id: string) => [{ provider: 'test', kind: 'remote', external_id: id, meta: '{}' }],
  mixingPolicy: new Map([['test', true]]),
}, automix: { ratingStats: () => ({ version: 'listener-test', features: {} }) }, providers: { get: () => ({ nativeSource: resolve }) }, analysis: { get: () => null }, publicMusic: { cachedAudioPath: () => null } } as unknown as Services);
const list = (n: number) => Array.from({ length: n }, (_, i) => ({ trackId: `t${i}`, entryId: `e${i}`, file: i }));
it('keeps the next Wave item when the audible native download has no library row', async () => {
  const resolve = vi.fn(async () => ({ kind: 'direct', url: 'https://audio.test/next.mp3' }));
  const services = svc(resolve);
  const media = services.lib.media.bind(services.lib);
  vi.spyOn(services.lib, 'media').mockImplementation(id => id === 'orphan' ? null : media(id));
  const app = Fastify();
  registerNativeSources(app, services);
  const handoff = (nativeFiles: string[], offlineOnly = false) => app.inject({
    method: 'POST', url: '/api/mobile/native-sources',
    payload: { entries: list(1), previousId: 'orphan', nativeFiles, offlineOnly },
  });
  try {
    expect((await handoff([], true)).statusCode).toBe(409); // A genuinely missing anchor is still an error.
    resolve.mockClear();
    const local = await handoff(['orphan', 't0'], true);
    expect(local.statusCode).toBe(200);
    expect(local.json().items[0].source).toEqual({ kind: 'upload', trackId: 't0' });
    expect(resolve).not.toHaveBeenCalled();
    const recovered = await handoff(['orphan']);
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({
      previous: { trackId: 'orphan', mixingAllowed: false },
      items: [{ entryId: 'e0', trackId: 't0', source: { kind: 'direct' } }],
    });
    expect(resolve).toHaveBeenCalledOnce();
  } finally { await app.close(); }
});

it('uses completed native downloads without contacting the remote provider', async () => {
  const resolve = vi.fn(async () => { throw Error('offline'); });
  const manifest = await nativeSources(svc(resolve), list(1), 't0', ['t0']);
  expect(resolve).not.toHaveBeenCalled();
  expect(manifest.items[0].source).toEqual({ kind: 'upload', trackId: 't0' });
});
it('omits remote tracks from an offline native handoff, even with cached stream URLs', async () => {
  const resolve = vi.fn(async () => ({ kind: 'direct', url: 'https://audio.test/stream.mp3' }));
  const services = svc(resolve);
  await nativeSources(services, list(2), 't0');
  resolve.mockClear();
  const manifest = await nativeSources(services, list(3), 't0', ['t0'], true);
  expect(resolve).not.toHaveBeenCalled();
  expect(manifest.items.map(item => item.trackId)).toEqual(['t0']);
});
it('drops failed and hung entries, keeping queue order', async () => {
  vi.useFakeTimers();
  const services = svc(async ({ external_id }) => {
    if (external_id === 't1') throw Error('dead');
    if (external_id === 't3') return new Promise(() => {});
    return { kind: 'direct', url: `https://audio.test/${external_id}.mp3` };
  });
  const result = nativeSources(services, list(5), 'previous');
  await vi.advanceTimersByTimeAsync(20000);
  expect((await result).items.map(t => t.entryId)).toEqual(['e0', 'e2', 'e4']);
});
it('resolves at most four entries at once, in queue order', async () => {
  let active = 0, peak = 0;
  const started: string[] = [];
  const services = svc(async ({ external_id }) => {
    started.push(external_id); peak = Math.max(peak, ++active);
    await new Promise(r => setTimeout(r, 5)); active--;
    return { kind: 'direct', url: 'https://audio.test/x.mp3' };
  });
  await nativeSources(services, list(10), 'previous');
  expect(peak).toBe(4);
  expect(started.slice(0, 4)).toEqual(['t0', 't1', 't2', 't3']);
});

it('reuses resolved remote sources across growing handoffs', async () => {
  const resolve = vi.fn(async (source: { external_id: string }) => ({ kind: 'direct', url: `https://audio.test/${source.external_id}.mp3` }));
  const services = svc(resolve);
  const list = (n: number) => Array.from({ length: n }, (_, i) => ({ trackId: `t${i}`, entryId: `e${i}`, file: i }));
  await nativeSources(services, list(4), 'previous');
  await nativeSources(services, list(8), 'previous');
  expect(resolve).toHaveBeenCalledTimes(8);
});

it('plays a downloaded Yandex track from disk instead of streaming it again', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-native-yandex-'));
  const hash = 'c'.repeat(64);
  fs.mkdirSync(path.join(dataDir, 'remote', 'yandex'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'remote', 'yandex', `${hash}.mp3`), Buffer.alloc(16));
  const resolve = vi.fn(async () => ({ kind: 'direct', url: 'https://audio.test/stream.mp3' }));
  const services = { cfg: { dataDir }, db: {}, lib: {
    get: () => null,
    media: (id: string) => ({ id, duration: 180, content_hash: hash, provider: 'yandex', title: id, artist: 'artist', cover_id: null }),
    sources: (id: string) => [{ provider: 'yandex', kind: 'remote', external_id: id, meta: '{}' }],
    mixingPolicy: new Map([['yandex', true]]),
  }, automix: { ratingStats: () => ({ version: 'listener-test', features: {} }) }, providers: { get: () => ({ nativeSource: resolve }) }, analysis: { get: () => null }, publicMusic: { cachedAudioPath: () => null } } as unknown as Services;
  try {
    const manifest = await nativeSources(services, [{ trackId: 'track1', entryId: 'entry1', file: 1 }], 'track1');
    expect(manifest.items[0].source).toEqual({ kind: 'upload', trackId: 'track1' });
    expect(resolve).not.toHaveBeenCalled();
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

it('replaces audio while keeping the original title, artist and artwork', async () => {
  const services = svc(async () => ({ kind: 'direct', url: 'https://audio.test/new.mp3' }));
  services.lib.get = vi.fn(() => ({ id: 'original', title: 'Original title', artist: 'Original artist', cover_id: null })) as any;
  services.lib.media = vi.fn(() => ({ id: 'replacement', title: 'Remix title', artist: 'Remixer', provider: 'test', duration: 240, content_hash: 'replacement', cover_id: null })) as any;
  services.lib.sources = vi.fn((id: string) => [{ kind: 'remote', provider: 'test', external_id: id,
    meta: JSON.stringify({ coverUrl: id === 'original' ? 'https://covers.test/original.jpg' : 'https://covers.test/remix.jpg' }) }]) as any;
  const manifest = await nativeSources(services, [{ trackId: 'original', entryId: 'entry', file: 1 }], 'original');
  expect(manifest.items[0]).toMatchObject({ trackId: 'original', recordingId: 'replacement', title: 'Original title', artist: 'Original artist', duration: 240, coverUrl: 'https://covers.test/original.jpg', source: { url: 'https://audio.test/new.mp3' } });
});
it('hands off a bound local recording by its virtual server path', async () => {
  const resolve = vi.fn(async () => { throw Error('must stay offline'); });
  const services = svc(resolve);
  services.lib.get = vi.fn(() => ({ id: 'original', title: 'Original', artist: 'Artist', cover_id: null })) as any;
  services.lib.media = vi.fn(() => ({ id: 'replacement', title: 'Replacement', artist: '', provider: 'local',
    duration: 240, content_hash: 'replacement', cover_id: null })) as any;
  services.lib.sources = vi.fn(() => [{ kind: 'managed', path: '/data/library/song.mp3' }]) as any;
  const stat = vi.spyOn(fs.promises, 'stat').mockResolvedValue({ isFile: () => true } as any);
  try {
    const manifest = await nativeSources(services, [{ trackId: 'original', entryId: 'entry', file: 7 }], 'original', ['original']);
    expect(manifest.items[0]).toMatchObject({ trackId: 'original', recordingId: 'replacement', title: 'Original', duration: 240,
      source: { kind: 'upload', trackId: 'replacement', serverPath: '/data/library/song.mp3' } });
    expect(resolve).not.toHaveBeenCalled();
  } finally { stat.mockRestore(); }
});

it('accepts a failed restored URL only from the native client and only for an audited repository', async () => {
  const g = globalThis as { moraHost?: { internalToken?: string } };
  const prevHost = g.moraHost;
  const failed: string[] = [];
  const app = Fastify();
  registerNativeSources(app, { providers: { yandex: {
    failUncensored: (url: unknown) => {
      if (typeof url !== 'string' || !url.startsWith('https://raw.githubusercontent.com/Hazzz895/FckCensorData/')) return false;
      failed.push(url); return true;
    },
  } } } as unknown as Services);
  g.moraHost = { internalToken: 'secret-mobile-token' };
  const url = 'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/123';
  try {
    expect((await app.inject({ method: 'POST', url: '/api/mobile/yandex-substitute-failed', payload: { url } })).statusCode).toBe(403);
    const ok = await app.inject({ method: 'POST', url: '/api/mobile/yandex-substitute-failed',
      headers: { 'x-mora-native': 'secret-mobile-token' }, payload: { url } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(failed).toEqual([url]);
    const bad = await app.inject({ method: 'POST', url: '/api/mobile/yandex-substitute-failed',
      headers: { 'x-mora-native': 'secret-mobile-token' }, payload: { url: 'https://evil.example/tracks/123' } });
    expect(bad.statusCode).toBe(400);
  } finally {
    await app.close();
    g.moraHost = prevHost;
  }
});

it('serves yandex credentials only when x-mora-native matches moraHost.internalToken', async () => {
  const g = globalThis as { moraHost?: { internalToken?: string } };
  const prevHost = g.moraHost;
  let creds: { token: string; apiBase: string } | null = null;
  const app = Fastify();
  registerNativeSources(app, { providers: { yandex: { nativeCredentials: () => creds } } } as unknown as Services);
  g.moraHost = { internalToken: 'secret-mobile-token' };
  try {
    expect((await app.inject('/api/mobile/yandex-credentials')).statusCode).toBe(403);
    expect((await app.inject('/api/mobile/yandex-link')).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/mobile/yandex-credentials', headers: { 'x-mora-native': 'wrong' } })).statusCode).toBe(403);
    const missing = await app.inject({ url: '/api/mobile/yandex-credentials', headers: { 'x-mora-native': 'secret-mobile-token' } });
    expect(missing.statusCode).toBe(409);
    const link = { url: '/api/mobile/yandex-link', headers: { 'x-mora-native': 'secret-mobile-token' } };
    expect((await app.inject(link)).json()).toEqual({ linked: false });
    creds = { token: 'oauth-123', apiBase: 'https://api.music.yandex.net' };
    const ok = await app.inject({ url: '/api/mobile/yandex-credentials', headers: { 'x-mora-native': 'secret-mobile-token' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.json()).toEqual({ token: 'oauth-123', apiBase: 'https://api.music.yandex.net' });
    const linked = await app.inject(link);
    expect(linked.headers['cache-control']).toBe('no-store');
    expect(linked.json()).toEqual({ linked: true });
  } finally {
    await app.close();
    g.moraHost = prevHost;
  }
});

it('shares in-flight URL resolution between overlapping native queue updates', async () => {
  const resolve = vi.fn(async () => ({ kind: 'direct', url: 'https://audio.test/stream.mp3' }));
  const s = svc(resolve);
  const [a, b] = await Promise.all([nativeSources(s, list(1), 't0'), nativeSources(s, list(1), 't0')]);
  expect(a.items[0].source).toEqual(b.items[0].source);
  expect(resolve).toHaveBeenCalledTimes(1);
});
