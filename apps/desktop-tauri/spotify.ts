import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { hasSecureProviderStorage, type ProviderStore } from '../server/src/providers/base.ts';
import { q, tx } from '../server/src/db.ts';
import type { Services } from '../server/src/app.ts';
import { classify } from '../server/src/public/collections.ts';

const CALLBACK = '/spotify/callback';
const LOGIN_TIMEOUT = 180_000;
const CLIENT_ID = /^[a-f0-9]{32}$/i;
const ID = /^[A-Za-z0-9]{22}$/;
const TRACK_URI = /^spotify:track:[A-Za-z0-9]{22}$/;
const CONTEXT_URI = /^spotify:(?:playlist|album):[A-Za-z0-9]{22}$/;
const SCOPES = 'streaming user-read-email user-read-private user-modify-playback-state playlist-read-private playlist-read-collaborative user-library-read user-top-read';

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number };
type Attempt = { state: string; verifier: string; clientId: string; redirect: string; deadline: number };
type SpotifyError = Error & { statusCode: number; retryAfter?: string; reauthorize?: boolean };
type Image = { url: string };
type Track = {
  id: string; uri: string; name: string; type: string; is_local?: boolean; is_playable?: boolean;
  linked_from?: { id?: string };
  duration_ms: number; artists: { name: string }[]; album?: { images?: Image[] };
};
type Playlist = { id: string; name: string; images?: Image[] };
type Page<T> = { items: T[]; next: string | null };
const trackView = (track: Track) => ({
  id: track.id, uri: track.uri, title: track.name, artist: track.artists.map(artist => artist.name).join(', '),
  duration: track.duration_ms, cover: track.album?.images?.[0]?.url ?? null, playable: track.is_playable !== false,
});
const playlistView = (playlist: Playlist) => ({ id: playlist.id, title: playlist.name, cover: playlist.images?.[0]?.url ?? null });
const catalogTrack = (track: Track | null | undefined): track is Track =>
  !!track && track.type === 'track' && !track.is_local && TRACK_URI.test(track.uri);
const failure = (statusCode: number, message: string): SpotifyError => Object.assign(new Error(message), { statusCode });

