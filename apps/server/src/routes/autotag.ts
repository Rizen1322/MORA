import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';
import { AutoTagInputError, AutoTagger } from '../autotag.ts';

/** MusicBrainz lookup and library-record application; audio files are not written here. */
export function registerAutoTagRoutes(app: FastifyInstance, s: Services): void {
  const autoTag = new AutoTagger({ db: s.db, lib: s.lib, events: s.events });

  app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/api/tracks/:id/autotag', async (req, reply) => {
    const track = s.lib.get(req.params.id);
    if (!track) return reply.code(404).send({ error: 'трек не найден' });
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : undefined;
    if (query && query.length > 200) return reply.code(400).send({ error: 'Запрос слишком длинный' });
    try {
      return { candidates: await autoTag.searchCandidates(track, { query }) };
    } catch (error) {
      if (error instanceof AutoTagInputError) return reply.code(400).send({ error: error.message });
      const name = (error as Error)?.name;
      const message = name === 'TimeoutError' || name === 'AbortError'
        ? 'MusicBrainz не ответил вовремя. Попробуйте ещё раз.'
        : (error as Error).message || 'MusicBrainz временно недоступен';
      req.log.warn({ err: error }, 'MusicBrainz lookup failed');
      return reply.code(502).send({ error: message, kind: 'network' });
    }
  });

  // The candidate is validated server-side; client-supplied cover URLs are ignored.
  app.post<{ Params: { id: string }; Body: { candidate?: unknown; writeFile?: unknown } | undefined }>('/api/tracks/:id/autotag/apply', async (req, reply) => {
    const track = s.lib.get(req.params.id);
    if (!track) return reply.code(404).send({ error: 'трек не найден' });
    try {
      const result = await autoTag.applyCandidate(track.id, req.body?.candidate, { writeFile: req.body?.writeFile === true });
      return {
        track: s.lib.trackDTO(track.id) ?? null,
        warning: result.warning ?? null,
        coverWarning: result.coverWarning ?? null,
        provenance: result.provenance,
      };
    } catch (error) {
      if (error instanceof AutoTagInputError) return reply.code(400).send({ error: error.message });
      req.log.warn({ err: error }, 'Auto-tag apply failed');
      return reply.code(500).send({ error: 'Не удалось применить сведения' });
    }
  });
}
