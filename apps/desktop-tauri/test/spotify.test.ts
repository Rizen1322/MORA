import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { ProviderStore } from '../../server/src/providers/base.ts';
import { registerSpotify } from '../spotify.ts';

vi.hoisted(() => { process.env.AUTOMIX_SECRET_KEY = 'ab'.repeat(32); });

it('checks OAuth state, stores the refresh token securely, and plays via the selected local SDK device', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, config TEXT, secret TEXT, enabled INTEGER, updated_at INTEGER)');
  const app = Fastify();
  const store = new ProviderStore(db);
  const root = '/api/desktop/spotify';
  const id = 'a'.repeat(22);
  const uri = `spotify:track:${id}`;
  const clientId = 'c'.repeat(32);
  const spotifyTrack = { id, uri, type: 'track', name: 'Song', artists: [{ name: 'Artist' }], duration_ms: 20_000 };
  const requests = vi.fn(async (url: string, _init: RequestInit) => {
    if (url.endsWith('/api/token')) return Response.json({ access_token: 'access-token', refresh_token: 'refresh-token', expires_in: 3600 });
    if (url.endsWith('/search?q=tag%3Anew&type=album&limit=10')) return Response.json({ albums: { items: [{ id, name: 'Release', artists: spotifyTrack.artists }] } });
    if (url.includes('/search?')) return Response.json({ tracks: { items: [spotifyTrack], next: null } });
    if (url.endsWith('/me/top/tracks?time_range=short_term&limit=50')) return Response.json({ items: [spotifyTrack], next: null });
    if (url.endsWith('?limit=50&offset=0')) return Response.json({ items: [null, { item: spotifyTrack }], next: null });
    if (url.includes('/me/player/play?')) return new Response(null, { status: 204 });
    throw new Error('Unexpected Spotify request');
  });
  vi.stubGlobal('fetch', requests);
  registerSpotify(app, store, () => 32145);
  try {
    const login = await app.inject({ method: 'POST', url: `${root}/login`, payload: { clientId } });
    expect(login.statusCode).toBe(200);
    const params = new URL(login.json().url).searchParams;
    expect(params.get('redirect_uri')).toBe('http://127.0.0.1:32145/spotify/callback');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('scope')?.split(' ')).toEqual(expect.arrayContaining(['streaming', 'user-top-read', 'user-library-read']));
    expect((await app.inject('/spotify/callback?state=bad&code=code')).statusCode).toBe(400);
    expect(requests).not.toHaveBeenCalled();

    const callback = `/spotify/callback?state=${params.get('state')}&code=code`;
    expect((await app.inject(callback)).statusCode).toBe(200);
    expect((await app.inject(callback)).statusCode).toBe(400);
    const tokenBody = requests.mock.calls[0][1].body as URLSearchParams;
    const challenge = createHash('sha256').update(tokenBody.get('code_verifier')!).digest('base64url');
    expect(challenge).toBe(params.get('code_challenge'));
    expect(store.load('spotify').secret.refreshToken).toBe('refresh-token');
    expect(db.prepare('SELECT secret FROM providers').get()?.secret).toMatch(/^enc1:/);
    expect((await app.inject(`${root}/status`)).body).not.toContain('refresh-token');

    expect((await app.inject(`${root}/search?q=song`)).json().items[0]).toMatchObject({ uri, artist: 'Artist' });
    expect((await app.inject(`${root}/top`)).json().items[0]).toMatchObject({ uri, title: 'Song' });
    expect((await app.inject(`${root}/playlists/${id}`)).json().items[0]).toMatchObject({ uri, position: 1 });
    expect((await app.inject(`${root}/releases`)).json().items).toEqual([{ id, title: 'Release', cover: null, artist: 'Artist' }]);
    const album = await app.inject({ method: 'POST', url: `${root}/play`, payload: { deviceId: 'mora-device', contextUri: `spotify:album:${id}`, position: 0 } });
    expect(album.statusCode).toBe(204);
    const played = await app.inject({ method: 'POST', url: `${root}/play`, payload: { deviceId: 'mora-device', uris: [uri] } });
    expect(played.statusCode).toBe(204);
    expect(requests).toHaveBeenLastCalledWith('https://api.spotify.com/v1/me/player/play?device_id=mora-device',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ uris: [uri] }) }));

    expect((await app.inject({ method: 'DELETE', url: `${root}/session` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${root}/token` })).statusCode).toBe(401);
    expect(store.load('spotify').secret).toEqual({});
  } finally {
    await app.close();
    db.close();
    vi.unstubAllGlobals();
  }
});

it('asks for a fresh login when Spotify rejects an expired refresh token', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, config TEXT, secret TEXT, enabled INTEGER, updated_at INTEGER)');
  const app = Fastify();
  const store = new ProviderStore(db);
  store.save('spotify', { clientId: 'c'.repeat(32) }, { refreshToken: 'expired' }, true);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 })));
  registerSpotify(app, store, () => 32145);
  try {
    expect((await app.inject({ method: 'POST', url: '/api/desktop/spotify/token' })).statusCode).toBe(401);
    expect((await app.inject('/api/desktop/spotify/status')).json()).toMatchObject({ connected: false, pending: false });
    expect(store.load('spotify').secret).toEqual({});
  } finally {
    await app.close();
    db.close();
    vi.unstubAllGlobals();
  }
});

it('imports all pages of exact Spotify references into a chosen MORA playlist and avoids duplicates on retry', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE providers (id TEXT PRIMARY KEY, config TEXT, secret TEXT, enabled INTEGER, updated_at INTEGER);
    CREATE TABLE playlists (id TEXT PRIMARY KEY, name TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE spotify_playlist_tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, playlist_id TEXT REFERENCES playlists(id) ON DELETE CASCADE, track_id TEXT
    );
    INSERT INTO playlists VALUES ('my-playlist', 'My playlist', 0, 0);`);
  const app = Fastify();
  const store = new ProviderStore(db);
  store.save('spotify', { clientId: 'c'.repeat(32) }, { refreshToken: 'refresh-token' }, true);
  const sourceId = 'c'.repeat(22);
  const source = `https://open.spotify.com/intl-en/playlist/${sourceId}?si=ignored`;
  const root = '/api/desktop/spotify';
  const track = (n: number) => {
    const id = String(n).padStart(22, 'a');
    return { type: 'track', id, uri: `spotify:track:${id}`, name: `Song ${n}`, artists: [], duration_ms: 20_000 };
  };
  const first = Array.from({ length: 50 }, (_, index) => track(index));
  const tail = track(50);
  const liked = track(51);
  const emitted = vi.fn();
  const requests = vi.fn(async (raw: string) => {
    const url = new URL(raw);
    if (url.pathname === '/api/token') return Response.json({ access_token: 'access-token', expires_in: 3600 });
    if (url.pathname === `/v1/playlists/${sourceId}`) return Response.json({ id: sourceId, name: 'Source' });
    if (url.pathname.endsWith('/items')) {
      return url.searchParams.get('offset') === '0'
        ? Response.json({ items: first.map(item => ({ item })), next: 'more' })
        : Response.json({ items: [{ item: tail }, { item: null }], next: null });
    }
    if (url.pathname === '/v1/me/tracks') return Response.json({ items: [{ track: liked }], next: null });
    if (url.pathname === '/v1/tracks') return Response.json({ tracks: [tail, liked] });
    throw new Error('Unexpected Spotify request');
  });
  vi.stubGlobal('fetch', requests);
  registerSpotify(app, store, () => 32145, { db, events: { emit: emitted } });
  try {
    const preview = await app.inject({ method: 'POST', url: `${root}/import/preview`, payload: { url: source } });
    expect(preview.json()).toMatchObject({ title: 'Source' });
    const copy = (payload: object) => app.inject({ method: 'POST', url: `${root}/import`, payload });
    const fromSource = await copy({ url: source, playlistId: 'my-playlist' });
    expect(fromSource.json()).toEqual({ playlistId: 'my-playlist', added: 51, skipped: 1, alreadyAdded: 0 });
    expect((await copy({ url: source, playlistId: 'my-playlist' })).json()).toMatchObject({ added: 0, alreadyAdded: 51 });
    expect((await copy({ likes: true, playlistId: 'my-playlist' })).json()).toMatchObject({ added: 1 });
    const rows = db.prepare('SELECT track_id FROM spotify_playlist_tracks ORDER BY id').all();
    expect(rows.map(row => row.track_id)).toEqual([...first, tail, liked].map(item => item.id));
    const page = (await app.inject(`${root}/mora-playlists/my-playlist?offset=50`)).json();
    expect(page.items.map((row: { uri: string }) => row.uri)).toEqual([tail.uri, liked.uri]);
    expect(emitted).toHaveBeenCalledTimes(2);
    const removed = await app.inject({ method: 'DELETE', url: `${root}/mora-playlists/my-playlist/${page.items[0].entryId}` });
    expect(removed.statusCode).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS count FROM spotify_playlist_tracks').get()?.count).toBe(51);
  } finally {
    await app.close();
    db.close();
    vi.unstubAllGlobals();
  }
});
