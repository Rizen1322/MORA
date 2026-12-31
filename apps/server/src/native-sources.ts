import type { Services } from './app.ts';
import { getSettings } from './automix.ts';
import type { NativeMediaSource, NativePreparationItem } from '@automix/core/native-preparation.ts';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { sha256File, type TrackRow } from './library.ts';
import { isLanHash, lanTrackAnalysis, lanTrackFiles, saveLanTrackAnalysis } from './lan-tracks.ts';
import { readRecipe, recipeContext, type RecipeContext } from './phrase-recipes.ts';
import { SharedPreparation } from './public/shared-preparation.ts';

const RESOLVE_TIMEOUT_MS = 20000;
// A growing Wave reserve is handed off several times; stream addresses outlive 30 min, so do not re-run yt-dlp each time.
const RESOLVED_TTL_MS = 30 * 60 * 1000;
interface ResolutionCache {
  ready: Map<string, { source: NativeMediaSource; at: number }>;
  jobs: SharedPreparation<NativeMediaSource>;
}
const resolvedBy = new WeakMap<Services, ResolutionCache>();
/** The restored-audio switch changes the source shape, so cached handoffs must be recomputed. */
export function resetNativeSourceCache(s: Services): void { resolvedBy.delete(s); }
interface Entry { trackId: string; entryId: string; file: number; transitionContext?: RecipeContext; fromEntryId?: string }
/** A verified Yandex download sits in remote/yandex/<content hash>.mp3 (YandexAudio): the phone can play it offline. */
function yandexCachedAudio(s: Services, track: TrackRow): string | null {
  if (!/^[a-f0-9]{64}$/.test(track.content_hash)) return null;
  const file = path.join(s.cfg.dataDir, 'remote', 'yandex', `${track.content_hash}.mp3`);
  return existsSync(file) ? file : null;
}
function localFile(s: Services, trackId: string): string | null {
  const t = s.lib.media(trackId);
  if (!t) return null;
  return s.lib.sources(t.id).find(source => source.kind !== 'remote' && source.path)?.path
    ?? s.publicMusic.cachedAudioPath(t.id)
    ?? yandexCachedAudio(s, t);
}
export async function nativeSources(s: Services, entries: Entry[], previousId: string, nativeFiles: string[] = [], offlineOnly = false,
                                    options: { signal?: AbortSignal; workerPlayback?: boolean } = {}) {
  if (!Array.isArray(entries) || entries.length > 1000 || entries.some(e => !e || typeof e.trackId !== 'string'
    || typeof e.entryId !== 'string' || !Number.isSafeInteger(e.file) || e.file < 0 || e.file >= 1000000)) throw Error('Неверная очередь');
  if (!Array.isArray(nativeFiles) || nativeFiles.length > 1000 || nativeFiles.some(id => typeof id !== 'string' || id.length > 512)) throw Error('Неверные локальные файлы');
  const native = new Set(nativeFiles);
  const settings = getSettings(s.db);
  let resolved = resolvedBy.get(s);
  if (!resolved) resolvedBy.set(s, resolved = { ready: new Map(), jobs: new SharedPreparation() });
  const { ready, jobs } = resolved;
  options.signal?.throwIfAborted();
  const budget = new AbortController();
  const abort = () => budget.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => budget.abort(), RESOLVE_TIMEOUT_MS);
  const signal = budget.signal;
  // Leave time for the rest of the manifest before the iOS wave's 10 s deadline.
  const restoreSignal = settings.yandex?.uncensored && !offlineOnly
    ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : undefined;
  let analysisBytes = 0;
  const items: NativePreparationItem[] = new Array(entries.length);
  let next = 0;
  // Address resolution happens only during handoff; native owns every later transfer/decode.
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
    while (next < entries.length) {
      options.signal?.throwIfAborted();
      const index = next++, entry = entries[index], initial = s.lib.media(entry.trackId);
      if (!initial || !(initial.duration > 0)) continue;
      const track = restoreSignal && !restoreSignal.aborted && initial.provider === 'yandex'
        ? await s.providers.yandex.restoreSavedAudio(initial, index === 0 ? 0 : 1, native.has(initial.id),
            restoreSignal, !yandexCachedAudio(s, initial))
        : initial;
      options.signal?.throwIfAborted();
      const identity = s.lib.get(entry.trackId) ?? track;
      const sources = s.lib.sources(track.id), remote = sources.find(source => source.kind === 'remote');
      const resolve = async (): Promise<NativeMediaSource> => {
        const restored = track.provider === 'yandex' && remote && JSON.parse(remote.meta || '{}').audioOrigin === 'uncensored'
          ? yandexCachedAudio(s, track) : null;
        if (restored?.startsWith('/data/')) return { kind: 'upload', trackId: track.id, serverPath: restored };
        if (native.has(track.id)) return { kind: 'upload', trackId: track.id };
        const local = localFile(s, track.id);
        if (local && await fs.stat(local).then(stat => stat.isFile()).catch(() => false))
          return { kind: 'upload', trackId: track.id, ...(local.startsWith('/data/') ? { serverPath: local } : {}) };
        if (offlineOnly) return { kind: 'unavailable' };
        if (!remote) return { kind: 'unavailable' };
        if (remote.provider === 'yandex') {
          if (options.workerPlayback) return s.providers.yandex.nativeCredentials()
            ? { kind: 'upload', trackId: track.id } : { kind: 'unavailable' };
          return s.providers.yandex.nativeSource(remote, signal);
        }
        const cached = ready.get(track.id);
        if (cached && Date.now() - cached.at < RESOLVED_TTL_MS) return cached.source;
        return jobs.run(track.id, { signal }, async (jobSignal) => {
          let source: NativeMediaSource;
          if (['youtube', 'soundcloud'].includes(remote.provider)) {
            const resolver = s.publicMusic.ytdlp as unknown as { nativeSource(url: string, signal?: AbortSignal): Promise<NativeMediaSource> };
            if (typeof resolver.nativeSource !== 'function') throw Error('Нужен нативный мобильный загрузчик');
            const meta = JSON.parse(remote.meta || '{}') as { pageUrl?: string; canonicalUrl?: string };
            source = await resolver.nativeSource(meta.pageUrl ?? meta.canonicalUrl ?? (remote.provider === 'youtube'
              ? `https://www.youtube.com/watch?v=${encodeURIComponent(remote.external_id ?? '')}`
              : `https://soundcloud.com/${encodeURIComponent(remote.external_id ?? '')}`), jobSignal);
          } else {
            const provider = s.providers.get(remote.provider);
            if (!provider?.nativeSource) throw Error('Источник пока не поддерживает нативную подготовку');
            source = await provider.nativeSource(remote, jobSignal);
          }
          jobSignal.throwIfAborted();
          ready.set(track.id, { source, at: Date.now() });
          if (ready.size > 500) ready.delete(ready.keys().next().value!);
          return source;
        });
      };
      const source = await resolve().catch((): NativeMediaSource => ({ kind: 'unavailable' }));
      options.signal?.throwIfAborted();
      if (source.kind === 'unavailable') continue;
      const analysis = s.analysis.get(track.content_hash);
      const size = analysis ? JSON.stringify(analysis).length : 0;
      const includeAnalysis = analysisBytes + size <= 2 * 1024 * 1024;
      if (includeAnalysis) analysisBytes += size;
      const identitySource = identity.id === track.id ? remote : s.lib.sources(identity.id).find(source => source.kind === 'remote');
      const meta = identitySource ? JSON.parse(identitySource.meta || '{}') as { coverUrl?: string } : {};
      let artwork: NativePreparationItem['artwork'];
      const coverPath = identity.cover_id && s.lib.coverPath(identity.cover_id);
      if (coverPath) {
        const data = await fs.readFile(coverPath);
        if (data.length <= 256 * 1024 && analysisBytes + data.length * 1.4 < 4 * 1024 * 1024) {
          analysisBytes += data.length * 1.4;
          artwork = { base64: data.toString('base64'), mime: coverPath.endsWith('.png') ? 'image/png' : coverPath.endsWith('.webp') ? 'image/webp' : 'image/jpeg' };
        }
      }
      let phraseTransition: NativePreparationItem['phraseTransition'];
      if (getSettings(s.db).automix.enabled && entry.transitionContext && typeof entry.fromEntryId === 'string'
        && entry.fromEntryId.length > 0 && entry.fromEntryId !== entry.entryId) {
        try {
          const c = recipeContext(entry.transitionContext), saved = c && readRecipe(s, c);
          if (saved?.recipe && saved.toId === entry.trackId) phraseTransition = { fromTrackId: saved.fromId, fromEntryId: entry.fromEntryId, recipe: saved.recipe };
        } catch { /* Reordered or stale edges use the normal planner. */ }
      }
      items[index] = { ...entry, recordingId: track.id, title: identity.title, artist: identity.artist, duration: track.duration,
        genre: track.genre || undefined, album: identity.album, albumArtist: identity.album_artist || identity.artist,
        trackNo: identity.track_no, discNo: identity.disc_no,
        mixingAllowed: s.lib.mixingPolicy.get(track.provider) === true, source,
        ...(phraseTransition ? { phraseTransition } : {}),
        analysis: includeAnalysis ? analysis : null, ...(artwork ? { artwork } : {}),
        ...(meta.coverUrl?.startsWith('https:') ? { coverUrl: meta.coverUrl } : {}) };
    }
  })).finally(() => {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  });
  const previous = s.lib.media(previousId);
  // A downloaded track may still be audible after its library row was removed.
  // Keep the new tail, but never infer a mix policy or analysis for that recording.
  if (!previous && !native.has(previousId)) throw Error('Текущий трек не найден');
  const previousIdentity = previous && (s.lib.get(previousId) ?? previous);
  const anchor = previous && previousIdentity ? {
    trackId: previousId, duration: previous.duration, genre: previous.genre || undefined, album: previousIdentity.album,
    albumArtist: previousIdentity.album_artist || previousIdentity.artist, trackNo: previousIdentity.track_no, discNo: previousIdentity.disc_no,
    mixingAllowed: s.lib.mixingPolicy.get(previous.provider) === true, analysis: s.analysis.get(previous.content_hash),
  } : { trackId: previousId, duration: 0, mixingAllowed: false, analysis: null };
  return { items: items.filter(item => item && item.source.kind !== 'unavailable'), previous: anchor,
    settings: settings.automix, sound: settings.sound, feedback: s.automix.ratingStats() };
}

