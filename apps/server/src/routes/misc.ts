import type { FastifyInstance, FastifyReply } from 'fastify';
import { YandexRequestError } from '../providers/yandex.ts';
import { existsSync } from 'node:fs';
import { ANALYZER_VERSION, DJ_LAB_STYLES, PLANNER_VERSION, sanitizeDjGenreRules, sanitizeSound, type DjProfile } from '@automix/core';
import type { Services } from '../app.ts';
import { getSettings, type AppSettings } from '../automix.ts';
import { sanitizeNativeAppearance } from '../native-appearance.ts';
import { kvGet, kvSet, q } from '../db.ts';
import { hasSecureProviderStorage, isNativeProviderStorage, isOpfsProviderStorage, yandexNativeStorageRequired } from '../providers/base.ts';
import type { ExternalTrack } from '../providers/types.ts';
import { PRIORITY } from '../analysis.ts';
import { hasNativeInternalAuth, resetNativeSourceCache, whileConnected } from '../native-sources.ts';
import { isYandexTrackId } from '../providers/yandex-audio.ts';

const clampNum = (v: unknown, a: number, b: number, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : d;
};

const VALID_DJ_STYLE_IDS = new Set<string>(DJ_LAB_STYLES.map((st) => st.id));
const VALID_DJ_PROFILES = new Set<string>(['chill', 'balanced', 'club', 'chaos']);
const VALID_THEMES = new Set<string>(['dark', 'amoled', 'dynamic', 'light']);

function waveFailure(reply: FastifyReply, error: unknown) {
  if (error instanceof YandexRequestError) {
    const { status, providerCode, message, retryAfterSeconds } = error;
    if (retryAfterSeconds !== undefined) reply.header('retry-after', String(retryAfterSeconds));
    return reply.code(status).send({ error: message, providerCode, retryAfterSeconds });
  }
  if ((error as Error)?.name === 'AbortError') {
    return reply.code(409).send({ error: 'Запрос Волны отменён', providerCode: 'cancelled' });
  }
  return reply.code(502).send({ error: 'Не удалось обновить Волну Яндекс Музыки', providerCode: 'service' });
}

