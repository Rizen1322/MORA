import type { FastifyInstance, FastifyReply } from 'fastify';
import type { CatalogSearchType, ReactionValue } from '@automix/core';
import crypto from 'node:crypto';
import { isYandexTrackId } from '../providers/yandex-audio.ts';
import { q, tx } from '../db.ts';
import type { Services } from '../app.ts';
import { CatalogError } from '../providers/yandex-catalog.ts';

function pageOf(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || !/^\d{1,3}$/.test(value) || Number(value) > 100) throw new CatalogError(400, 'Некорректная страница каталога');
  return Number(value);
}

function idOf(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{1,24}$/.test(value)) throw new CatalogError(400, 'Некорректный ID каталога');
  return value;
}

async function respond(reply: FastifyReply, work: () => Promise<unknown>): Promise<unknown> {
  reply.header('Cache-Control', 'private, no-store');
  try { return await work(); }
  catch (error) {
    if (error instanceof CatalogError) return reply.code(error.statusCode).send({ error: error.message });
    return reply.code(502).send({ error: 'Не удалось загрузить каталог Яндекс Музыки. Повторите запрос' });
  }
}

function readCatalog(reply: FastifyReply, work: (signal: AbortSignal) => Promise<unknown>): Promise<unknown> {
  const request = new AbortController();
  reply.raw.once('close', () => { if (!reply.raw.writableEnded) request.abort(); });
  return respond(reply, () => work(request.signal));
}

export function registerCatalogRoutes(app: FastifyInstance, services: Services): void {
  const catalog = services.providers.yandex.catalog;
  app.get('/api/providers/yandex/playlists', async (_req, reply) => respond(reply, async () => ({ playlists: await services.providers.yandex.playlists() })));
  app.post<{ Params: { kind: string } }>('/api/providers/yandex/playlists/:kind/import', async (req, reply) => respond(reply, async () => {
    const kind = idOf(req.params.kind);
    const playlist = await services.providers.yandex.importPlaylist(kind);
    if (!playlist.current()) throw new CatalogError(409, 'Подключение Яндекса изменилось');
    const id = crypto.randomUUID(), now = Date.now();
    tx(services.db, () => {
      q(services.db, 'INSERT INTO playlists(id,name,created_at,updated_at) VALUES(?,?,?,?)').run(id, playlist.name, now, now);
      const insert = q(services.db, 'INSERT INTO playlist_tracks(playlist_id,track_id,position,added_at) VALUES(?,?,?,?)');
      const entryIds = playlist.ids.map((track, at) => Number(insert.run(id, track, at, now).lastInsertRowid));
      services.imports.saveYandexSource(id, { owner: playlist.owner, kind, keepUnavailable: true, entryIds });
    });
    services.events.emit({ type: 'playlists' }); services.events.emit({ type: 'library', reason: 'yandex-playlist' });
    return { id, count: playlist.ids.length, unavailable: playlist.unavailable };
  }));
  app.get('/api/catalog/yandex/discovery', async (_req, reply) => readCatalog(reply, signal => catalog.discovery(signal)));
  app.get('/api/catalog/yandex/home', async (_req, reply) => readCatalog(reply, signal => catalog.home(signal)));
  app.get('/api/providers/yandex/reactions/sync', async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); return services.yandexReactions.stats(); });
  app.post<{ Params: { id: string }; Body: { value?: unknown } }>('/api/catalog/yandex/tracks/:id/reaction', async (req, reply) => respond(reply, async () => {
    if (!isYandexTrackId(req.params.id)) throw new CatalogError(400, 'Некорректный ID трека Яндекса');
    const raw = req.body?.value;
    if (typeof raw !== 'number' || ![-1, 0, 1].includes(raw)) throw new CatalogError(400, 'Оценка должна быть -1, 0 или 1');
    if (!services.providers.yandex.reactionSession()) throw new CatalogError(409, 'Подключите аккаунт Яндекс Музыки');
    const externalId = await services.providers.yandex.verifyReactionId(req.params.id);
    tx(services.db, () => services.yandexReactions.enqueueExternal(externalId, raw as ReactionValue));
    services.events.emit({ type: 'library', reason: 'reaction' });
    return { value: raw, sync: await services.yandexReactions.settleExternal(externalId) };
  }));
  app.get<{ Querystring: { q?: unknown; page?: unknown; type?: unknown } }>('/api/catalog/yandex/search', async (req, reply) => readCatalog(reply, async signal => {
    const { q, type = 'all' } = req.query;
    if (typeof q !== 'string' || !q.trim() || q.trim().length > 300 || /[\u0000-\u001f\u007f]/.test(q)) throw new CatalogError(400, 'Введите поисковый запрос длиной до 300 символов');
    if (typeof type !== 'string' || !['all', 'track', 'artist', 'album', 'playlist'].includes(type)) throw new CatalogError(400, 'Некорректный тип поиска');
    return catalog.search(q.trim(), pageOf(req.query.page), type as CatalogSearchType, signal);
  }));
  app.get<{ Params: { id: string }; Querystring: { page?: unknown; sort?: unknown } }>('/api/catalog/yandex/artists/:id', async (req, reply) => readCatalog(reply, signal => catalog.artistPage(idOf(req.params.id), pageOf(req.query.page), signal, req.query.sort === 'rating' ? 'rating' : 'year')));
  app.get<{ Params: { id: string }; Querystring: { page?: unknown; pageSize?: unknown } }>('/api/catalog/yandex/artists/:id/tracks', async (req, reply) => {
    const rawSize = Number(req.query.pageSize);
    const pageSize = Number.isInteger(rawSize) && rawSize >= 1 && rawSize <= 100 ? rawSize : 50;
    return readCatalog(reply, signal => catalog.artistTracks(idOf(req.params.id), pageOf(req.query.page), pageSize, signal));
  });
  app.get<{ Params: { id: string } }>('/api/catalog/yandex/tracks/:id/similar', async (req, reply) =>
    readCatalog(reply, signal => catalog.similarTracks(idOf(req.params.id), signal)));
  app.get('/api/catalog/yandex/stations', async (_req, reply) =>
    readCatalog(reply, signal => catalog.stations(signal)));
  app.get<{ Params: { id: string } }>('/api/catalog/yandex/albums/:id', async (req, reply) => readCatalog(reply, signal => catalog.albumPage(idOf(req.params.id), signal)));
  app.get<{ Params: { uid: string; kind: string } }>('/api/catalog/yandex/playlists/:uid/:kind', async (req, reply) => readCatalog(reply, signal => catalog.playlistPage(idOf(req.params.uid), idOf(req.params.kind), signal)));
  app.get<{ Querystring: { artist?: unknown; title?: unknown; album?: unknown } }>('/api/catalog/yandex/cover-fallback', async (req, reply) => {
    const artist = typeof req.query.artist === 'string' ? req.query.artist.trim().slice(0, 160) : '';
    const title = typeof req.query.title === 'string' ? req.query.title.trim().slice(0, 160) : '';
    const album = typeof req.query.album === 'string' ? req.query.album.trim().slice(0, 160) : '';
    if (!artist || !title) return reply.code(400).send({ error: 'artist and title required' });
    const cover = await services.providers.yandex.fallbackCover(artist, title, album);
    if (!cover) return reply.code(404).send({ error: 'Обложка не найдена' });
    return reply.header('Cache-Control', 'public, max-age=86400').type(cover.type).send(cover.data);
  });
}