function nativeInternalToken(): string | null {
  const expected = (globalThis as { moraHost?: { internalToken?: unknown } }).moraHost?.internalToken;
  return typeof expected === 'string' && expected.length > 0 ? expected : null;
}

/** Verifies that an internal mobile request came from Swift rather than the WebView. */
export function hasNativeInternalAuth(headers: Record<string, unknown> | undefined): boolean {
  const expected = nativeInternalToken();
  return expected !== null && headers?.['x-mora-native'] === expected;
}

export async function whileConnected<T>(reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  reply.raw.once('close', abort);
  if (reply.raw.destroyed) abort();
  try { return await work(controller.signal); }
  finally { reply.raw.removeListener('close', abort); }
}

/** Mobile worker only. These private handoff routes are never registered by the desktop server. */
export function registerNativeSources(app: FastifyInstance, services: Services) {
  app.get('/api/mobile/yandex-link', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!hasNativeInternalAuth(req.headers)) return reply.code(403).send({ error: 'Доступ разрешён только нативному клиенту' });
    return { linked: services.providers.yandex.nativeCredentials() !== null };
  });
  app.get('/api/mobile/yandex-credentials', async (req: any, reply: any) => {
    reply.header('Cache-Control', 'no-store');
    if (!hasNativeInternalAuth(req.headers)) {
      return reply.code(403).send({ error: 'Доступ разрешён только нативному клиенту' });
    }
    const creds = services.providers.yandex.nativeCredentials();
    if (!creds) return reply.code(409).send({ error: 'Подключите аккаунт Яндекс Музыки' });
    return creds;
  });
  app.post('/api/mobile/yandex-substitute-failed', async (req: any, reply: any) => {
    if (!hasNativeInternalAuth(req.headers)) return reply.code(403).send({ error: 'Доступ разрешён только нативному клиенту' });
    if (!services.providers.yandex.failUncensored(req.body?.url)) return reply.code(400).send({ error: 'Некорректный адрес восстановленного трека' });
    return { ok: true };
  });
  app.post('/api/mobile/import-file', async (req: any, reply: any) => {
    if ((req.body?.hash !== undefined || req.body?.saved === false) && !hasNativeInternalAuth(req.headers)) {
      return reply.code(403).send({ error: 'Доступ разрешён только нативному клиенту' });
    }
    try { return await importNativeFile(services, req.body); }
    catch (error) { return reply.code(422).send({ error: (error as Error).message }); }
  });
  app.get<{ Querystring: { hash?: string } }>('/api/mobile/lan-tracks', async (req, reply) => {
    if (!hasNativeInternalAuth(req.headers)) return reply.code(403).send({ error: 'Доступ разрешён только нативному клиенту' });
    const hash = req.query.hash;
    if (hash === undefined) return { tracks: lanTrackFiles(services) };
    if (!isLanHash(hash)) return reply.code(400).send({ error: 'Некорректный SHA-256' });
    return { analysis: lanTrackAnalysis(services, hash) };
  });
  app.put<{ Body: { hash?: string; analysis?: unknown } }>('/api/mobile/lan-tracks', async (req, reply) => {
    if (!hasNativeInternalAuth(req.headers)) return reply.code(403).send({ error: 'Доступ разрешён только нативному клиенту' });
    const hash = req.body?.hash;
    if (!isLanHash(hash) || !saveLanTrackAnalysis(services, hash, req.body.analysis)) return reply.code(422).send({ error: 'Несовместимый анализ трека' });
    return { ok: true };
  });
  app.post('/api/mobile/native-sources', async (req: any, reply: any) => {
    reply.header('Cache-Control', 'no-store');
    try {
      return await whileConnected(reply, signal => nativeSources(services, req.body?.entries, req.body?.previousId,
        req.body?.nativeFiles, req.body?.offlineOnly === true, { signal, workerPlayback: nativeInternalToken() === null }));
    } catch {
      if (reply.raw.destroyed) return reply;
      return reply.code(409).send({ error: 'Не удалось передать источники очереди. Откройте приложение и повторите.' });
    }
  });
  app.get('/api/mobile/native-file', async (req: any, reply: any) => {
    const id = req.query.id;
    if (typeof id !== 'string') return reply.code(404).send({ error: 'Файл не найден' });
    let file = localFile(services, id);
    // The browser worker can provide audio bytes from its library without a credential handoff to Swift.
    if (!file && nativeInternalToken() === null) {
      const track = services.lib.media(id);
      if (track?.provider === 'yandex') {
        file = await whileConnected(reply, signal => services.lib.resolveMediaPath(track.id, signal, 0)).catch(() => null);
      }
    }
    if (reply.raw.destroyed) return reply;
    if (!file) return reply.code(404).send({ error: 'Файл не найден' });
    const stat = await fs.stat(file), start = Math.max(0, Math.floor(Number(req.query.start) || 0));
    const handle = await fs.open(file, 'r');
    try {
      const bytes = new Uint8Array(Math.max(0, Math.min(262144, stat.size - start)));
      const result = await handle.read(bytes, 0, bytes.length, start);
      reply.header('Content-Type', 'application/octet-stream'); reply.header('X-Native-Length', String(stat.size));
      return reply.send(bytes.subarray(0, result.bytesRead));
    } finally { await handle.close(); }
  });
}

