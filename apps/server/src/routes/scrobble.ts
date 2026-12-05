import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';
import { normalizeScrobbleUpdate, ScrobbleValidationError } from '../scrobble/config.ts';
import { getScrobbleService, startScrobbler, stopScrobbler } from '../scrobble/index.ts';
import { errorMessage } from '../scrobble/service.ts';

/**
 * Scrobbling settings API. Disabled by default; secrets are write-only — GET returns
 * only whether each secret is stored, never its value.
 */
export function registerScrobbleRoutes(app: FastifyInstance, s: Pick<Services, 'db'>): void {
  const service = getScrobbleService(s.db);

  app.get('/api/scrobble/config', async () => ({ config: service.maskedConfig(), status: service.status() }));

  app.put<{ Body: unknown }>('/api/scrobble/config', async (req, reply) => {
    try {
      service.saveConfig(normalizeScrobbleUpdate(req.body));
      return { ok: true, config: service.maskedConfig(), status: service.status() };
    } catch (error) {
      if (error instanceof ScrobbleValidationError) return reply.code(400).send({ error: error.message });
      return reply.code(422).send({ error: errorMessage(error) });
    }
  });

  app.post('/api/scrobble/test', async () => service.testConnections());

  // Desktop auth flow: getToken -> the browser opens the auth URL -> getSession with that token.
  app.post('/api/scrobble/lastfm/token', async (_req, reply) => {
    try {
      return await service.lastfmToken();
    } catch (error) {
      return reply.code(error instanceof ScrobbleValidationError ? 400 : 422).send({ error: errorMessage(error) });
    }
  });

  app.post<{ Body: { token?: string } | null }>('/api/scrobble/lastfm/session', async (req, reply) => {
    try {
      return await service.lastfmSession(req.body?.token);
    } catch (error) {
      return reply.code(error instanceof ScrobbleValidationError ? 400 : 422).send({ error: errorMessage(error) });
    }
  });
}

export { startScrobbler, stopScrobbler };
