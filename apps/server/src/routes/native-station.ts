import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Services } from '../app.ts';
import { getSettings } from '../automix.ts';
import { q } from '../db.ts';
import { isYandexTrackId } from '../providers/yandex-audio.ts';
import { radioIdentity, rankRadio, tasteSeeds } from '../../../web/src/lib/radio-taste.ts';
import type { PublicTrack } from '../public/provider.ts';
import { hasNativeInternalAuth } from '../native-sources.ts';

type Body = { kind: 'own' | 'yandex' | 'online'; offline?: boolean; session?: string[]; seed?: { title: string; artist: string }; anchor?: 'seed'; currentId?: string; exclude: string[]; count?: number; yandexSeed?: string; yandexSessionId?: string; yandexBatchId?: string | null };

function interleave<T>(a: T[], b: T[]): T[] {
  const out: T[] = [];
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (i < a.length) out.push(a[i]);
    if (i < b.length) out.push(b[i]);
  }
  return out;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Отменено'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Отменено'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v); },
      e => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

export function registerNativeStationRoutes(app: FastifyInstance, s: Services): void {
  const advance = async (req: FastifyRequest<{ Body: Body }>, reply: FastifyReply, mobile: boolean) => {
    const b = req.body;
    const validId = (id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 256;
    if (!b || !['own', 'yandex', 'online'].includes(b.kind) || (mobile && b.kind !== 'online') || !Array.isArray(b.exclude) || b.exclude.length > 2000 || b.exclude.some(id => !validId(id)) ||
      (b.offline !== undefined && (mobile || typeof b.offline !== 'boolean')) ||
      (b.session !== undefined && (mobile || !Array.isArray(b.session) || b.session.length > 200 || b.session.some(id => !validId(id)))) ||
      (b.currentId !== undefined && !validId(b.currentId)) || (b.yandexSessionId !== undefined && !validId(b.yandexSessionId)) ||
      (b.yandexBatchId !== undefined && b.yandexBatchId !== null && !validId(b.yandexBatchId)) ||
      (b.yandexSeed !== undefined && (b.kind !== 'yandex' || typeof b.yandexSeed !== 'string' || !/^(artist|track):\d{1,24}$/.test(b.yandexSeed))) ||
      (b.anchor !== undefined && (b.anchor !== 'seed' || !b.seed)) ||
      (b.count !== undefined && (!Number.isInteger(b.count) || b.count < 1 || b.count > 6)) ||
      (b.seed !== undefined && (!b.seed || typeof b.seed.title !== 'string' || typeof b.seed.artist !== 'string' || !(b.seed.title.trim() || b.seed.artist.trim()) || b.seed.title.length + b.seed.artist.length > 199)))
      return reply.code(400).send({ error: 'Некорректные параметры волны' });
    const abort = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) abort.abort(); });
    try {
      const count = b.count ?? 3, excluded = new Set([...b.exclude, ...(b.currentId ? [b.currentId] : [])]);
      const settings = getSettings(s.db).wave;
      if (b.kind === 'own' || b.offline) {
        const picks = s.wave.next({ currentId: b.currentId ?? null, session: b.session ?? b.exclude, exclude: [...excluded], mood: settings.mood, diversity: settings.diversity, mix: settings.mode === 'mix', count, offline: b.offline });
        if (!picks.length) throw new Error('Пока нет рекомендаций');
        const context = b.kind === 'yandex' ? { type: 'yandex-wave', label: 'Моя волна Яндекса' }
          : b.kind === 'online' ? { type: 'online-radio', label: 'Онлайн-радио · Моя волна' }
          : { type: 'wave', label: 'Моя волна' };
        return { entries: picks.map(p => ({ trackId: p.id, entryId: randomUUID(), origin: 'wave' })), context };
      }
      if (b.kind === 'yandex') {
        const queue = [...excluded].flatMap(id => s.lib.sources(id).filter(src => src.provider === 'yandex' && src.kind === 'remote' && isYandexTrackId(src.external_id ?? '')).map(src => src.external_id!)).slice(-200);
        // Two full imports run in parallel; a third would add a second serial round before anything plays.
        const result = await s.providers.yandex.wave(b.yandexSessionId, queue, { count: Math.min(count, 2), exclude: queue, primarySeed: b.yandexSeed, seeds: settings.yandexSeeds, batchId: b.yandexBatchId ?? null, signal: abort.signal });
        abort.signal.throwIfAborted();
        const disliked = new Set(s.lib.listDTO().filter(t => t.reaction < 0).map(t => t.id));
        const entries = result.items.filter(item => item.trackId && !excluded.has(item.trackId) && !disliked.has(item.trackId)).slice(0, count).map(item => ({ trackId: item.trackId!, entryId: randomUUID(), origin: 'yandex', yandexId: item.yandexId, yandexSessionId: result.sessionId, yandexBatchId: result.batchId }));
        if (!entries.length) throw new Error('Пока нет рекомендаций Яндекса');
        return { entries, context: { type: 'yandex-wave', label: 'Моя волна Яндекса' }, yandexSessionId: result.sessionId, yandexBatchId: result.batchId };
      }
      const library = s.lib.listDTO();
      const history = q(s.db, 'SELECT track_id, started_at FROM plays ORDER BY id DESC LIMIT 200').all() as { track_id: string; started_at: number }[];
      const byId = new Map(library.map(t => [t.id, t]));
      const recentArtists = [...excluded].flatMap(id => { const t = byId.get(id); return t ? [t.artist] : []; }).slice(-5);
      const seen = new Set<string>();
      for (const id of excluded) {
        const t = byId.get(id); if (t) seen.add(radioIdentity(t));
        for (const src of s.lib.sources(id)) if (src.kind === 'remote') seen.add(`${src.provider}:${src.external_id}`);
      }
      for (const play of history) { const t = byId.get(play.track_id); if (t && Date.now() - play.started_at < 7200000) seen.add(radioIdentity(t)); }
      const initial = !b.currentId && !b.exclude.length;
      // "Similar to this track" keeps its seed on every refill instead of drifting to the listener's taste.
      const pinned = b.seed;
      const seeds = pinned ? [] : tasteSeeds(library, history.length ? history[0].started_at : 0);
      const primary = pinned ?? (b.currentId ? byId.get(b.currentId) : undefined) ?? seeds.shift();
      if (!primary) return reply.code(mobile ? 422 : 502).send({ error: 'Поставьте лайк или выберите основу радио' });
      const hasScRadio = typeof s.publicMusic.radioSoundCloud === 'function';
      const [resolved, scResolved] = await Promise.all([
        Promise.allSettled([primary, ...seeds.slice(0, 2)].map(async seed => (await s.publicMusic.search('ytmusic', `${seed.artist} ${seed.title}`.trim(), abort.signal)).find(t => t.playable))),
        hasScRadio
          ? Promise.allSettled([primary, ...seeds.slice(0, 1)].map(async seed => {
              const seedId = 'id' in seed && typeof seed.id === 'string' ? seed.id : null;
              const existing = seedId ? s.lib.sources(seedId).find(src => src.provider === 'soundcloud' && src.kind === 'remote' && src.external_id) : undefined;
              if (existing?.external_id) return { id: existing.external_id, track: undefined as PublicTrack | undefined };
              const hit = (await s.publicMusic.search('soundcloud', `${seed.artist} ${seed.title}`.trim(), abort.signal)).find(t => t.playable && t.audioProvider === 'soundcloud');
              return hit ? { id: hit.externalId, track: hit } : undefined;
            }))
          : Promise.resolve([] as PromiseSettledResult<{ id: string; track: PublicTrack | undefined } | undefined>[]),
      ]);
      abort.signal.throwIfAborted();
      const found = resolved.flatMap(r => r.status === 'fulfilled' && r.value ? [r.value] : []);
      const scHits = scResolved.flatMap(r => r.status === 'fulfilled' && r.value ? [r.value] : []);
      const scIds = scHits.map(h => h.id);
      const scFound = scHits.flatMap(h => h.track ? [h.track] : []);
      const first = (resolved[0].status === 'fulfilled' ? resolved[0].value : undefined) ?? (scResolved[0]?.status === 'fulfilled' ? scResolved[0].value?.track : undefined);
      if (initial && b.seed && !first) throw new Error('Не нашли начальную песню для радио');
      if (!found.length && !scIds.length) {
        if (resolved.every(r => r.status === 'rejected') && scResolved.every(r => r.status === 'rejected'))
          throw new Error('YouTube Music и SoundCloud не отвечают. Проверьте интернет или VPN и попробуйте снова.');
        return reply.code(mobile ? 422 : 502).send({ error: pinned ? 'Не нашли похожих песен. Попробуйте позже или другой трек.' : 'Не нашли основу радио' });
      }
      const [results, scResults] = await Promise.all([
        Promise.allSettled([...new Set(found.map(t => t.externalId))].slice(0, 3).map(id => s.publicMusic.radio(id, abort.signal))),
        typeof s.publicMusic.radioSoundCloud === 'function'
          ? Promise.allSettled([...new Set(scIds)].slice(0, 2).map(id => s.publicMusic.radioSoundCloud(id, abort.signal)))
          : Promise.resolve([] as PromiseSettledResult<PublicTrack[]>[]),
      ]);
      abort.signal.throwIfAborted();
      const ytmPool = results.flatMap(r => r.status === 'fulfilled' ? r.value.map(t => ({ ...t, libraryTrackId: t.libraryTrackId ?? null })) : []);
      const scPool = scResults.flatMap(r => r.status === 'fulfilled' ? r.value.filter(t => !(t.duration > 15 * 60)).map(t => ({ ...t, libraryTrackId: t.libraryTrackId ?? null })) : []);
      const pool = interleave(ytmPool, scPool);
      const allFound = [...found, ...scFound];
      let picks: PublicTrack[];
      if (initial && b.seed && first) {
        if (!rankRadio([first], library, new Set(), [], settings, primary, Infinity).length) throw new Error('Эта песня отмечена дизлайком');
        seen.add(radioIdentity(first)); seen.add(`${first.audioProvider}:${first.externalId}`);
        picks = [first, ...rankRadio([...allFound.filter(t => t !== first), ...pool], library, seen, [first.artist], settings, primary)];
      } else {
        for (const t of allFound) { seen.add(radioIdentity(t)); seen.add(`${t.audioProvider}:${t.externalId}`); }
        picks = rankRadio(pool, library, seen, recentArtists, settings, primary);
      }
      const allRadioResults = [...results, ...scResults];
      if (!picks.length && !allRadioResults.every(r => r.status === 'rejected'))
        return reply.code(mobile ? 422 : 502).send({ error: 'Пока нет свежих рекомендаций' });
      if (!picks.length) throw new Error('Сервис рекомендаций не ответил');
      const entries: { trackId: string; entryId: string; origin: 'wave' }[] = [];
      let failure: unknown;
      for (let at = 0; at < Math.min(picks.length, count + 3) && entries.length < count;) {
        const batch = picks.slice(at, Math.min(count + 3, at + count - entries.length));
        at += batch.length;
        const prepared = await Promise.allSettled(batch.map(async t => ({ trackId: await raceAbort(s.publicMusic.prepareProgressive(t.audioProvider, t.externalId), abort.signal), entryId: randomUUID(), origin: 'wave' as const })));
        abort.signal.throwIfAborted();
        for (const result of prepared) {
          if (result.status === 'fulfilled') entries.push(result.value);
          else failure = result.reason;
        }
      }
      if (!entries.length) throw failure ?? new Error('Нет доступных записей для онлайн-волны');
      abort.signal.throwIfAborted();
      return { entries, context: { type: 'online-radio', label: pinned ? 'Радио: ' + (pinned.title || pinned.artist) : 'Онлайн-радио · Моя волна' } };
    } catch (e) {
      return reply.code(abort.signal.aborted ? 499 : 502).send({ error: (e as Error).message });
    }
  };

  app.post<{ Body: Body }>('/internal/desktop/station-next', async (req, reply) => {
    const secret = s.cfg.desktopPlaybackToken, supplied = req.headers['x-mora-desktop-token'];
    if (!secret || typeof supplied !== 'string' || Buffer.byteLength(secret) !== Buffer.byteLength(supplied) ||
      !timingSafeEqual(Buffer.from(secret), Buffer.from(supplied))) return reply.code(403).send({ error: 'Недоступно' });
    return advance(req, reply, false);
  });
  app.post<{ Body: Body }>('/api/mobile/station-next', async (req, reply) => {
    if (!hasNativeInternalAuth(req.headers)) return reply.code(403).send({ error: 'Недоступно' });
    return advance(req, reply, true);
  });
}
