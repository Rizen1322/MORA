import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';
import { classify } from '../public/collections.ts';
import type { Candidate, ImportJob } from '../public/imports.ts';

function importReport(job: ImportJob) {
  if (job.source !== 'spotify' || job.complete || !job.key.startsWith('url:')) return job;
  const url = job.key.slice('url:'.length);
  const source = classify(url);
  return source?.kind === 'spotify-playlist' || source?.kind === 'spotify-album' ? { ...job, spotifyRetryUrl: url } : job;
}

export function yandexPlaylistLink(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || !['music.yandex.ru', 'music.yandex.com', 'music.yandex.kz', 'music.yandex.by'].includes(url.hostname) ||
      url.port || url.username || url.password) return null;
  const shared = /^\/playlists\/((?:[a-z]{2}\.)?[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\/?$/i.exec(url.pathname);
  if (shared) return { owner: undefined, kind: shared[1] };
  const path = /^\/users\/([^/]+)\/playlists\/(\d{1,24})\/?$/.exec(url.pathname);
  if (!path) throw new Error('Вставьте полную ссылку на плейлист Яндекс Музыки');
  const owner = decodeURIComponent(path[1]);
  if (!/^[\w.-]{1,64}$/.test(owner) || owner === '.' || owner === '..') throw new Error('Некорректный владелец плейлиста');
  return { owner, kind: path[2] };
}

export function registerImportRoutes(app: FastifyInstance, s: Services): void {
  const { imports } = s;
  app.post<{ Params: { id: string }; Body: { url?: string } }>('/api/playlists/:id/yandex-refresh/preview', async (req, reply) => {
    try {
      const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      const link = url && url.length <= 2000 ? yandexPlaylistLink(url) : null;
      if (url && !link) throw Error('Вставьте полную ссылку на плейлист Яндекс Музыки');
      return await imports.previewYandexRefresh(req.params.id, link,
        source => s.providers.yandex.importPlaylist(source.kind, source.owner, false));
    } catch (e) { return reply.code(422).send({ error: (e as Error).message }); }
  });
  app.post<{ Params: { id: string }; Body: { previewId?: string } }>('/api/playlists/:id/yandex-refresh/apply', async (req, reply) => {
    try { imports.applyYandexRefresh(req.params.id, req.body?.previewId ?? ''); return { ok: true }; }
    catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
  });
  app.get('/api/imports', async () => ({ jobs: imports.list() }));
  app.get<{ Params: { id: string } }>('/api/imports/:id', async (req, reply) => {
    const job = imports.get(req.params.id);
    return job ? importReport(job) : reply.code(404).send({ error: 'импорт не найден' });
  });
  app.get<{ Params: { id: string } }>('/api/imports/:id/status', async (req, reply) => imports.status(req.params.id) ?? reply.code(404).send({ error: 'импорт не найден' }));
  app.post<{ Body: { url?: string; file?: { name?: string; text?: string } } }>('/api/imports', async (req, reply) => {
    try {
      if (req.body?.url) {
        const url = String(req.body.url).slice(0, 2000);
        const yandex = yandexPlaylistLink(url);
        if (yandex) return await imports.fromYandexPlaylist(yandex.owner, yandex.kind,
          () => s.providers.yandex.importPlaylist(yandex.kind, yandex.owner));
        return importReport(await imports.fromUrl(url));
      }
      if (req.body?.file?.text) return imports.fromFile(String(req.body.file.name ?? 'Импорт').slice(0, 200), String(req.body.file.text));
      return reply.code(400).send({ error: 'нужна ссылка или файл' });
    } catch (e) { return reply.code(422).send({ error: (e as Error).message }); }
  });
  app.post<{ Params: { id: string }; Body: { position: number; choice: { trackId: string } | Candidate | null } }>('/api/imports/:id/resolve', async (req, reply) => {
    try { return importReport(imports.resolve(req.params.id, Number(req.body?.position), req.body?.choice ?? null)); }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.post<{ Params: { id: string }; Body: { includeUncertain?: boolean; allowPartial?: boolean } }>('/api/imports/:id/playlist', async (req, reply) => {
    try { return importReport(imports.createPlaylist(req.params.id, req.body?.includeUncertain === true, req.body?.allowPartial === true)); }
    catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
  });
  app.delete<{ Params: { id: string } }>('/api/imports/:id', async (req) => { imports.remove(req.params.id); return { ok: true }; });
}