export function registerSpotify(app: FastifyInstance, store: ProviderStore, getPort: () => number,
  services?: Pick<Services, 'db'> & { events: Pick<Services['events'], 'emit'> }) {
  let saved = store.load('spotify');
  let current: { token: string; expires: number } | undefined;
  let refresh: Promise<string> | undefined;
  let attempt: Attempt | undefined;
  let exchanging = false;
  let loginError: string | null = null;
  let generation = 0;
  const redirect = () => `http://127.0.0.1:${getPort()}${CALLBACK}`;
  const defaultClientId = process.env.SPOTIFY_CLIENT_ID?.trim() ?? '';
  const clientId = () => saved.config.clientId || defaultClientId;

  function persist(id: string, refreshToken?: string) {
    store.save('spotify', { clientId: id }, refreshToken ? { refreshToken } : {}, !!refreshToken);
    saved = store.load('spotify');
  }

  async function exchange(params: Record<string, string>): Promise<TokenResponse> {
    const response = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST', body: new URLSearchParams(params), signal: AbortSignal.timeout(15_000), redirect: 'error',
    });
    const data = await response.json() as TokenResponse & { error?: string };
    if (!response.ok || !data.access_token || !Number.isFinite(data.expires_in)) {
      if (data.error === 'invalid_grant') {
        throw Object.assign(failure(401, 'Срок входа Spotify истёк. Подключите аккаунт снова.'), { reauthorize: true });
      }
      if (data.error === 'invalid_client') throw failure(400, 'Spotify отклонил Client ID. Проверьте настройки приложения в Dashboard.');
      throw failure(502, 'Spotify не выдал токен. Попробуйте ещё раз.');
    }
    return data;
  }

  function updateToken(data: TokenResponse) {
    current = { token: data.access_token, expires: Date.now() + data.expires_in * 1000 };
    return current.token;
  }

  function accessToken(): Promise<string> {
    if (current && current.expires - Date.now() > 60_000) return Promise.resolve(current.token);
    const refreshToken = saved.secret.refreshToken;
    if (!refreshToken) return Promise.reject(failure(401, 'Подключите Spotify.'));
    const session = generation;
    refresh ??= exchange({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId() })
      .then(data => {
        if (generation !== session) throw failure(401, 'Подключение Spotify изменилось.');
        if (data.refresh_token) persist(clientId(), data.refresh_token);
        return updateToken(data);
      })
      .catch((error: SpotifyError) => {
        if (generation === session && error.reauthorize) {
          persist(clientId());
          current = undefined;
          loginError = error.message;
        }
        throw error;
      })
      .finally(() => { if (generation === session) refresh = undefined; });
    return refresh;
  }

  async function webApi<T>(pathname: string, method = 'GET', body?: object): Promise<T> {
    const session = generation;
    const request = (token: string) => fetch(`https://api.spotify.com/v1${pathname}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    const token = await accessToken();
    let response = await request(token);
    if (response.status === 401 && generation === session) {
      if (current?.token === token) current = undefined;
      response = await request(await accessToken());
    }
    if (generation !== session) throw failure(401, 'Подключение Spotify изменилось.');
    if (response.ok) return response.status === 204 ? undefined as T : await response.json() as T;
    switch (response.status) {
      case 401: throw failure(401, 'Войдите в Spotify снова.');
      case 403: throw failure(403, 'Spotify ограничил доступ. Проверьте Premium, разрешения приложения и список пользователей в Dashboard.');
      case 404: throw failure(404, 'Spotify не нашёл выбранный трек, плейлист или плеер.');
      case 429: {
        const error = failure(429, 'Spotify ограничил число запросов. Попробуйте позже.');
        error.retryAfter = response.headers.get('retry-after') ?? undefined;
        throw error;
      }
      default: throw failure(502, 'Spotify не выполнил запрос. Попробуйте ещё раз.');
    }
  }

  function sourceLink(url: unknown) {
    const source = typeof url === 'string' && url.length <= 2000 ? classify(url.trim()) : null;
    if (source?.kind === 'spotify-playlist') return `/playlists/${source.id}`;
    if (source?.kind === 'spotify-album') return `/albums/${source.id}`;
    return null;
  }

  type Entry = { item?: Track | null; track?: Track | null } | null;
  const entryTrack = (entry: Entry) => entry?.item ?? entry?.track ?? null;

  async function importSpotify(source: string | null) {
    const session = generation;
    const pathname = source ? `${source}/${source.startsWith('/albums/') ? 'tracks' : 'items'}` : '/me/tracks';
    const ids: string[] = [];
    let skipped = 0;
    let offset = 0;
    for (;;) {
      const page = await webApi<Page<Entry | Track>>(`${pathname}?limit=50&offset=${offset}`);
      for (const entry of page.items) {
        const track = entry && 'uri' in entry ? entry : entryTrack(entry);
        if (catalogTrack(track)) ids.push(track.linked_from?.id && ID.test(track.linked_from.id) ? track.linked_from.id : track.uri.slice('spotify:track:'.length));
        else skipped++;
      }
      if (!page.next) break;
      if (!page.items.length) throw failure(502, 'Spotify вернул неполный список. Попробуйте импорт ещё раз.');
      offset += page.items.length;
    }
    if (generation !== session) throw failure(401, 'Подключение Spotify изменилось.');
    return { ids, skipped };
  }

  // The system browser has no MORA session cookie. The short-lived OAuth state
  // authenticates this one callback and is consumed before exchanging the code.
  app.get<{ Querystring: { state?: string; code?: string; error?: string } }>(CALLBACK, async (request, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').type('text/plain; charset=utf-8');
    const pending = attempt;
    const state = request.query.state;
    if (!pending || pending.deadline < Date.now() || typeof state !== 'string' || state.length !== pending.state.length
      || Buffer.byteLength(state) !== pending.state.length || !timingSafeEqual(Buffer.from(state), Buffer.from(pending.state))) {
      return reply.code(400).send('Эта ссылка для входа Spotify недействительна. Начните вход в MORA.');
    }
    attempt = undefined;
    const session = generation;
    exchanging = true;
    try {
      if (request.query.error || typeof request.query.code !== 'string' || !request.query.code) {
        throw failure(400, 'Вход в Spotify отменён.');
      }
      const data = await exchange({
        grant_type: 'authorization_code', client_id: pending.clientId, redirect_uri: pending.redirect,
        code: request.query.code, code_verifier: pending.verifier,
      });
      if (session !== generation) return reply.code(409).send('Попытка входа отменена. Вернитесь в MORA.');
      if (!data.refresh_token) throw failure(502, 'Spotify не выдал токен для повторного входа.');
      persist(pending.clientId, data.refresh_token);
      updateToken(data);
      return 'Аккаунт Spotify подключён. Можно закрыть вкладку и вернуться в MORA.';
    } catch (error) {
      if (session === generation) loginError = (error as SpotifyError).statusCode ? (error as Error).message : 'Не удалось связаться со Spotify.';
      return reply.code(400).send('Вход в Spotify не завершён. Вернитесь в MORA.');
    } finally {
      if (session === generation) exchanging = false;
    }
  });

  void app.register(async routes => {
    routes.addHook('onSend', async (_request, reply, payload) => {
      reply.header('Cache-Control', 'no-store');
      return payload;
    });
    routes.setErrorHandler((error: SpotifyError, _request, reply) => {
      if (error.retryAfter) reply.header('Retry-After', error.retryAfter);
      return reply.code(error.statusCode ?? 502).send({ error: error.statusCode ? error.message : 'Не удалось связаться со Spotify.' });
    });

    routes.get('/status', async () => {
      if (attempt && attempt.deadline < Date.now()) {
        attempt = undefined;
        loginError = 'Время входа истекло. Попробуйте ещё раз.';
      }
      return {
        connected: !!saved.secret.refreshToken, pending: !!attempt || exchanging, error: loginError,
        clientId: clientId(), redirect: redirect(),
      };
    });
    routes.post<{ Body: { clientId?: string } }>('/login', async request => {
      if (!hasSecureProviderStorage) throw failure(503, 'Защищённое хранилище MORA недоступно.');
      if (exchanging || saved.secret.refreshToken) throw failure(409, 'Отключите текущий сеанс Spotify перед новым входом.');
      const id = typeof request.body?.clientId === 'string' ? request.body.clientId.trim() || clientId() : clientId();
      if (!CLIENT_ID.test(id)) throw failure(400, 'Введите Client ID из Spotify Developer Dashboard.');
      const verifier = randomBytes(48).toString('base64url');
      attempt = {
        clientId: id, verifier, state: randomBytes(32).toString('base64url'),
        redirect: redirect(), deadline: Date.now() + LOGIN_TIMEOUT,
      };
      loginError = null;
      const url = new URL('https://accounts.spotify.com/authorize');
      url.search = new URLSearchParams({
        client_id: id, response_type: 'code', redirect_uri: attempt.redirect, state: attempt.state,
        scope: SCOPES, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      }).toString();
      return { url: url.href };
    });
    routes.delete('/session', async () => {
      persist(clientId());
      generation++;
      attempt = current = refresh = undefined;
      exchanging = false;
      loginError = null;
      return { ok: true };
    });
    routes.post('/token', async () => ({ token: await accessToken() }));

    routes.get<{ Querystring: { q?: string; offset?: string } }>('/search', async request => {
      const query = typeof request.query.q === 'string' ? request.query.q.trim().slice(0, 250) : '';
      if (!query) return { items: [], more: false };
      const params = new URLSearchParams({ q: query, type: 'track', limit: '10', offset: pageOffset(request.query.offset) });
      const { tracks } = await webApi<{ tracks: Page<Track> }>(`/search?${params}`);
      return { items: tracks.items.filter(catalogTrack).map(trackView), more: !!tracks.next };
    });
    routes.get<{ Querystring: { offset?: string } }>('/playlists', async request => {
      const page = await webApi<Page<Playlist | null>>(`/me/playlists?limit=20&offset=${pageOffset(request.query.offset)}`);
      return { items: page.items.filter((item): item is Playlist => !!item && ID.test(item.id)).map(playlistView), more: !!page.next };
    });
    routes.get<{ Params: { id: string }; Querystring: { offset?: string } }>('/playlists/:id', async request => {
      const id = request.params.id;
      if (!ID.test(id)) throw failure(400, 'Некорректный плейлист Spotify.');
      const offset = pageOffset(request.query.offset);
      const page = await webApi<Page<Entry>>(`/playlists/${id}/items?limit=50&offset=${offset}`);
      const items = page.items.flatMap((entry, index) => {
        const track = entryTrack(entry);
        return catalogTrack(track) ? [{ ...trackView(track), position: Number(offset) + index }] : [];
      });
      return { items, more: !!page.next };
    });
    routes.get('/releases', async () => {
      const { albums } = await webApi<{ albums: Page<Playlist & { artists: Track['artists'] }> }>('/search?q=tag%3Anew&type=album&limit=10');
      return { items: albums.items.filter(album => album && ID.test(album.id)).map(album => ({
        ...playlistView(album), artist: album.artists.map(artist => artist.name).join(', '),
      })) };
    });
    routes.get('/top', async () => {
      const page = await webApi<Page<Track>>('/me/top/tracks?time_range=short_term&limit=50');
      return { items: page.items.filter(catalogTrack).map(trackView) };
    });
    routes.get<{ Querystring: { offset?: string } }>('/likes', async request => {
      const page = await webApi<Page<Entry>>(`/me/tracks?limit=50&offset=${pageOffset(request.query.offset)}`);
      return { items: page.items.map(entryTrack).filter(catalogTrack).map(trackView), more: !!page.next };
    });

    if (services) {
      const { db, events } = services;
      routes.post<{ Body: { url?: string } }>('/import/preview', async request => {
        const source = sourceLink(request.body?.url);
        if (!source || !saved.secret.refreshToken) return null;
        const item = await webApi<Playlist>(source);
        return { title: item.name, cover: item.images?.[0]?.url ?? null };
      });
      routes.post<{ Body: { url?: string; likes?: boolean; playlistId?: string; name?: string } }>('/import', async request => {
        const body = request.body ?? {};
        const source = sourceLink(body.url);
        if (!source && body.likes !== true) throw failure(400, 'Укажите ссылку Spotify или выберите любимые треки.');
        const target = typeof body.playlistId === 'string' ? body.playlistId : '';
        const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
        if (target ? !q(db, 'SELECT id FROM playlists WHERE id = ?').get(target) : !name) {
          throw failure(400, target ? 'Плейлист MORA не найден.' : 'Введите название плейлиста.');
        }
        const { ids, skipped } = await importSpotify(source);
        if (!ids.length) throw failure(422, 'В списке Spotify нет треков, доступных для импорта.');
        const playlistId = target || randomUUID();
        const result = tx(db, () => {
          const now = Date.now();
          if (!target) q(db, 'INSERT INTO playlists(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(playlistId, name, now, now);
          else if (!q(db, 'SELECT id FROM playlists WHERE id = ?').get(target)) throw failure(404, 'Плейлист MORA не найден.');
          const existing = new Set((q(db, 'SELECT track_id FROM spotify_playlist_tracks WHERE playlist_id = ?').all(playlistId) as { track_id: string }[]).map(row => row.track_id));
          const insert = q(db, 'INSERT INTO spotify_playlist_tracks(playlist_id, track_id) VALUES (?, ?)');
          let added = 0;
          for (const id of ids) {
            if (existing.has(id)) continue;
            insert.run(playlistId, id);
            added++;
          }
          if (added && target) q(db, 'UPDATE playlists SET updated_at = ? WHERE id = ?').run(now, target);
          return { playlistId, added, skipped, alreadyAdded: ids.length - added };
        });
        if (result.added) events.emit({ type: 'playlists' });
        return result;
      });
      routes.get<{ Params: { id: string }; Querystring: { offset?: string } }>('/mora-playlists/:id', async request => {
        const offset = Number(pageOffset(request.query.offset));
        const rows = q(db, 'SELECT id, track_id FROM spotify_playlist_tracks WHERE playlist_id = ? ORDER BY id LIMIT 51 OFFSET ?')
          .all(request.params.id, offset) as { id: number; track_id: string }[];
        const items = rows.slice(0, 50);
        const ids = [...new Set(items.map(item => item.track_id))];
        const tracks = ids.length ? (await webApi<{ tracks: (Track | null)[] }>(`/tracks?ids=${ids.join(',')}`)).tracks : [];
        const byId = new Map(ids.map((id, i) => [id, tracks[i]]));
        return { items: items.map(item => {
          const track = byId.get(item.track_id);
          const uri = `spotify:track:${item.track_id}`;
          const display = catalogTrack(track) ? trackView(track) : { id: item.track_id, uri, title: '', artist: '', duration: 0, cover: null, playable: false };
          return { ...display, id: item.track_id, uri, entryId: item.id };
        }), more: rows.length > 50 };
      });
      routes.delete<{ Params: { id: string; entryId: string } }>('/mora-playlists/:id/:entryId', async request => {
        tx(db, () => {
          const removed = q(db, 'DELETE FROM spotify_playlist_tracks WHERE playlist_id = ? AND id = ?').run(request.params.id, request.params.entryId);
          if (!removed.changes) throw failure(404, 'Трек Spotify не найден в плейлисте.');
          q(db, 'UPDATE playlists SET updated_at = ? WHERE id = ?').run(Date.now(), request.params.id);
        });
        events.emit({ type: 'playlists' });
        return { ok: true };
      });
    }
    routes.post<{ Body: { deviceId?: string; uris?: string[]; contextUri?: string; position?: number } }>('/play', async (request, reply) => {
      const { deviceId, uris, contextUri, position } = request.body ?? {};
      if (typeof deviceId !== 'string' || !/^[\w-]{1,128}$/.test(deviceId)) throw failure(400, 'Плеер Spotify ещё не подключён.');
      const body = typeof contextUri === 'string' && CONTEXT_URI.test(contextUri) && typeof position === 'number' && Number.isSafeInteger(position) && position >= 0
        ? { context_uri: contextUri, offset: { position } }
        : Array.isArray(uris) && uris.length > 0 && uris.length <= 100 && uris.every(uri => typeof uri === 'string' && TRACK_URI.test(uri))
          ? { uris } : null;
      if (!body) throw failure(400, 'Некорректный список треков Spotify.');
      await webApi(`/me/player/play?device_id=${encodeURIComponent(deviceId)}`, 'PUT', body);
      return reply.code(204).send();
    });
  }, { prefix: '/api/desktop/spotify' });
}

function pageOffset(value: string | undefined) {
  if (value === undefined) return '0';
  if (typeof value !== 'string' || !/^\d{1,7}$/.test(value)) throw failure(400, 'Некорректная страница Spotify.');
  return value;
}