/** Swift stages a private copy, never an arbitrary path or a provider's original document. */
export async function importNativeFile(s: Services, body: unknown) {
  const { file, name, hash, analysis, saved } = (body ?? {}) as { file?: unknown; name?: unknown; hash?: unknown; analysis?: unknown; saved?: unknown };
  if (typeof file !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[a-z0-9]{1,8}$/i.test(file)
    || typeof name !== 'string' || !name || name.length > 200 || path.basename(name) !== name || /[\x00-\x1f]/.test(name)) throw Error('Некорректный файл импорта');
  const root = path.resolve(s.cfg.dataDir, 'incoming', 'native'), staged = path.join(root, file);
  const realRoot = await fs.realpath(root), realFile = await fs.realpath(staged);
  if (realRoot !== path.join(await fs.realpath(s.cfg.dataDir), 'incoming', 'native') || realFile !== path.join(realRoot, file)) throw Error('Файл находится вне папки импорта');
  try {
    const stat = await fs.stat(staged);
    if (!stat.isFile() || !stat.size || stat.size > 2 * 1024 * 1024 * 1024) throw Error('Выберите непустой аудиофайл размером до 2 ГБ');
    let verified;
    if (hash !== undefined) {
      verified = await sha256File(staged);
      if (!isLanHash(hash) || verified.hash !== hash) throw Error('Контрольная сумма аудиофайла не совпала');
      saveLanTrackAnalysis(s, hash, analysis);
    }
    const result = verified ? await s.lib.importFile(staged, name, 'managed', verified) : await s.lib.importFile(staged, name, 'managed');
    if (saved === false && !result.duplicate) s.lib.setSaved(result.track.id, false);
    return { trackId: result.track.id, duplicate: result.duplicate, title: result.track.title };
  } finally { await fs.rm(staged, { force: true }); }
}
