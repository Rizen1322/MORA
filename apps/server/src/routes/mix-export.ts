import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  CHUNK_FRAMES,
  DEFAULT_PLAYBACK,
  MixerCore,
  buildMixTracklist,
  fallbackWithoutVocalStems,
  normalizationGain,
  planToArmed,
  type MixExportChapter,
  type MixerEvent,
  type TransitionPlan,
} from '@automix/core';
import type { Services } from '../app.ts';
import { getSettings } from '../automix.ts';
import { q } from '../db.ts';
import type { TrackRow } from '../library.ts';

export type MixExportFormat = 'wav' | 'm4a' | 'mp3';
export type MixExportStatus = 'running' | 'done' | 'error';

export interface MixExportJob {
  jobId: string;
  playlistId: string;
  title: string;
  format: MixExportFormat;
  status: MixExportStatus;
  progress: number;
  trackIndex: number;
  totalTracks: number;
  chapters: MixExportChapter[];
  error?: string;
  dir: string;
  audioPath: string | null;
  txtPath: string | null;
  cuePath: string | null;
  abort: AbortController;
  task?: Promise<void>;
}

const SAMPLE_RATE = 44100;

function sanitizeFilename(name: string): string {
  return Array.from(name.replace(/[\u0000-\u001f\u007f\ud800-\udfff<>:"/\\|?*]+/gu, '_').trim()).slice(0, 120).join('') || 'mix';
}

async function writeAt(fh: fsp.FileHandle, bytes: Buffer, position: number): Promise<void> {
  for (let offset = 0; offset < bytes.length;) {
    const { bytesWritten } = await fh.write(bytes, offset, bytes.length - offset, position + offset);
    if (!bytesWritten) throw new Error('Не удалось записать аудио микса');
    offset += bytesWritten;
  }
}

function writeWavHeader(buf: Buffer, sampleRate: number, channels: number, dataBytes: number): void {
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM subchunk size
  buf.writeUInt16LE(1, 20); // PCM format = 1
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28); // byte rate
  buf.writeUInt16LE(channels * 2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
}

function splitStereoF32(raw: Buffer, maxFrames: number): { L: Float32Array; R: Float32Array; frames: number } {
  const frames = Math.min(maxFrames, Math.floor(raw.length / 8));
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    L[i] = raw.readFloatLE(i * 8);
    R[i] = raw.readFloatLE(i * 8 + 4);
  }
  return { L, R, frames };
}

function transcodeWithFfmpeg(ffmpegBin: string, wavPath: string, outPath: string, format: 'mp3' | 'm4a', signal: AbortSignal): Promise<void> {
  const args = format === 'mp3'
    ? ['-v', 'error', '-y', '-i', wavPath, '-c:a', 'libmp3lame', '-b:a', '320k', outPath]
    : ['-v', 'error', '-y', '-i', wavPath, '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', outPath];
  return new Promise((resolve, reject) => {
    execFile(ffmpegBin, args, { timeout: 600_000, windowsHide: true, signal }, (err, _out, stderr) => {
      if (!err) return resolve();
      const msg = String(stderr || err.message || '');
      const missingEncoder = (err as NodeJS.ErrnoException).code === 'ENOENT'
        || /Unknown encoder|Encoder .+ not found|not found/i.test(msg);
      reject(Object.assign(new Error(msg || 'ffmpeg transcode error'), { missingEncoder }));
    });
  });
}

export class MixExportManager {
  private readonly jobs = new Map<string, MixExportJob>();
  private readonly baseDir: string;

  constructor(private readonly s: Services) {
    this.baseDir = path.join(s.cfg.dataDir, 'cache', 'mix-exports');
    fs.mkdirSync(this.baseDir, { recursive: true });
  }

  get(jobId: string): MixExportJob | undefined {
    return this.jobs.get(jobId);
  }

  publicState(job: MixExportJob) {
    return {
      jobId: job.jobId,
      playlistId: job.playlistId,
      title: job.title,
      format: job.format,
      status: job.status,
      progress: job.progress,
      trackIndex: job.trackIndex,
      totalTracks: job.totalTracks,
      chapters: job.chapters,
      ...(job.error ? { error: job.error } : {}),
    };
  }

  private emitProgress(job: MixExportJob): void {
    if (job.abort.signal.aborted) return;
    this.s.events.emit({
      type: 'mix-export',
      jobId: job.jobId,
      format: job.format,
      status: job.status,
      progress: job.progress,
      trackIndex: job.trackIndex,
      totalTracks: job.totalTracks,
      ...(job.error ? { error: job.error } : {}),
    });
  }

  start(playlistId: string, title: string, entries: { entryId: number; trackId: string }[], format: MixExportFormat): MixExportJob {
    const jobId = crypto.randomUUID();
    const dir = path.join(this.baseDir, jobId);
    fs.mkdirSync(dir, { recursive: true });
    const job: MixExportJob = {
      jobId,
      playlistId,
      title,
      format,
      status: 'running',
      progress: 0,
      trackIndex: 0,
      totalTracks: entries.length,
      chapters: [],
      dir,
      audioPath: null,
      txtPath: null,
      cuePath: null,
      abort: new AbortController(),
    };
    this.jobs.set(jobId, job);
    this.emitProgress(job);
    job.task = this.run(job, entries);
    return job;
  }

  async cancel(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    this.jobs.delete(jobId);
    job.abort.abort();
    await job.task;
    await fsp.rm(job.dir, { recursive: true, force: true }).catch(() => {});
    return true;
  }

  async close(): Promise<void> {
    await Promise.all([...this.jobs.keys()].map(id => this.cancel(id)));
  }

  private async run(job: MixExportJob, entries: { entryId: number; trackId: string }[]): Promise<void> {
    const { lib, pcm, automix, analysis, providers, stems, db, cfg } = this.s;
    const { signal } = job.abort;
    const sr = SAMPLE_RATE;
    const wavPath = path.join(job.dir, 'mix.wav');
    let fh: fsp.FileHandle | null = null;
    try {
      const mediaTracks: TrackRow[] = [];
      const pcmEntries: { key: string; entry: ReturnType<typeof pcm.open>; totalFrames: number; track: TrackRow }[] = [];

      for (const e of entries) {
        if (signal.aborted) return;
        const t = lib.media(e.trackId);
        if (!t) throw new Error(`Трек ${e.trackId} не найден`);
        if (t.status === 'missing') throw new Error(`Файл трека «${t.title}» отсутствует`);
        const caps = providers.caps(t.provider);
        if (!caps?.playback) throw new Error(`Трек «${t.title}» недоступен для экспорта`);
        let inputPath: string | undefined;
        const existing = pcm.status(t.content_hash, sr);
        if (t.provider === 'yandex' && (!existing || existing.error)) {
          inputPath = await lib.resolveMediaPath(t.id, signal);
          if (signal.aborted) return;
        }
        const refreshed = lib.get(t.id) ?? t;
        const key = this.s.publicMusic.pcmKey(refreshed.id, refreshed.content_hash);
        const pcmEntry = pcm.open(
          key,
          sr,
          (signal) => (inputPath ? Promise.resolve(inputPath) : this.s.publicMusic.playbackInput(refreshed.id, signal)),
          refreshed.duration,
          caps.caching !== 'persistent',
        );
        pcm.pin(key, sr, 15 * 60_000);
        const head = await pcm.read(pcmEntry, 0, Math.min(CHUNK_FRAMES, Math.max(1, Math.round(refreshed.duration * sr))), 60_000, signal);
        const totalFrames = Math.max(1, Math.round(head.totalFrames || refreshed.duration * sr));
        mediaTracks.push(refreshed);
        pcmEntries.push({ key, entry: pcmEntry, totalFrames, track: refreshed });
      }

      if (signal.aborted) return;

      const stemsReady = (track: TrackRow) =>
        stems.supports(track) && stems.status(track.content_hash)?.quality?.status === 'ready';

      const plans: TransitionPlan[] = [];
      for (let i = 0; i < mediaTracks.length - 1; i++) {
        let plan = automix.plan(mediaTracks[i].id, mediaTracks[i + 1].id).plan;
        const needA = plan.vocalA?.some(([, g]) => g !== 1) ?? false;
        const needB = plan.vocalB?.some(([, g]) => g !== 1) ?? false;
        if ((needA && !stemsReady(mediaTracks[i])) || (needB && !stemsReady(mediaTracks[i + 1]))) {
          plan = fallbackWithoutVocalStems(plan);
        }
        plans.push(plan);
      }

      const settings = getSettings(db).automix;
      const firstAn = analysis.get(mediaTracks[0].content_hash);
      const gain0 = plans[0]?.gainA ?? (firstAn && settings.loudnessTarget !== null && lib.mixingPolicy.get(mediaTracks[0].provider)
        ? normalizationGain(firstAn, settings.loudnessTarget)
        : 0);

      const chapters: MixExportChapter[] = mediaTracks.map((t, idx) => ({
        index: idx + 1,
        trackId: entries[idx].trackId,
        title: t.title,
        artist: t.artist,
        startSec: 0,
        endSec: 0,
        ...(idx > 0 ? { style: (plans[idx - 1].debug?.djLab as { style?: string } | undefined)?.style ?? plans[idx - 1].method } : {}),
      }));

      const tokenToIndex = new Map<string, number>();
      const tokenFor = (idx: number) => `mix_${idx}`;
      mediaTracks.forEach((_, idx) => tokenToIndex.set(tokenFor(idx), idx));

      const pendingNeeds: Extract<MixerEvent, { type: 'need' }>[] = [];
      let currentMainIdx = 0;
      let mainDeck = 0;
      let finished = false;
      let transitionInFlight = false;
      const eventsQueue: MixerEvent[] = [];

      const mixer = new MixerCore(sr, (ev) => {
        if (ev.type === 'need') pendingNeeds.push(ev);
        else if (ev.type !== 'tick') eventsQueue.push(ev);
      });
      mixer.setPlayback(DEFAULT_PLAYBACK);

      mixer.load(0, tokenFor(0), pcmEntries[0].totalFrames, gain0, 0);
      mixer.start(0, tokenFor(0), 0);

      const armNext = (fromIdx: number, activeDeck: number) => {
        const toIdx = fromIdx + 1;
        if (toIdx >= mediaTracks.length || transitionInFlight) return;
        const plan = plans[fromIdx];
        const nextDeck = 1 - activeDeck;
        const nextToken = tokenFor(toIdx);
        mixer.load(nextDeck, nextToken, pcmEntries[toIdx].totalFrames, plan.gainB, Math.round(plan.bEntry * sr));
        mixer.arm(planToArmed(plan, sr, tokenFor(fromIdx), nextToken));
        transitionInFlight = true;
      };

      if (mediaTracks.length > 1) armNext(0, 0);

      fh = await fsp.open(wavPath, 'w');
      const header = Buffer.alloc(44);

      const blockFrames = 512;
      const bl = new Float32Array(blockFrames);
      const br = new Float32Array(blockFrames);
      const flushFrames = 16384;
      const pcmOut = Buffer.allocUnsafe(flushFrames * 4);
      let pcmOutFrames = 0;
      let totalFramesWritten = 0;

      const estimatedTotalSec = Math.max(
        1,
        mediaTracks.reduce((acc, t) => acc + Math.max(1, t.duration), 0)
          - plans.reduce((acc, p) => acc + Math.max(0, p.duration), 0),
      );
      const maxSafetyFrames = Math.ceil((mediaTracks.reduce((acc, t) => acc + Math.max(1, t.duration), 0) + 120) * sr);
      let blocksSinceYield = 0;
      let lastEmitAt = 0;

      const flushAudio = async () => {
        if (pcmOutFrames <= 0 || !fh) return;
        if ((totalFramesWritten + pcmOutFrames) * 4 + 36 > 0xffffffff) throw new Error('Размер WAV превышает 4 ГБ. Разделите плейлист на части.');
        await writeAt(fh, pcmOut.subarray(0, pcmOutFrames * 4), header.length + totalFramesWritten * 4);
        totalFramesWritten += pcmOutFrames;
        pcmOutFrames = 0;
      };

      while (!finished && !signal.aborted && totalFramesWritten + pcmOutFrames < maxSafetyFrames) {
        if (pendingNeeds.length) {
          for (const req of pendingNeeds.splice(0)) {
            const idx = tokenToIndex.get(req.token);
            if (idx === undefined) continue;
            const info = pcmEntries[idx];
            for (const c of req.chunks) {
              const from = c * CHUNK_FRAMES;
              if (req.part === 'vocals') {
                const raw = await stems.read(info.track.content_hash, sr, from, CHUNK_FRAMES).catch(() => null);
                if (raw && raw.length >= 8) {
                  const { L, R } = splitStereoF32(raw, CHUNK_FRAMES);
                  mixer.feedVocal(req.deck, req.token, c, L, R);
                }
              } else {
                const r = await pcm.read(info.entry, from, CHUNK_FRAMES, 60_000, signal);
                if (r.complete && Math.round(r.totalFrames) > 0 && Math.round(r.totalFrames) !== info.totalFrames) {
                  info.totalFrames = Math.round(r.totalFrames);
                  mixer.setLength(req.deck, req.token, info.totalFrames);
                }
                if (r.data.length >= 8) {
                  const { L, R } = splitStereoF32(r.data, CHUNK_FRAMES);
                  mixer.feed(req.deck, req.token, c, L, R);
                }
              }
            }
          }
        }

        mixer.process(bl, br, blockFrames);

        const baseOff = pcmOutFrames * 4;
        for (let i = 0; i < blockFrames; i++) {
          const sl = Math.max(-32768, Math.min(32767, Math.round(bl[i] * 32767)));
          const srSample = Math.max(-32768, Math.min(32767, Math.round(br[i] * 32767)));
          pcmOut.writeInt16LE(sl, baseOff + i * 4);
          pcmOut.writeInt16LE(srSample, baseOff + i * 4 + 2);
        }
        pcmOutFrames += blockFrames;
        if (pcmOutFrames >= flushFrames) await flushAudio();

        const currentClockSec = (totalFramesWritten + pcmOutFrames) / sr;
        for (const ev of eventsQueue.splice(0)) {
          if (ev.type === 'swap') {
            const idx = tokenToIndex.get(ev.token);
            if (idx !== undefined && idx > currentMainIdx) {
              chapters[idx].startSec = Math.round(currentClockSec * 1000) / 1000;
              chapters[idx - 1].endSec = chapters[idx].startSec;
              currentMainIdx = idx;
              job.trackIndex = idx;
            }
          } else if (ev.type === 'transitionEnd') {
            transitionInFlight = false;
            const idx = tokenToIndex.get(ev.token);
            if (idx !== undefined) {
              mainDeck = 1 - mainDeck;
              if (chapters[idx].startSec === 0 && idx > 0) {
                chapters[idx].startSec = Math.round(currentClockSec * 1000) / 1000;
                chapters[idx - 1].endSec = chapters[idx].startSec;
                currentMainIdx = idx;
                job.trackIndex = idx;
              }
              if (idx + 1 < mediaTracks.length) armNext(idx, mainDeck);
            }
          } else if (ev.type === 'underrun') {
            throw new Error('Не удалось свести треки без пропусков');
          } else if (ev.type === 'transitionAborted' || ev.type === 'disarmed'
            || (ev.type === 'fallback' && (ev.reason === 'a_ended_before_transition' || ev.reason === 'deck_missing'))) {
            transitionInFlight = false;
          } else if (ev.type === 'ended') {
            const idx = tokenToIndex.get(ev.token);
            if (idx === mediaTracks.length - 1) {
              finished = true;
            } else if (idx !== undefined && idx === currentMainIdx && !transitionInFlight && idx + 1 < mediaTracks.length) {
              // Fallback if outgoing track ended before a transition was armed/started.
              const nextIdx = idx + 1;
              const nextDeck = 1 - mainDeck;
              mixer.load(nextDeck, tokenFor(nextIdx), pcmEntries[nextIdx].totalFrames, plans[idx].gainB, 0);
              mixer.start(nextDeck, tokenFor(nextIdx), 0);
              mainDeck = nextDeck;
              chapters[nextIdx].startSec = Math.round(currentClockSec * 1000) / 1000;
              chapters[idx].endSec = chapters[nextIdx].startSec;
              currentMainIdx = nextIdx;
              job.trackIndex = nextIdx;
              if (nextIdx + 1 < mediaTracks.length) armNext(nextIdx, mainDeck);
            }
          }
        }

        blocksSinceYield++;
        if (blocksSinceYield >= 64) {
          blocksSinceYield = 0;
          const now = Date.now();
          const renderRatio = Math.min(0.9, ((totalFramesWritten + pcmOutFrames) / sr) / estimatedTotalSec * 0.9);
          job.progress = Math.round(renderRatio * 1000) / 1000;
          if (now - lastEmitAt >= 400) {
            lastEmitAt = now;
            this.emitProgress(job);
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (signal.aborted) {
        await fh.close().catch(() => {});
        return;
      }

      if (!finished) throw new Error('Не удалось завершить воспроизведение микса');
      await flushAudio();
      const dataBytes = totalFramesWritten * 4;
      writeWavHeader(header, sr, 2, dataBytes);
      await writeAt(fh, header, 0);
      await fh.close();
      fh = null;

      const totalSec = Math.round((totalFramesWritten / sr) * 1000) / 1000;
      if (chapters.length) {
        for (let i = 0; i < chapters.length - 1; i++) {
          if (chapters[i].endSec <= chapters[i].startSec) chapters[i].endSec = chapters[i + 1].startSec || totalSec;
        }
        chapters[chapters.length - 1].endSec = totalSec;
      }
      job.chapters = chapters;

      const txtPath = path.join(job.dir, 'tracklist.txt');
      const cuePath = path.join(job.dir, 'tracklist.cue');
      await fsp.writeFile(txtPath, buildMixTracklist(chapters, 'txt', job.title), 'utf8');
      await fsp.writeFile(cuePath, buildMixTracklist(chapters, 'cue', job.title), 'utf8');
      job.txtPath = txtPath;
      job.cuePath = cuePath;

      if (job.format === 'wav') {
        job.audioPath = wavPath;
      } else {
        const outPath = path.join(job.dir, `mix.${job.format}`);
        try {
          await transcodeWithFfmpeg(cfg.ffmpeg, wavPath, outPath, job.format, signal);
          job.audioPath = outPath;
          await fsp.rm(wavPath, { force: true }).catch(() => {});
        } catch (err) {
          if ((err as { missingEncoder?: boolean }).missingEncoder) {
            // Fall back cleanly to WAV when MP3/AAC encoder is missing in this build.
            job.format = 'wav';
            job.audioPath = wavPath;
          } else {
            throw err;
          }
        }
      }

      if (signal.aborted) return;
      job.progress = 1;
      job.trackIndex = mediaTracks.length;
      job.status = 'done';
      this.emitProgress(job);
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      if (signal.aborted) return;
      job.status = 'error';
      job.error = (err as Error).message || 'Ошибка экспорта микса';
      this.emitProgress(job);
    }
  }
}

export function registerMixExportRoutes(app: FastifyInstance, s: Services): MixExportManager {
  const manager = new MixExportManager(s);

  app.post<{ Params: { id: string }; Body: { format?: string } }>('/api/playlists/:id/export-mix', async (req, reply) => {
    const playlist = q(s.db, 'SELECT id, name FROM playlists WHERE id = ?').get(req.params.id) as { id: string; name: string } | undefined;
    if (!playlist) return reply.code(404).send({ error: 'плейлист не найден' });
    const rawFormat = req.body?.format ?? 'wav';
    if (rawFormat !== 'wav' && rawFormat !== 'm4a' && rawFormat !== 'mp3') {
      return reply.code(400).send({ error: 'Неподдерживаемый формат (wav, m4a, mp3)' });
    }
    const entries = q(s.db, 'SELECT id AS entryId, track_id AS trackId FROM playlist_tracks WHERE playlist_id = ? ORDER BY position, id')
      .all(playlist.id) as { entryId: number; trackId: string }[];
    if (!entries.length) return reply.code(400).send({ error: 'Плейлист пуст' });
    const job = manager.start(playlist.id, playlist.name, entries, rawFormat);
    return { jobId: job.jobId };
  });

  app.get<{ Params: { jobId: string } }>('/api/mix-exports/:jobId', async (req, reply) => {
    const job = manager.get(req.params.jobId);
    if (!job) return reply.code(404).send({ error: 'Задача экспорта не найдена' });
    return manager.publicState(job);
  });

  app.get<{ Params: { jobId: string } }>('/api/mix-exports/:jobId/download', async (req, reply) => {
    const job = manager.get(req.params.jobId);
    if (!job) return reply.code(404).send({ error: 'Задача экспорта не найдена' });
    if (job.status !== 'done' || !job.audioPath || !fs.existsSync(job.audioPath)) {
      return reply.code(409).send({ error: job.error ?? 'Микс ещё не готов' });
    }
    const mime = job.format === 'mp3' ? 'audio/mpeg' : job.format === 'm4a' ? 'audio/mp4' : 'audio/wav';
    const filename = `${sanitizeFilename(job.title)}.${job.format}`;
    const ascii = /[^\x20-\x7e]/.test(filename) ? `mix.${job.format}` : filename;
    const encoded = encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    reply.header('Content-Type', mime);
    reply.header('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`);
    return reply.send(fs.createReadStream(job.audioPath));
  });

  app.get<{ Params: { jobId: string }; Querystring: { format?: string } }>('/api/mix-exports/:jobId/tracklist', async (req, reply) => {
    const job = manager.get(req.params.jobId);
    if (!job) return reply.code(404).send({ error: 'Задача экспорта не найдена' });
    const fmt = req.query.format === 'cue' ? 'cue' : 'txt';
    if (job.status !== 'done') {
      return reply.code(409).send({ error: job.error ?? 'Треклист ещё формируется' });
    }
    const text = buildMixTracklist(job.chapters, fmt, job.title);
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    return reply.send(text);
  });

  app.delete<{ Params: { jobId: string } }>('/api/mix-exports/:jobId', async (req, reply) => {
    const ok = await manager.cancel(req.params.jobId);
    if (!ok) return reply.code(404).send({ error: 'Задача экспорта не найдена' });
    return { ok: true };
  });

  return manager;
}
