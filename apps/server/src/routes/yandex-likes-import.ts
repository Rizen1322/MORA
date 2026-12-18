import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';

export function registerYandexLikesImportRoutes(app: FastifyInstance, { yandexLikesImport: job }: Services) {
  app.post('/api/providers/yandex/likes/check', async () => ({ added: await job.checkNew() }));
  // Native screens consume an object; keep the nullable response for existing clients.
  app.get<{ Querystring: { envelope?: string } }>('/api/providers/yandex/likes/import', (req) => req.query.envelope === '1' ? { job: job.status() } : job.status());
  app.post<{ Body: { playlistId?: unknown; playlistName?: unknown } }>('/api/providers/yandex/likes/import', (req, reply) => {
    const { playlistId, playlistName } = req.body ?? {};
    if ((playlistId !== undefined && (typeof playlistId !== 'string' || !playlistId.trim() || playlistId.length > 128))
      || (playlistName !== undefined && (typeof playlistName !== 'string' || !playlistName.trim() || playlistName.length > 120))
      || (playlistId !== undefined && playlistName !== undefined)) {
      return reply.code(400).send({ error: 'Укажите один плейлист для импорта' });
    }
    try {
      return job.start(typeof playlistId === 'string' ? { playlistId } : typeof playlistName === 'string' ? { playlistName } : undefined);
    } catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
  });
  app.post('/api/providers/yandex/likes/import/pause', () => job.pause());
  app.post('/api/providers/yandex/likes/import/cancel', () => job.cancel());
  app.post<{ Body: { retryFailed?: boolean } }>('/api/providers/yandex/likes/import/resume', (req, reply) => {
    if (req.body?.retryFailed !== undefined && typeof req.body.retryFailed !== 'boolean') return reply.code(400).send({ error: 'Некорректный параметр повтора' });
    try { return job.resume(req.body?.retryFailed === true); } catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
  });
}
