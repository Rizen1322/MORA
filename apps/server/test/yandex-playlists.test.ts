import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { q } from '../src/db.ts';

it('imports a confirmed Yandex playlist in order, preserving repeats and unavailable slots', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-yandex-playlists-'));
  const previous = process.env.YANDEX_API_BASE, paths: string[] = [];
  const sharedId = 'lk.53b48352-f222-4622-9e67-716f5778e187';
  let original = [107, 108, 107];
  const fixture = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost'); paths.push(url.pathname);
    const json = (result: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ result })); };
    if (req.headers.authorization !== 'OAuth playlist-test-token') { res.statusCode = 401; return json(null); }
    if (url.pathname === '/account/status') return json({ account: { uid: 42 } });
    if (url.pathname === '/users/42/playlists/list') return json([{ kind: 7, title: 'Вечер', trackCount: 3 }]);
    if (url.pathname === '/users/42/playlists/7' || url.pathname === '/users/alexand3r.l3b/playlists/1014') return json({
      title: 'Вечер', trackCount: original.length, tracks: original.map(id => ({ id, albumId: '10' })),
    });
    if (url.pathname === `/playlist/${sharedId}`) return json({
      title: 'По ссылке', trackCount: 1, tracks: [{ id: '107', track: {
        id: '107', title: 'Трек 107', durationMs: 180000, available: true, artists: [{ name: 'Артист' }], albums: [{ id: 10, title: 'Альбом' }],
      } }],
    });
    if (url.pathname === '/tracks') return json([107, 108, 109].map(id => ({ id, title: 'Трек ' + id, durationMs: 180000, available: id !== 108, artists: [{ name: 'Артист' }], albums: [{ id: 10, title: 'Альбом' }] })));
    res.statusCode = 404; json(null);
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  process.env.YANDEX_API_BASE = `http://127.0.0.1:${(fixture.address() as any).port}`;
  const app = await createApp({ dataDir: dir, port: 0, accessToken: null, stemsPython: null }, { startWorkers: false });
  try {
    await app.app.inject({ method: 'POST', url: '/api/providers/yandex/connect', payload: { secret: { token: 'playlist-test-token' } } });
    expect((await app.app.inject('/api/providers/yandex/playlists')).json().playlists).toEqual([{ kind: '7', name: 'Вечер', count: 3 }]);
    const imported = await app.app.inject({ method: 'POST', url: '/api/providers/yandex/playlists/7/import' });
    expect(imported.statusCode, imported.body).toBe(200);
    expect(imported.json().unavailable).toBe(1);
    const list = (await app.app.inject('/api/playlists/' + imported.json().id)).json();
    expect(list.entries).toHaveLength(3);
    expect(list.entries[0].trackId).toBe(list.entries[2].trackId);
    expect(app.services.lib.get(list.entries[1].trackId)?.status).toBe('missing');
    const url = 'https://music.yandex.ru/users/alexand3r.l3b/playlists/1014';
    const read = await app.app.inject({ method: 'POST', url: '/api/imports', payload: { url: url + '?ref_id=fixture' } });
    expect(read.statusCode, read.body).toBe(200);
    const preview = read.json();
    expect(preview).toMatchObject({ name: 'Вечер', source: 'yandex', state: 'ready' });
    expect(preview.rows.map((row: { status: string }) => row.status)).toEqual(['matched', 'missing', 'matched']);
    const repeated = await app.app.inject({ method: 'POST', url: '/api/imports', payload: { url } });
    expect(repeated.json().id).toBe(preview.id);
    const created = await app.app.inject({ method: 'POST', url: `/api/imports/${preview.id}/playlist` });
    expect(created.statusCode, created.body).toBe(200);
    const copy = (await app.app.inject('/api/playlists/' + created.json().playlistId)).json();
    expect(copy.entries.map((entry: { trackId: string }) => entry.trackId)).toEqual([list.entries[0].trackId, list.entries[0].trackId]);
    expect(paths.filter(path => path === '/users/alexand3r.l3b/playlists/1014')).toHaveLength(1);
    const detailRequests = paths.filter(path => path === '/tracks').length;
    const shared = await app.app.inject({ method: 'POST', url: '/api/imports',
      payload: { url: `https://music.yandex.ru/playlists/${sharedId}` } });
    expect(shared.statusCode, shared.body).toBe(200);
    expect(shared.json()).toMatchObject({ name: 'По ссылке', source: 'yandex', rows: [{ status: 'matched' }] });
    expect(paths.filter(path => path === '/tracks')).toHaveLength(detailRequests);
    const savedId = list.id as string;
    const libraryOnly = app.services.lib.addRemote({ provider: 'youtube', externalId: 'test-local', title: 'Вручную', artist: '', duration: 180, meta: {} });
    const playlistUrl = '/api/playlists/' + savedId;
    const fetchPreview = async () => app.app.inject({ method: 'POST', url: playlistUrl + '/yandex-refresh/preview' });
    const applyPreview = async (previewId: string) => app.app.inject({ method: 'POST', url: playlistUrl + '/yandex-refresh/apply', payload: { previewId } });
    original = [109, 107, 107, 107];
    const first = await fetchPreview();
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      linking: false, removed: [{ title: 'Трек 108', position: 2 }],
      added: [{ title: 'Трек 109', position: 1 }, { title: 'Трек 107', position: 4 }], local: 0,
    });
    expect((await app.app.inject(playlistUrl)).json().entries).toEqual(list.entries);
    expect(app.services.lib.tracksBySource('yandex', '109:10')[0].saved).toBe(0);
    const appended = await app.app.inject({ method: 'POST', url: playlistUrl + '/tracks', payload: { trackIds: [libraryOnly.id] } });
    expect(appended.statusCode).toBe(200);
    const localEntry = (await app.app.inject(playlistUrl)).json().entries.at(-1).entryId;
    await app.app.inject({ method: 'PUT', url: playlistUrl + '/order', payload: {
      entryIds: [list.entries[0].entryId, localEntry, list.entries[1].entryId, list.entries[2].entryId],
    } });
    expect((await applyPreview(first.json().id)).statusCode).toBe(409);
    const second = await fetchPreview();
    expect(second.json().local).toBe(1);
    expect((await applyPreview(second.json().id)).statusCode).toBe(200);
    const updated = (await app.app.inject(playlistUrl)).json();
    expect(updated.entries.map((entry: { entryId: number }) => entry.entryId).slice(1, 4)).toEqual([localEntry, list.entries[0].entryId, list.entries[2].entryId]);
    expect(updated.entries[1].trackId).toBe(libraryOnly.id);
    expect(app.services.lib.tracksBySource('yandex', '109:10')[0].saved).toBe(1);
    expect((await applyPreview(second.json().id)).statusCode).toBe(409);
    original = [107, 109, 107, 107];
    const reordered = await fetchPreview();
    expect(reordered.json().moved).toEqual([
      { title: 'Трек 107', artist: 'Артист', from: 2, to: 1 }, { title: 'Трек 109', artist: 'Артист', from: 1, to: 2 },
    ]);
    expect((await applyPreview(reordered.json().id)).statusCode).toBe(200);
    q(app.services.db, 'DELETE FROM yandex_playlist_sources WHERE playlist_id=?').run(savedId);
    expect((await fetchPreview()).statusCode).toBe(422);
    const reconnect = await app.app.inject({ method: 'POST', url: playlistUrl + '/yandex-refresh/preview', payload: { url: 'https://music.yandex.ru/users/42/playlists/7' } });
    expect(reconnect.statusCode, reconnect.body).toBe(200);
    expect(reconnect.json()).toMatchObject({ linking: true, added: [], moved: [], removed: [] });
    expect((await applyPreview(reconnect.json().id)).statusCode).toBe(200);
    expect((await app.app.inject(playlistUrl)).json().yandexLinked).toBe(true);
    expect(paths.some(url => url.includes('download-info'))).toBe(false);
  } finally {
    await app.close(); fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve()));
    if (previous === undefined) delete process.env.YANDEX_API_BASE; else process.env.YANDEX_API_BASE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
