import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../server/src/app.ts';
import { AUDIO_EXTENSIONS, sha256File } from '../server/src/library.ts';
import { isLanHash, LAN_AUDIO_LIMIT, lanTrackAnalysis, lanTrackFiles, saveLanTrackAnalysis } from '../server/src/lan-tracks.ts';

export function registerLanAudioRoutes(app: FastifyInstance, s: Services) {
  const pending = new Map<string, Promise<string>>();
  app.get('/api/lan/tracks', async () => ({ tracks: lanTrackFiles(s).map(({ path: _path, ...track }) => track) }));

  app.get<{ Params: { hash: string } }>('/api/lan/tracks/:hash/analysis', async (request, reply) => {
    const { hash } = request.params;
    if (!isLanHash(hash)) return reply.code(400).send({ error: 'Некорректный SHA-256' });
    return { analysis: lanTrackAnalysis(s, hash) };
  });

  app.put<{ Params: { hash: string }; Body: { analysis?: unknown } }>('/api/lan/tracks/:hash/analysis', async (request, reply) => {
    const { hash } = request.params;
    if (!isLanHash(hash) || !saveLanTrackAnalysis(s, hash, request.body?.analysis)) {
      return reply.code(422).send({ error: 'Несовместимый анализ трека' });
    }
    return { ok: true };
  });

  app.get<{ Params: { hash: string } }>('/api/lan/tracks/:hash/audio', async (request, reply) => {
    const { hash } = request.params;
    const track = isLanHash(hash) && lanTrackFiles(s, hash)[0];
    if (!track) return reply.code(404).send({ error: 'Локальный аудиофайл не найден' });
    return reply.type('application/octet-stream').header('Content-Length', track.bytes).send(fs.createReadStream(track.path));
  });

  app.put<{ Params: { hash: string }; Body: Readable }>('/api/lan/tracks/:hash/audio', async (request, reply) => {
    const { hash } = request.params;
    const nameHeader = request.headers['x-mora-filename'];
    let name = '';
    try { if (typeof nameHeader === 'string') name = decodeURIComponent(nameHeader); } catch { /* malformed URI */ }
    const extension = path.extname(name).toLowerCase();
    const length = Number(request.headers['content-length']);
    if (!isLanHash(hash) || !name || name.length > 200 || /[\x00-\x1f<>:"/\\|?*]/.test(name)
      || !AUDIO_EXTENSIONS.has(extension) || !Number.isSafeInteger(length) || length < 1 || length > LAN_AUDIO_LIMIT
      || request.headers['content-type'] !== 'application/octet-stream' || !request.body?.pipe) {
      return reply.code(400).send({ error: 'Некорректный аудиофайл для передачи' });
    }
    const folder = path.join(s.cfg.dataDir, 'incoming', 'lan');
    await fsp.mkdir(folder, { recursive: true });
    const staged = path.join(folder, crypto.randomUUID() + extension);
    try {
      await pipeline(request.body, fs.createWriteStream(staged, { flags: 'wx' }));
      const verified = await sha256File(staged);
      if (verified.hash !== hash || verified.size !== length) return reply.code(422).send({ error: 'Контрольная сумма аудиофайла не совпала' });
      let job = pending.get(hash);
      if (!job) {
        job = s.lib.importFile(staged, name, 'managed', verified).then(result => result.track.id).finally(() => pending.delete(hash));
        pending.set(hash, job);
      }
      return { trackId: await job };
    } finally { await fsp.rm(staged, { force: true }); }
  });
}