export function registerMiscRoutes(app: FastifyInstance, s: Services): void {
  const { db, providers, lib, events, pcm, analysis, automix } = s;

  app.get('/api/health', async () => ({
    ok: true,
    ffmpeg: s.ffmpegVersion,
    decoder: s.cfg.decoderRust && existsSync(s.cfg.decoderRust) ? 'Symphonia' : null,
    analyzer: ANALYZER_VERSION,
    planner: PLANNER_VERSION,
    analysis: analysis.stats(),
    stems: s.stems.stats(),
    pcmCacheBytes: pcm.totalBytes(),
    pcmCacheLimit: s.cfg.pcmCacheBytes,
    pcmCacheProtectedBytes:pcm.protectedBytes(),
    tracks: (q(db, 'SELECT COUNT(*) AS n FROM tracks').get() as { n: number }).n,
    lan: s.cfg.host !== '127.0.0.1' && s.cfg.host !== 'localhost',
  }));

  // Gigabytes are downloaded only with the size the user confirmed in the settings dialog.
  app.post<{ Body: { acceptBytes?: number } }>('/api/stems/gpu', async (req, reply) => {
    const cuda = s.stems.cuda;
    if (!cuda) return reply.code(404).send({ error: 'Ускорение на видеокарте доступно только в приложении для Windows' });
    if (req.body?.acceptBytes !== cuda.status().downloadBytes) return reply.code(400).send({ error: 'Нужно подтвердить размер загрузки' });
    void cuda.install();
    return cuda.status();
  });

  app.delete('/api/stems/gpu', async (_req, reply) => {
    const cuda = s.stems.cuda;
    if (!cuda) return reply.code(404).send({ error: 'Пакет не установлен' });
    try { await cuda.remove(); } catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    return cuda.status();
  });

  app.get('/api/events', async (_req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write(': connected\n\n');
    events.add(reply);
    return reply;
  });

  app.get('/api/desktop/onboarding', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { pending: kvGet(db, 'desktopOnboardingPending', false) };
  });
  app.post('/api/desktop/onboarding', async () => {
    kvSet(db, 'desktopOnboardingPending', false);
    return { ok: true };
  });

  app.get('/api/settings', async () => getSettings(db));

  let issuedFilterWrite = 0;
  let committedFilterWrite = 0;
  app.put<{ Body: Partial<AppSettings> }>('/api/settings', async (req, reply) => {
    const b = req.body ?? {};
    const filterWrite = b.wave?.yandexSeeds !== undefined ? ++issuedFilterWrite : 0;
    if (b.wave?.yandexSeeds !== undefined) {
      const seeds = b.wave.yandexSeeds;
      if (!Array.isArray(seeds) || seeds.length > 12 || seeds.some((seed) => typeof seed !== 'string' || seed.length > 120)) return reply.code(400).send({ error: 'Некорректные настройки Яндекс-волны' });
      if (seeds.length) {
        try {
          const { groups } = await whileConnected(reply, signal => providers.yandex.waveSettings(signal));
          const available = new Set(groups.flatMap((g) => g.values.map((v) => v.seed)));
          if (seeds.some((seed) => !available.has(seed)) || groups.some((g) => g.values.filter((v) => seeds.includes(v.seed)).length > 1)) return reply.code(400).send({ error: 'Яндекс не поддерживает выбранные настройки волны' });
        } catch (e) { return waveFailure(reply, e); }
      }
      if (filterWrite < committedFilterWrite) {
        return reply.code(409).send({ error: 'Фильтры Волны уже изменились', providerCode: 'cancelled' });
      }
    }
    // Merge only after asynchronous validation. A download or AutoMix edit
    // can complete while the service is returning its allowed filter values.
    const cur = getSettings(db);
    const a = { ...cur.automix, ...(b.automix ?? {}) };
    const y = { ...cur.yandex, ...(b.yandex ?? {}) };
    const next: AppSettings = {
      automix: {
        enabled: !!a.enabled,
        maxStretchPercent: clampNum(a.maxStretchPercent, 0, 16, cur.automix.maxStretchPercent),
        maxBlendSeconds: clampNum(a.maxBlendSeconds, 4, 48, cur.automix.maxBlendSeconds),
        eqHandoff: !!a.eqHandoff,
        respectAlbums: !!a.respectAlbums,
        loudnessTarget: a.loudnessTarget === null ? null : clampNum(a.loudnessTarget, -24, -8, -14),
        style: ['auto', 'smooth', 'tight'].includes(a.style) ? a.style : 'auto',
        fallbackSeconds: clampNum(a.fallbackSeconds, 1, 15, cur.automix.fallbackSeconds),
        crossfadeEnabled: a.crossfadeEnabled !== false,
        entryMode: a.entryMode === 'preserve' ? 'preserve' : 'smart',
        maxEntrySkipSeconds: clampNum(a.maxEntrySkipSeconds, 0, 75, cur.automix.maxEntrySkipSeconds ?? 45),
        mixOnNext: a.mixOnNext !== false,
        stemMixing: a.stemMixing !== false,
        loopBridges: a.loopBridges !== false,
        masterTempo: a.masterTempo !== false,
        djPhrasing: a.djPhrasing !== false,
        djProfile: typeof a.djProfile === 'string' && VALID_DJ_PROFILES.has(a.djProfile) ? (a.djProfile as DjProfile) : cur.automix.djProfile ?? 'balanced',
        disabledDjStyles: Array.isArray(b.automix?.disabledDjStyles)
          ? [...new Set(b.automix.disabledDjStyles.filter((id): id is string => typeof id === 'string' && VALID_DJ_STYLE_IDS.has(id)))]
          : cur.automix.disabledDjStyles ?? [],
        djGenreRules: a.djGenreRules === undefined ? cur.automix.djGenreRules : sanitizeDjGenreRules(a.djGenreRules),
      },
      wave: {
        ...(cur.wave.yandexSeeds ? { yandexSeeds: cur.wave.yandexSeeds } : {}),
        ...(b.wave?.yandexSeeds !== undefined ? { yandexSeeds: [...new Set(b.wave.yandexSeeds)] } : {}),
        mood: ['calm', 'normal', 'energetic'].includes(b.wave?.mood ?? '') ? b.wave!.mood : cur.wave.mood,
        diversity: ['familiar', 'balanced', 'discover'].includes(b.wave?.diversity ?? '') ? b.wave!.diversity : cur.wave.diversity,
        mode: b.wave?.mode === 'mix' || b.wave?.mode === 'normal' ? b.wave.mode : cur.wave.mode,
        continueRadio: typeof b.wave?.continueRadio === 'boolean' ? b.wave.continueRadio : cur.wave.continueRadio,
      },
      ui: {
        showDiagnostics: b.ui?.showDiagnostics ?? cur.ui.showDiagnostics,
        motion: b.ui?.motion === 'full' || b.ui?.motion === 'reduced' || b.ui?.motion === 'system' ? b.ui.motion : cur.ui.motion ?? 'system',
        graphics: b.ui?.graphics === 'canvas' || b.ui?.graphics === 'auto' ? b.ui.graphics : cur.ui.graphics ?? 'auto',
        compactTrackRows: typeof b.ui?.compactTrackRows === 'boolean' ? b.ui.compactTrackRows : cur.ui.compactTrackRows,
        showTrackArtwork: typeof b.ui?.showTrackArtwork === 'boolean' ? b.ui.showTrackArtwork : cur.ui.showTrackArtwork,
        showTrackDuration: typeof b.ui?.showTrackDuration === 'boolean' ? b.ui.showTrackDuration : cur.ui.showTrackDuration,
        nativeAppearance: sanitizeNativeAppearance(b.ui?.nativeAppearance, cur.ui.nativeAppearance),
        theme: (b.ui?.theme as string | undefined) === 'emerald'
          ? 'dark'
          : typeof b.ui?.theme === 'string' && VALID_THEMES.has(b.ui.theme)
            ? b.ui.theme as AppSettings['ui']['theme']
            : cur.ui.theme ?? 'dark',
      },
      sound: b.sound ? sanitizeSound({ ...cur.sound, ...b.sound,
        tone: b.sound.tone ? { ...cur.sound.tone, ...b.sound.tone } : cur.sound.tone }) : cur.sound,
      yandex: {
        syncLikes: !!y.syncLikes,
        syncDislikes: !!y.syncDislikes,
        importLikes: !!y.importLikes,
        autoImportLikes: y.autoImportLikes === true,
        waveFeedback: !!y.waveFeedback,
        uncensored: typeof y.uncensored === 'boolean' ? y.uncensored : cur.yandex.uncensored,
      },
      downloads: {
        autoLiked: typeof b.downloads?.autoLiked === 'boolean' ? b.downloads.autoLiked : cur.downloads.autoLiked,
        wifiOnly: typeof b.downloads?.wifiOnly === 'boolean' ? b.downloads.wifiOnly : cur.downloads.wifiOnly,
        keepWave: typeof b.downloads?.keepWave === 'number' && [0, 5, 10, 20, 50].includes(b.downloads.keepWave) ? b.downloads.keepWave : cur.downloads.keepWave,
        ...(b.downloads?.keepLikes !== undefined
          ? { keepLikes: Math.round(clampNum(b.downloads.keepLikes, 0, 200, cur.downloads.keepLikes ?? 0)) }
          : cur.downloads.keepLikes !== undefined ? { keepLikes: cur.downloads.keepLikes } : {}),
        ...(b.downloads?.maxCacheGb !== undefined
          ? { maxCacheGb: Math.round(clampNum(b.downloads.maxCacheGb, 0.5, 32, cur.downloads.maxCacheGb ?? 4) * 10) / 10 }
          : cur.downloads.maxCacheGb !== undefined ? { maxCacheGb: cur.downloads.maxCacheGb } : {}),
      },
      analysis: { onlyWhenIdle: typeof b.analysis?.onlyWhenIdle === 'boolean' ? b.analysis.onlyWhenIdle : cur.analysis.onlyWhenIdle },
      desktop: {
        discordRpc: typeof b.desktop?.discordRpc === 'boolean' ? b.desktop.discordRpc : cur.desktop?.discordRpc ?? false,
        discordClientId: typeof b.desktop?.discordClientId === 'string' && /^(?:\d{17,20})?$/.test(b.desktop.discordClientId)
          ? b.desktop.discordClientId : cur.desktop?.discordClientId,
        discordShowStyle: typeof b.desktop?.discordShowStyle === 'boolean' ? b.desktop.discordShowStyle : cur.desktop?.discordShowStyle ?? true,
        discordShowPaused: typeof b.desktop?.discordShowPaused === 'boolean' ? b.desktop.discordShowPaused : cur.desktop?.discordShowPaused ?? true,
        discordShowTimestamps: typeof b.desktop?.discordShowTimestamps === 'boolean' ? b.desktop.discordShowTimestamps : cur.desktop?.discordShowTimestamps ?? true,
        discordShowGithub: typeof b.desktop?.discordShowGithub === 'boolean' ? b.desktop.discordShowGithub : cur.desktop?.discordShowGithub ?? true,
        globalHotkeys: typeof b.desktop?.globalHotkeys === 'boolean' ? b.desktop.globalHotkeys : cur.desktop?.globalHotkeys ?? true,
        autoUpdateOnLaunch: typeof b.desktop?.autoUpdateOnLaunch === 'boolean' ? b.desktop.autoUpdateOnLaunch : cur.desktop?.autoUpdateOnLaunch ?? false,
      },
    };
    kvSet(db, 'settings', { ...next, version: 2 });
    if (filterWrite) {
      committedFilterWrite = filterWrite;
      providers.yandex.resetWaveSession();
    }
    if (next.yandex.autoImportLikes !== cur.yandex.autoImportLikes) {
      s.yandexLikesImport.resetAutomatic();
      if (next.yandex.autoImportLikes) void s.yandexLikesImport.checkNew().catch(() => {});
    }
    if (next.yandex.uncensored !== cur.yandex.uncensored) {
      if (next.yandex.uncensored) providers.yandex.warmUncensored();
      else providers.yandex.resetUncensored();
      resetNativeSourceCache(s);
    }
    analysis.setPower({ onlyWhenIdle: next.analysis.onlyWhenIdle });
    events.emit({ type: 'settings' });
    return next;
  });

  app.post('/api/system/clear-cache', async () => {
    await pcm.clear();
    automix.clearCache();
    return { ok: true };
  });

  // ---------------------------------------------------------------- providers

  app.get<{ Querystring: { force?: string } }>('/api/providers', async (req) => {
    const infos = await providers.infos(req.query.force === '1');
    const page = !hasNativeInternalAuth(req.headers);
    return { providers: infos.map(info => info.id === 'yandex' && page && (isNativeProviderStorage() || isOpfsProviderStorage())
      ? { ...info, configFields: [], requiresNativeConnection: true }
      : info) };
  });

  app.post<{ Params: { id: string }; Body: { config?: Record<string, string>; secret?: Record<string, string>; requireSecureStorage?: boolean } }>('/api/providers/:id/connect', async (req, reply) => {
    if (req.params.id === 'yandex') {
      if (isOpfsProviderStorage() || (isNativeProviderStorage() && !hasNativeInternalAuth(req.headers))) {
        return reply.code(403).send({ error: yandexNativeStorageRequired });
      }
      if (isNativeProviderStorage() && !hasSecureProviderStorage) return reply.code(503).send({ error: 'Защищённое хранилище недоступно' });
    }
    if (req.body?.requireSecureStorage === true && !hasSecureProviderStorage) {
      return reply.code(503).send({ error: 'Защищённое хранилище недоступно' });
    }
    const p = providers.get(req.params.id);
    if (!p?.connect) return reply.code(400).send({ error: 'источник нельзя подключить' });
    try {
      await p.connect(req.body?.config ?? {}, req.body?.secret ?? {});
      events.emit({ type: 'providers' });
      return { ok: true, info: await p.info(req.params.id !== 'yandex') };
    } catch (e) {
      return reply.code(422).send({ error: req.body?.requireSecureStorage === true ? 'Не удалось подтвердить токен. Проверьте его и подключение к интернету.' : (e as Error).message });
    }
  });

  app.post<{ Params: { id: string } }>('/api/providers/:id/disconnect', async (req, reply) => {
    if (req.params.id === 'yandex' && (isOpfsProviderStorage() || (isNativeProviderStorage() && !hasNativeInternalAuth(req.headers)))) {
      return reply.code(403).send({ error: yandexNativeStorageRequired });
    }
    const p = providers.get(req.params.id);
    if (!p?.disconnect) return reply.code(400).send({ error: 'нечего отключать' });
    await p.disconnect();
    events.emit({ type: 'providers' });
    return { ok: true };
  });

  const markKnown = (items: ExternalTrack[], provider: string) => {
    const known = new Map(
      (q(db, "SELECT external_id, track_id FROM track_sources WHERE provider = ? AND kind = 'remote'").all(provider) as { external_id: string; track_id: string }[]).map((r) => [
        r.external_id,
        r.track_id,
      ]),
    );
    return items.map((i) => ({ ...i, libraryTrackId: known.get(i.externalId) ?? null }));
  };

  app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/api/providers/:id/search', async (req, reply) => {
    const p = providers.get(req.params.id);
    if (!p?.search) return reply.code(400).send({ error: 'поиск не поддерживается' });
    try {
      const query = String(req.query.q ?? '').trim();
      const items = query ? await p.search(query) : p.featured ? await p.featured() : [];
      return { items: markKnown(items, p.id) };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  app.post<{ Params: { id: string }; Body: { track: ExternalTrack; playback?: boolean } }>('/api/providers/:id/import', async (req, reply) => {
    const p = providers.get(req.params.id);
    if (!p?.importTrack || !req.body?.track) return reply.code(400).send({ error: 'импорт не поддерживается' });
    try {
      if (req.params.id === 'yandex' && hasNativeInternalAuth(req.headers as Record<string, unknown>)) {
        const fast = providers.yandex.fastImportMetadata(req.body.track);
        if (fast) return { trackId: fast };
      }
      if (req.params.id === 'yandex' && req.body.playback === true && s.cfg.desktopPlaybackToken) {
        return { trackId: await providers.yandex.importForPlayback(req.body.track) };
      }
      return { trackId: await p.importTrack(req.body.track) };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  app.get<{ Params: { cover: string } }>('/api/providers/subsonic/cover/:cover', async (req, reply) => {
    try {
      const res = await providers.subsonic.coverStream(req.params.cover);
      if (!res.ok) return reply.code(404).send();
      reply.type(res.headers.get('content-type') ?? 'image/jpeg');
      reply.header('Cache-Control', 'public, max-age=86400');
      return reply.send(Buffer.from(await res.arrayBuffer()));
    } catch {
      return reply.code(404).send();
    }
  });

  app.get('/api/providers/yandex/wave/preview', async (_req, reply) => {
    const abort = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) abort.abort(); });
    try {
      const items = await providers.yandex.wavePreview(getSettings(db).wave.yandexSeeds, abort.signal);
      return { items: markKnown(items, 'yandex') };
    } catch (e) {
      return reply.code(abort.signal.aborted ? 499 : 502).send({ error: (e as Error).message });
    }
  });

  app.get<{ Querystring: { session?: string } }>('/api/providers/yandex/wave', async (req, reply) => {
    try {
      return await providers.yandex.wave(req.query.session || null, [], { seeds: getSettings(db).wave.yandexSeeds });
    } catch (e) {
      return waveFailure(reply, e);
    }
  });

  app.post<{ Body: { ids: string[] } }>('/api/providers/yandex/warm', async (req, reply) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length > 3 || !ids.every(id => typeof id === 'string' && isYandexTrackId(id))) {
      return reply.code(400).send({ error: 'Некорректный трек' });
    }
    if (getSettings(db).yandex?.uncensored) await providers.yandex.warmCandidates(ids);
    return { ok: true };
  });

  app.post<{ Body: { session?: string | null; queue?: string[]; count?: number; seed?: string; batchId?: string | null; fresh?: boolean; warmOnly?: boolean } }>('/api/providers/yandex/wave', async (req, reply) => {
    const body = req.body;
    const validSeed = body?.seed === undefined || (typeof body.seed === 'string' && /^(?:(?:artist|track|album):\d{1,24}|playlist:\d{1,24}:\d{1,24}|genre:[a-z0-9_-]{1,40})$/.test(body.seed));
    const validBatch = body?.batchId === undefined || body?.batchId === null || (typeof body.batchId === 'string' && body.batchId.length > 0 && body.batchId.length <= 256);
    if (!body || (body.session != null && (typeof body.session !== 'string' || !body.session.length || body.session.length > 256)) ||
      (body.queue !== undefined && (!Array.isArray(body.queue) || body.queue.length > 200 || body.queue.some((id) => typeof id !== 'string' || !isYandexTrackId(id)))) ||
      (body.count !== undefined && (!Number.isInteger(body.count) || body.count < 1 || body.count > 4)) ||
      !validSeed || !validBatch) {
      return reply.code(400).send({ error: 'Некорректные параметры пополнения волны' });
    }
    const nativeQueue = providers.yandex.metadataOnlyImport && hasNativeInternalAuth(req.headers);
    try {
      const queue = [...new Set(body.queue ?? [])];
      const cutoff = Date.now() - 72 * 3600 * 1000;
      const recentYandexIds = (q(db, `
        SELECT ts.external_id AS external_id
        FROM plays p
        JOIN track_sources ts ON ts.track_id = p.track_id
        WHERE ts.provider = 'yandex' AND ts.external_id IS NOT NULL AND p.started_at >= ?
          AND (p.played_ms >= 3000 OR p.end_reason IN ('transition', 'finished', 'ended', 'skip'))
        ORDER BY p.id DESC LIMIT 200
      `).all(cutoff) as { external_id: string | null }[])
        .map((row) => String(row.external_id ?? ''))
        .filter((id) => isYandexTrackId(id));
      const exclude = [...new Set([...queue, ...recentYandexIds])];
      const load = (signal?: AbortSignal) => providers.yandex.wave(body.session ?? null, queue, {
        count: body.count ?? 2,
        exclude,
        seeds: getSettings(db).wave.yandexSeeds,
        primarySeed: body.seed,
        batchId: body.batchId ?? null,
        fresh: body.fresh === true,
        ...(body.warmOnly === true ? { warmOnly: true } : {}),
        ...(signal ? { signal } : {}),
      });
      const wave = nativeQueue ? await whileConnected(reply, load) : await load();
      if (body.warmOnly === true) return { items: wave.items.map(({ yandexId }) => ({ yandexId })) };
      // The native queue analyzes its own PCM. A server job would download the same track again.
      if (!nativeQueue) {
        const ids = wave.items.flatMap((item) => item.trackId ? [item.trackId] : []);
        analysis.prioritize(ids.slice(0, body.count ?? 2), PRIORITY.wave);
      }
      return wave;
    } catch (e) {
      if (nativeQueue && reply.raw.destroyed) return;
      return waveFailure(reply, e);
    }
  });

  app.get('/api/providers/yandex/wave/settings', async (_req, reply) => {
    try { return await whileConnected(reply, signal => providers.yandex.waveSettings(signal)); }
    catch (e) { return waveFailure(reply, e); }
  });

  app.get('/api/providers/yandex/likes', async (_req, reply) => {
    try {
      return { items: await providers.yandex.likes() };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  app.post<{ Body: { sessionId: string; batchId: string | null; event: { type: 'radioStarted' | 'trackStarted' | 'trackFinished' | 'skip' | 'like' | 'dislike'; trackId?: string; totalPlayedSeconds?: number; from?: string } } }>(
    '/api/providers/yandex/feedback',
    async (req, reply) => {
      try {
        // The wave keeps playing without feedback; the toggle only stops sending it.
        if (!getSettings(db).yandex.waveFeedback) return { ok: true };
        await providers.yandex.feedback(req.body.sessionId, req.body.batchId, req.body.event);
        return { ok: true };
      } catch (e) {
        return reply.code(502).send({ error: (e as Error).message });
      }
    },
  );

  app.get('/api/providers/yandex/uncensored', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return providers.yandex.uncensoredStatus();
  });

  void lib;
}
