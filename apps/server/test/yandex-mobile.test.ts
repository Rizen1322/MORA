import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { PRIORITY } from '../src/analysis.ts';
import type { SourceRow } from '../src/library.ts';
import { registerNativeSources } from '../src/native-sources.ts';

vi.hoisted(() => { process.env.AUTOMIX_SECRET_KEY = '2a'.repeat(32); });

it('cancels the disconnected native Wave request without aborting the current one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-yandex-cancel-'));
  const app = await createApp({ dataDir: dir, port: 0, accessToken: null, stemsPython: null }, { startWorkers: false });
  try {
    vi.stubGlobal('moraHost', { internalToken: 'internal-fixture' });
    const provider = app.services.providers.yandex;
    provider.metadataOnlyImport = true;
    const client = new AbortController();
    const wave = vi.spyOn(provider, 'wave').mockImplementationOnce(async (_sid, _queue, options) => {
      client.abort();
      const signal = options?.signal;
      if (signal) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      throw new Error('cancelled');
    }).mockResolvedValue({ sessionId: 'live', batchId: null, items: [] });
    const origin = await app.app.listen({ host: '127.0.0.1', port: 0 });
    const url = '/api/providers/yandex/wave';
    const headers = { 'x-mora-native': 'internal-fixture', 'content-type': 'application/json' };
    await expect(fetch(origin + url, { method: 'POST', headers, body: '{}', signal: client.signal })).rejects.toThrow();
    const next = await app.app.inject({ method: 'POST', url, headers, payload: {} });
    expect(next.json().sessionId).toBe('live');
    await vi.waitFor(() => expect(wave.mock.calls[0][2]?.signal?.aborted).toBe(true));
    expect(wave.mock.calls[1][2]?.signal?.aborted).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps like dates and reuses wave metadata on iPhone without downloading audio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-yandex-mobile-'));
  const previous = process.env.YANDEX_API_BASE, paths: string[] = [];
  const fixture = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost'); paths.push(url.pathname);
    res.setHeader('content-type', 'application/json');
    const send = (result: unknown) => res.end(JSON.stringify({ result }));
    if (url.pathname === '/account/status') return send({ account: { uid: 42 } });
    if (url.pathname === '/users/42/likes/tracks') return send({ library: { tracks: [
      { id: '101', albumId: '10', timestamp: '2025-01-01T00:00:00Z' },
      { id: '102', albumId: '10', timestamp: '2026-01-01T00:00:00Z' },
    ] } });
    if (url.pathname === '/tracks') return send([{ id: 103, albums: [{ id: 10, coverUri: 'avatars.yandex.net/stale/%%' }],
      coverUri: 'avatars.yandex.net/fresh/%%' }]);
    if (url.pathname === '/rotor/session/new') return send({ radioSessionId: 'fixture', sequence: [{ track: {
      id: '103:10', title: 'Mobile wave', durationMs: 180000, available: true,
      artists: [{ name: 'Artist' }], albums: [{ id: 10, title: 'Album' }],
    } }] });
    res.statusCode = 404; send(null);
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  process.env.YANDEX_API_BASE = `http://127.0.0.1:${(fixture.address() as any).port}`;
  const app = await createApp({ dataDir: dir, port: 0, accessToken: null, stemsPython: null }, { startWorkers: false });
  try {
    registerNativeSources(app.app, app.services);
    await app.app.inject({ method: 'POST', url: '/api/providers/yandex/connect', payload: { secret: { token: 'fixture-token' } } });
    const provider = app.services.providers.yandex;
    expect((await provider.likeIds()).ids).toEqual(['102:10', '101:10']);
    provider.metadataOnlyImport = true;
    const duplicate = app.services.lib.addRemote({ provider: 'youtube', externalId: 'video123456',
      title: 'Mobile wave', artist: 'Artist', duration: 180, meta: {} });
    const wave = await provider.wave();
    expect(wave.items[0].yandexId).toBe('103:10');
    expect(wave.items[0].trackId).not.toBe(duplicate.id);
    expect(app.services.lib.sources(wave.items[0].trackId!)).toContainEqual(
      expect.objectContaining({ provider: 'yandex', external_id: '103:10' }));
    expect(wave.items[0].trackId).toBeTruthy();
    expect(app.services.lib.get(wave.items[0].trackId!)?.title).toBe('Mobile wave');
    expect(paths).not.toContain('/tracks');
    expect(paths.some(p => p.includes('download-info'))).toBe(false);
    const substitutes = ['https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/103'];
    (provider as unknown as { uncensored: { nativeCandidates(id: string): Promise<string[]>; failedUrl(url: string): void } }).uncensored = {
      nativeCandidates: async (id: string) => id === '103' ? substitutes : [],
      failedUrl: () => {},
    };
    const descriptor = { kind: 'yandex', externalId: '103:10', substitutes };
    expect(await provider.nativeSource({ external_id: '103:10' } as SourceRow)).toEqual(descriptor);
    const trackId = wave.items[0].trackId!;
    const payload = { previousId: trackId, entries: [{ trackId, entryId: 'entry', file: 0 }] };
    const handoff = () => app.app.inject({ method: 'POST', url: '/api/mobile/native-sources', payload });
    const worker = await handoff();
    expect(worker.json().items[0].source).toEqual({ kind: 'upload', trackId });
    expect(worker.body).not.toContain('fixture-token');

    vi.stubGlobal('moraHost', { internalToken: 'internal-fixture' });
    const prioritize = vi.spyOn(app.services.analysis, 'prioritize');
    const request = { method: 'POST' as const, url: '/api/providers/yandex/wave', payload: { count: 1 } };
    const nativeWave = await app.app.inject({ ...request, headers: { 'x-mora-native': 'internal-fixture' } });
    expect(nativeWave.statusCode).toBe(200);
    expect(nativeWave.json().items[0].trackId).toBe(trackId);
    expect(prioritize).not.toHaveBeenCalled();
    expect((await app.app.inject(request)).statusCode).toBe(200);
    expect(prioritize).toHaveBeenCalledWith([trackId], PRIORITY.wave);
    prioritize.mockRestore();

    const web = await handoff();
    expect(web.headers['cache-control']).toBe('no-store');
    expect(web.json().items[0].source).toEqual(descriptor);
    expect(web.json().items[0].mixingAllowed).toBe(true);
    expect(web.body).not.toContain('fixture-token');
    const audio = (provider as unknown as { audio: { cover(url: string): Promise<{ data: Buffer; type: string } | null> } }).audio;
    const cover = vi.spyOn(audio, 'cover').mockImplementation(async url => url.includes('/fresh/')
      ? { data: Buffer.from('fixture'), type: 'image/jpeg' } : null);
    expect((await app.app.inject('/api/tracks/' + trackId + '/cover')).statusCode).toBe(200);
    expect(cover.mock.calls.map(([url]) => url)).toEqual(['https://avatars.yandex.net/stale/400x400', 'https://avatars.yandex.net/fresh/400x400']);
    cover.mockRestore();
    const likes = '/api/providers/yandex/likes/import';
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const importTrack = vi.spyOn(provider, 'importTrack').mockImplementation(async track => {
      if (track.externalId === '101:10') await pending;
      return app.services.lib.addRemote({ provider: 'yandex', externalId: track.externalId,
        title: track.externalId, artist: 'Fixture', duration: 180, meta: {} }).id;
    });
    try {
      expect((await app.app.inject({ method: 'POST', url: likes })).statusCode).toBe(200);
      await vi.waitFor(async () => {
        expect((await app.app.inject(likes + '?envelope=1')).json().job).toMatchObject({ state: 'running', total: 2, done: 1 });
      });
    } finally { resume(); await app.services.yandexLikesImport.settled(); importTrack.mockRestore(); }
    expect((await app.app.inject(likes + '?envelope=1')).json().job).toMatchObject({ state: 'done', done: 2 });
    const credentials = '/api/mobile/yandex-credentials';
    const rejected = await app.app.inject({ url: credentials, headers: { 'x-mora-native': 'from-the-page' } });
    expect(rejected.statusCode).toBe(403);
    expect(rejected.body).not.toContain('fixture-token');
    const native = await app.app.inject({ url: credentials, headers: { 'x-mora-native': 'internal-fixture' } });
    expect(native.headers['cache-control']).toBe('no-store');
    expect(native.json()).toEqual({ token: 'fixture-token', apiBase: process.env.YANDEX_API_BASE });
    expect((await app.app.inject({ method: 'POST', url: '/api/providers/yandex/disconnect' })).statusCode).toBe(403);
    expect((await app.app.inject({ method: 'POST', url: '/api/providers/yandex/connect', payload: { secret: { token: 'page-token' } } })).statusCode).toBe(403);
    expect((await app.app.inject({ method: 'POST', url: '/api/providers/yandex/disconnect', headers: { 'x-mora-native': 'internal-fixture' } })).statusCode).toBe(200);
    expect((await handoff()).json().items).toEqual([]);
    expect((await app.app.inject({ url: credentials, headers: { 'x-mora-native': 'internal-fixture' } })).statusCode).toBe(409);
    expect(provider.failUncensored(substitutes[0])).toBe(true);
    expect(provider.failUncensored('https://evil.example/tracks/103')).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await app.close(); fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    if (previous === undefined) delete process.env.YANDEX_API_BASE; else process.env.YANDEX_API_BASE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('preserves Wave failure categories and respects an account-scoped Retry-After on the native route', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-yandex-errors-'));
  const previous = process.env.YANDEX_API_BASE;
  let status = 200, retryAfter: string | null = null, calls = 0, checks = 0;
  const fixture = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/account/status') {
      checks++;
      res.end(JSON.stringify({ result: { account: { uid: 13 } } }));
      return;
    }
    calls++;
    res.statusCode = status;
    if (retryAfter != null) res.setHeader('retry-after', retryAfter);
    res.end(JSON.stringify(status === 200 ? { result: { radioSessionId: 'r', sequence: [] } } :
      { error: { name: 'fixture', message: 'private-upstream-details' } }));
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  process.env.YANDEX_API_BASE = 'http://127.0.0.1:' + (fixture.address() as { port: number }).port;
  const app = await createApp({ dataDir: dir, port: 0, accessToken: null, stemsPython: null }, { startWorkers: false });
  try {
    const connect = () => app.app.inject({ method: 'POST', url: '/api/providers/yandex/connect', payload: { secret: { token: 'demo-secret' } } });
    const linked = await connect();
    expect(linked.statusCode).toBe(200);
    expect(linked.json().info.status).toBe('connected');
    expect.soft(checks).toBe(1);
    app.services.providers.yandex.metadataOnlyImport = true;
    vi.stubGlobal('moraHost', { internalToken: 'internal-fixture' });
    const request = () => app.app.inject({ method: 'POST', url: '/api/providers/yandex/wave',
      headers: { 'x-mora-native': 'internal-fixture' }, payload: { count: 2 } });
    for (const [http, code] of [[401, 'auth'], [403, 'denied'], [503, 'service']] as const) {
      status = http;
      const error = await request();
      expect.soft(error.statusCode).toBe(http);
      expect.soft(error.json().providerCode).toBe(code);
      expect(error.body).not.toContain('private-upstream-details');
      expect(error.body).not.toContain('demo-secret');
    }
    const now = vi.spyOn(Date, 'now');
    let clock = Date.UTC(2026, 5, 2, 12);
    now.mockImplementation(() => clock);
    for (const [http, header, seconds] of [[429, '23', 23], [503, new Date(clock + 60_000).toUTCString(), 36],
      [429, '1.5', 12], [429, null, 12]] as const) {
      status = http; retryAfter = header;
      const before = calls;
      const first = await request();
      expect.soft(first.statusCode).toBe(http);
      expect.soft(first.json().retryAfterSeconds).toBe(seconds);
      expect.soft(first.headers['retry-after']).toBe(String(seconds));
      clock += 1_000;
      const second = await request();
      expect.soft(second.statusCode).toBe(http);
      expect.soft(second.json().retryAfterSeconds).toBe(seconds - 1);
      expect.soft(calls - before).toBe(1);
      clock += seconds * 1000;
      status = 200; retryAfter = null;
      expect((await request()).statusCode).toBe(200);
    }
    status = 429; retryAfter = '60';
    await request();
    vi.unstubAllGlobals();
    expect((await connect()).statusCode).toBe(200);
    status = 200; retryAfter = null;
    expect((await request()).statusCode).toBe(200);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await app.close();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    if (previous === undefined) delete process.env.YANDEX_API_BASE; else process.env.YANDEX_API_BASE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
