import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { YandexLikesImport } from '../src/yandex-likes-import.ts';
import { kvGet, kvSet, q } from '../src/db.ts';
import { UnavailableYandexTrack, YandexRequestError } from '../src/providers/yandex.ts';
import type { ExternalTrack } from '../src/providers/types.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function fixture(count = 6) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-all-likes-'));
  const a = await createApp({ dataDir: dir, accessToken: null, stemsPython: null }, { startWorkers: false });
  cleanup.push(async () => { await a.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const ids = Array.from({ length: count }, (_, i) => `${1000 + i}:10`);
  const known = new Map<string, string>(); const calls: string[] = [];
  let key = 'account-one', active = 0, peak = 0, failures = false, gate: Promise<void> | null = null;
  let injected: Error | null = null, injectAt: string | undefined;
  const provider = {
    reactionSession: () => { const captured = key; return { key, current: () => key === captured, account: async () => '42', write: async () => { throw new Error('must never mutate remote likes'); } }; },
    likeIds: async () => ({ key, ids }),
    importTrack: async (track: ExternalTrack) => {
      calls.push(track.externalId); active++; peak = Math.max(peak, active);
      try {
        await (gate ?? new Promise<void>((r) => setImmediate(r)));
        if (track.externalId === 'unavailable') throw new UnavailableYandexTrack();
        if (track.externalId === 'fault') throw new Error('network');
        if (injected && (!injectAt || injectAt === track.externalId)) throw injected;
        if (failures) throw new Error('offline');
        if (!known.has(track.externalId)) known.set(track.externalId, a.services.lib.addRemote({ provider: 'yandex', externalId: track.externalId, title: track.externalId, artist: 'Fixture', duration: 180, meta: {} }).id);
        return known.get(track.externalId)!;
      } finally { active--; }
    },
  };
  const downloads: string[] = [];
  const make = () => new YandexLikesImport(a.services.db, a.services.lib, {
    ...provider, importLikedMetadata: externalId => provider.importTrack({ externalId } as ExternalTrack),
  }, a.services.events, id => downloads.push(id));
  const job = make(); cleanup.push(() => job.stop());
  return { a, ids, downloads, known, calls, job, make, inject: (error: Error | null, id?: string) => { injected = error; injectAt = id; }, peak: () => peak, account: (next: string) => { key = next; }, failures: (on: boolean) => { failures = on; }, gate: (next: Promise<void> | null) => { gate = next; } };
}

describe('durable complete Yandex likes import', () => {

  it.each([401, 403, 429, 503])('pauses the job on HTTP %i, keeping both claims retryable and respecting Retry-After', async status => {
    const f = await fixture(12);
    const time = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(time);
    try {
      const code = status === 401 ? 'auth' : status === 403 ? 'denied' : status === 429 ? 'rate_limit' : 'service';
      f.inject(new YandexRequestError(status, code, 'private provider body', [429, 503].includes(status) ? 8 : undefined));
      f.job.start();
      await f.job.settled();
      const paused = f.job.status()!;
      expect(paused).toMatchObject({ state: 'paused', total: 12, failed: 0, done: 0, preparing: 0 });
      expect(paused.message).not.toContain('private');
      expect(f.calls).toHaveLength(2);
      if (status === 429 || status === 503) {
        clock.mockReturnValue(time + 7999);
        expect(() => f.job.resume()).toThrow(/1 с/);
        expect(f.calls).toHaveLength(2);
        clock.mockReturnValue(time + 8000);
      }
      f.inject(null);
      f.job.resume();
      await f.job.settled();
      expect(f.job.status()).toMatchObject({ state: 'done', done: 12, failed: 0 });
      expect(f.calls.slice(2)).toEqual(f.ids);
    } finally { clock.mockRestore(); }
  });

  it('keeps the unseen automatic tail after throttling and resumes only uncommitted metadata', async () => {
    const f = await fixture(1);
    const time = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(time);
    try {
      kvSet(f.a.services.db, 'settings', { version: 2, yandex: { autoImportLikes: true } });
      expect(await f.job.checkNew()).toEqual([]);
      f.ids.unshift('71:10', '72:10', '73:10', '74:10');
      f.inject(new YandexRequestError(429, 'rate_limit', 'private', 4), '72:10');
      expect(await f.job.checkNew()).toEqual([f.known.get('71:10')]);
      expect(f.calls).toEqual(['71:10', '72:10']);
      expect(await f.job.checkNew()).toEqual([]);
      expect(f.calls).toHaveLength(2);
      clock.mockReturnValue(time + 4000);
      f.inject(null);
      expect(await f.job.checkNew()).toHaveLength(3);
      expect(f.calls.slice(2)).toEqual(['72:10', '73:10', '74:10']);
      expect(await f.job.checkNew()).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it.each(['cancel', 'disconnect', 'pause'] as const)('honors %s through the mobile routes with two in-flight metadata reads', async action => {
    const f = await fixture(4);
    const { services, app } = f.a;
    const p = services.providers.yandex;
    p.metadataOnlyImport = true;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let active = true;
    const signals: (AbortSignal | undefined)[] = [];
    vi.spyOn(p, 'reactionSession').mockImplementation(() => active ? {
      key: 'one', current: () => active, account: async () => '3', write: async () => { throw new Error('no feedback'); },
    } : null);
    vi.spyOn(p, 'likeIds').mockResolvedValue({ key: 'one', ids: f.ids });
    const api = p as unknown as { call: (...args: unknown[]) => Promise<unknown> };
    vi.spyOn(api, 'call').mockImplementation(async (_, path, body, _token, _form, signal) => {
      expect(path).toBe('/tracks');
      signals.push(signal as AbortSignal | undefined);
      // A late reply already in transit is still delivered to the provider.
      await wait;
      const id = (body as Record<string, string>)['track-ids'].split(':')[0];
      return [{ id, title: 'Synthetic', durationMs: 150_000, artists: [{ name: 'Fixture' }], albums: [{ id: '10' }] }];
    });
    const url = '/api/providers/yandex/likes/import';
    try {
      const start = await app.inject({ method: 'POST', url, payload: {} });
      expect(start.statusCode).toBe(200);
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      if (action === 'disconnect') {
        active = false;
        p.onReactionConnectionChanged?.();
      } else {
        const response = await app.inject({ method: 'POST', url: url + '/' + action });
        expect(response.statusCode).toBe(200);
      }
    } finally { release(); }
    await services.yandexLikesImport.settled();
    await new Promise<void>(resolve => setImmediate(resolve));
    const status = (await app.inject(url + '?envelope=1')).json().job;
    const retained = action === 'pause' ? 2 : 0;
    expect(status).toMatchObject({ state: action === 'cancel' ? 'cancelled' : 'paused',
      busy: false, preparing: 0, failed: 0, done: retained, total: 4 });
    expect(q(services.db, 'SELECT track_id FROM reactions WHERE value=1').all()).toHaveLength(retained);
    expect(q(services.db, 'SELECT id FROM tracks WHERE saved=1').all()).toHaveLength(retained);
    expect(signals.every(signal => !!signal && signal.aborted === (action !== 'pause'))).toBe(true);
    expect(signals).toHaveLength(2);
  });

  it('does not count late transport failures after cancellation or turn them into playlist entries', async () => {
    const f = await fixture(4);
    let release!: () => void;
    f.gate(new Promise<void>(resolve => { release = resolve; }));
    f.failures(true);
    const destination = f.job.start({ playlistName: 'Local fixture' })!.playlist!;
    await new Promise<void>(resolve => setImmediate(resolve));
    f.job.cancel();
    release();
    await f.job.settled();
    expect(f.job.status()).toMatchObject({ state: 'cancelled', preparing: 0, failed: 0, done: 0 });
    expect(q(f.a.services.db, 'SELECT * FROM playlist_tracks WHERE playlist_id=?').all(destination.id)).toHaveLength(0);
  });

  it.each(['paused', 'error', 'done'] as const)('recovers interrupted claims in a %s snapshot without repeating completed positions', async (state) => {
    const f = await fixture(4);
    f.job.start();
    await f.job.settled();
    const db = f.a.services.db;
    // iOS can terminate after the pause state is saved, before either in-flight task drains.
    const saved = kvGet<Record<string, unknown>>(db, 'yandex.likes-import', {});
    kvSet(db, 'yandex.likes-import', { ...saved, state });
    q(db, "UPDATE yandex_likes_import_items SET state='preparing',track_id=NULL WHERE position >= 2").run();
    f.calls.length = 0;
    const recovered = f.make();
    expect(recovered.status()).toMatchObject({ state: 'paused', preparing: 0, done: 2, total: 4 });
    recovered.resume();
    await recovered.settled();
    expect(f.calls).toEqual(f.ids.slice(2));
    expect(recovered.status()).toMatchObject({ state: 'done', preparing: 0, done: 4, total: 4 });
    expect(q(db, "SELECT 1 FROM sqlite_master WHERE type='index' AND name='yandex_import_pending'").get()).toBeTruthy();
  });

  it('separates duplicate recordings, unavailable tracks and retryable failures', async () => {
    const f = await fixture(1);
    f.ids.push(f.ids[0], 'unavailable', 'fault');
    f.job.start(); await f.job.settled();
    expect(f.job.status()).toMatchObject({ total: 4, done: 1, skipped: 2, unavailable: 1, duplicates: 1, failed: 1 });
    f.job.resume(true); await f.job.settled();
    expect(f.calls.slice(4)).toEqual(['fault']);
  });

  it('checks only new likes per account, retries failed metadata and queues downloads once', async () => {
    const f = await fixture(2);
    const enable = (autoLiked: boolean) => kvSet(f.a.services.db, 'settings', { version: 2, yandex: { autoImportLikes: true, importLikes: false }, downloads: { autoLiked } });
    enable(false);
    expect(await f.job.checkNew()).toEqual([]);
    f.ids.unshift('99:10');
    await Promise.all([f.job.checkNew(), f.job.checkNew()]);
    expect(f.calls).toEqual(['99:10']);
    expect(f.downloads).toEqual([]);
    enable(true);
    f.ids.unshift('98:10');
    f.failures(true);
    expect(await f.job.checkNew()).toEqual([]);
    f.failures(false);
    expect(await f.job.checkNew()).toEqual([f.known.get('98:10')]);
    expect(await f.job.checkNew()).toEqual([]);
    expect(f.downloads).toEqual([f.known.get('98:10')]);
    expect(f.a.services.lib.listDTO().filter(t => t.reaction === 1)).toHaveLength(2);
    f.account('other');
    f.ids.unshift('97:10');
    expect(await f.job.checkNew()).toEqual([]);
    expect(f.calls).not.toContain('97:10');
  });

  it('imports beyond both old caps with two workers and newest-first favorite order', async () => {
    const f = await fixture(401); f.job.start(); await f.job.settled();
    expect(f.job.status()).toMatchObject({ state: 'done', done: 401, total: 401, failed: 0 });
    expect(f.peak()).toBe(2);
    const liked = f.a.services.lib.listDTO().sort((a, b) => b.likedAt! - a.likedAt!);
    expect(liked.map((t) => t.title)).toEqual(f.ids);
    expect(q(f.a.services.db, 'SELECT COUNT(*) AS n FROM yandex_reaction_sync').get()).toMatchObject({ n: 0 });
  });

  it('appends liked tracks in source order without duplicating entries or changing reactions', async () => {
    const f = await fixture(4);
    const db = f.a.services.db;
    const { id } = f.a.services.lib.addRemote({ provider: 'yandex', externalId: f.ids[1], title: 'Existing', artist: 'Fixture', duration: 180, meta: {} });
    f.known.set(f.ids[1], id);
    q(db, 'INSERT INTO playlists(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run('target', 'Test playlist', 0, 0);
    q(db, 'INSERT INTO playlist_tracks(playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)').run('target', id, 0, 0);
    q(db, 'INSERT INTO reactions(track_id, value, updated_at) VALUES (?, ?, ?)').run(id, -1, 0);

    const entries = () => q(db, 'SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position').all('target');
    f.job.start({ playlistId: 'target' });
    await f.job.settled();
    expect(f.job.status()).toMatchObject({ state: 'done', done: 4, playlist: { id: 'target', name: 'Test playlist' } });
    expect(entries()).toEqual([1, 0, 2, 3].map(i => ({ track_id: f.known.get(f.ids[i]) })));
    expect(q(db, 'SELECT track_id, value FROM reactions').all()).toEqual([{ track_id: id, value: -1 }]);
    f.job.start({ playlistId: 'target' });
    await f.job.settled();
    expect(entries()).toHaveLength(4);
  });

  it('creates a new playlist and preserves the destination through pause and resume', async () => {
    const f = await fixture(4);
    let release!: () => void;
    f.gate(new Promise<void>(resolve => { release = resolve; }));
    const first = f.job.start({ playlistName: 'Новый плейлист' })!;
    await new Promise<void>(resolve => setImmediate(resolve));
    f.job.pause();
    release();
    await f.job.settled();
    const id = first.playlist?.id;
    const recovered = f.make();
    f.gate(null);
    recovered.resume();
    await recovered.settled();

    expect(recovered.status()).toMatchObject({ state: 'done', playlist: { id, name: 'Новый плейлист' } });
    expect(q(f.a.services.db, 'SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position').all(id!))
      .toEqual(f.ids.map(id => ({ track_id: f.known.get(id) })));
    expect(q(f.a.services.db, 'SELECT COUNT(*) AS n FROM reactions').get()).toMatchObject({ n: 0 });
  });

  it('finishes active tracks on pause, resumes after a restart and recovers claimed positions', async () => {
    const f = await fixture(); let release!: () => void;
    f.gate(new Promise<void>((r) => { release = r; })); f.job.start();
    await new Promise<void>((r) => setImmediate(r)); f.job.pause(); release(); await f.job.settled();
    expect(f.job.status()).toMatchObject({ state: 'paused', done: 2 });
    const saved = kvGet<any>(f.a.services.db, 'yandex.likes-import', null);
    saved.state = 'running'; kvSet(f.a.services.db, 'yandex.likes-import', saved);
    q(f.a.services.db, "UPDATE yandex_likes_import_items SET state='preparing' WHERE position=2").run();
    const recovered = f.make(); f.gate(null);
    expect(recovered.status()).toMatchObject({ state: 'paused', preparing: 0, done: 2 });
    recovered.resume(); await recovered.settled();
    expect(recovered.status()).toMatchObject({ state: 'done', done: 6 });
    expect(f.calls.filter((id) => id === f.ids[0])).toHaveLength(1);
  });

  it('pauses on repeated failures, then retries only failed and pending positions', async () => {
    const f = await fixture(8); f.failures(true); f.job.start(); await f.job.settled();
    expect(f.job.status()?.state).toBe('paused');
    expect(f.calls.length).toBeLessThan(8);
    f.failures(false); f.job.resume(true); await f.job.settled();
    expect(f.job.status()).toMatchObject({ state: 'done', done: 8, failed: 0 });
  });

  it('does not publish favorites into another account and preserves reactions changed during import', async () => {
    const f = await fixture(2); let release!: () => void;
    f.gate(new Promise<void>((r) => { release = r; })); f.job.start();
    await new Promise<void>((r) => setImmediate(r)); f.account('another'); release(); await f.job.settled();
    expect(f.job.status()).toMatchObject({ state: 'paused', done: 0 });
    expect(() => f.job.resume()).toThrow('аккаунт');
    f.account('account-one'); f.gate(null);
    const id = f.known.get(f.ids[0])!;
    q(f.a.services.db, 'INSERT INTO reactions(track_id,value,updated_at) VALUES (?,-1,?)').run(id, Date.now() + 100);
    f.job.resume(); await f.job.settled();
    expect(f.job.status()).toMatchObject({ state: 'done', done: 1, skipped: 1 });
    expect(f.a.services.lib.listDTO().find((t) => t.id === id)?.reaction).toBe(-1);
  });

  it('allows ending an old account job and starting a fresh snapshot without deleting songs', async () => {
    const f = await fixture(2); let release!: () => void;
    f.gate(new Promise<void>((r) => { release = r; })); f.job.start();
    await new Promise<void>((r) => setImmediate(r)); f.job.pause(); release(); await f.job.settled();
    const first = f.job.status()!.id;
    f.job.cancel(); expect(f.job.status()?.state).toBe('cancelled');
    f.gate(null);
    f.account('another'); f.job.start(); await f.job.settled();
    expect(f.job.status()).toMatchObject({ state: 'done', done: 2 });
    expect(f.job.status()!.id).not.toBe(first);
    expect(f.a.services.lib.all()).toHaveLength(2);
  });

  it('refuses to start or resume while likes import is switched off in the integration settings', async () => {
    const f = await fixture(2);
    kvSet(f.a.services.db, 'settings', { yandex: { importLikes: false }, version: 2 });
    expect(() => f.job.start()).toThrow('выключен в настройках источников');
    expect(f.job.status()).toBeNull();
    kvSet(f.a.services.db, 'settings', { yandex: { importLikes: true }, version: 2 });
    f.job.start(); await f.job.settled();
    expect(f.job.status()).toMatchObject({ state: 'done', done: 2 });
    kvSet(f.a.services.db, 'settings', { yandex: { importLikes: false }, version: 2 });
    expect(() => f.job.resume()).toThrow('выключен в настройках источников');
  });
});
