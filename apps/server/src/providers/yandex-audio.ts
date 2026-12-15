import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../config.ts';
import type { FfmpegTools, ProbeResult } from '../ffmpeg.ts';
import { sha256File } from '../library.ts';
import { nativeDownload, networkFetch, type NetworkOptions } from '../rust-network.ts';
import { SharedPreparation } from '../public/shared-preparation.ts';
import { growingAudioInput, type GrowingAudio } from '../public/growing-audio.ts';
import { validateUncensoredMediaUrl, type UncensoredOrigin } from './yandex-uncensored.ts';

export interface YandexDownloadVariant {
  codec: string;
  bitrateInKbps: number;
  preview: boolean;
  downloadInfoUrl: string;
  direct?: boolean;
  transport?: string;
}

export interface PreparedYandexAudio {
  file: string;
  hash: string;
  size: number;
  probe: ProbeResult;
  bitrate: number;
  /** Where the verified bytes came from; absent when restored from the local hash cache. */
  origin?: 'yandex' | 'uncensored';
  restoredUrl?: string;
}

/** Candidate URLs for a restored recording, highest priority first. */
export interface YandexAudioSubstitutes {
  candidates(id: string, signal?: AbortSignal, origin?: UncensoredOrigin): Promise<string[]>;
  failed(url: string): void;
  succeeded(url: string): void;
}

/** The legacy MP3 protocol is documented by MarshalX/yandex-music-api.
 * This implementation does not use the newer encrypted-file endpoint. */
const LEGACY_MP3_SALT = 'XGRlBW9FXlekgbPrRHuSiA';
const MAX_AUDIO_BYTES = 128 * 1024 * 1024;
class InvalidSubstitute extends Error {}

export const isYandexTrackId = (id: string): boolean => /^(?:\d+|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?::\d+)?$/i.test(id);

/** No account headers are ever sent to the media/CDN transport. */
export function validateYandexMediaUrl(value: string, apiBase: string): URL {
  let u: URL;
  try { u = new URL(value); } catch { throw new Error('Яндекс вернул некорректный адрес аудио'); }
  const base = new URL(apiBase);
  const testOrigin = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname) && u.origin === base.origin;
  const domain = ['yandex.net', 'yandex.ru', 'yandex.com', 'yandexmusic.net', 'yandexmusic.ru']
    .some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`));
  if (u.username || u.password || (!testOrigin && (u.protocol !== 'https:' || !domain || (u.port && u.port !== '443')))) {
    throw new Error('Яндекс вернул неподдерживаемый адрес аудио');
  }
  return u;
}

/** Parses a tiny fixed XML schema, rejecting DTD/entities instead of evaluating XML. */
export function parseYandexDownloadXml(xml: string, apiBase: string): string {
  if (xml.length > 65536 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Некорректное описание аудио Яндекса');
  const field = (name: string) => {
    const matches = [...xml.matchAll(new RegExp(`<${name}>\\s*([^<>]*)\\s*</${name}>`, 'g'))];
    if (matches.length !== 1) throw new Error('Неполное описание аудио Яндекса');
    return matches[0][1].trim().replace(/&amp;/g, '&');
  };
  const host = field('host'), sourcePath = field('path'), ts = field('ts'), salt = field('s');
  if (!/^[a-z\d.:[\]-]+$/i.test(host) || !/^[a-f\d]{1,64}$/i.test(ts) || !/^\/[\w./%+=,@~-]+$/.test(sourcePath)
    || sourcePath.includes('..') || !/^[\w+-]+$/.test(salt)) throw new Error('Некорректное описание аудио Яндекса');
  const sign = crypto.createHash('md5').update(LEGACY_MP3_SALT + sourcePath.slice(1) + salt).digest('hex');
  const base = new URL(apiBase);
  const scheme = host === base.host && ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname) ? base.protocol : 'https:';
  return validateYandexMediaUrl(`${scheme}//${host}/get-mp3/${sign}/${ts}${sourcePath}`, apiBase).href;
}

export class YandexAudio {
  private pending = new SharedPreparation<PreparedYandexAudio>();
  private restoring = new SharedPreparation<PreparedYandexAudio | null>();
  private growing = new WeakMap<AbortSignal, GrowingAudio>();

  constructor(private cfg: AppConfig, private ff: FfmpegTools, private apiBase: string,
    private variants: (id: string, signal?: AbortSignal) => Promise<YandexDownloadVariant[]>,
    private substitutes?: YandexAudioSubstitutes,
    /** Production always uses validateUncensoredMediaUrl; tests may point at a local fixture. */
    private acceptSubstitute: (value: string, expectedId?: string) => URL = validateUncensoredMediaUrl) {}

  private async response(url: string, timeout = 120000, signal?: AbortSignal, maxBytes?: number, priority?: 0 | 1 | 2 | 3): Promise<Response> {
    let current = validateYandexMediaUrl(url, this.apiBase);
    for (let redirects = 0; redirects <= 3; redirects++) {
      let r: Response;
      try { r = await networkFetch(current, { redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) }, maxBytes, priority); }
      catch { throw new Error('Не удалось загрузить аудио Яндекса: проверьте подключение'); }
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel();
        const location = r.headers.get('location');
        if (!location) break;
        current = validateYandexMediaUrl(new URL(location, current).href, this.apiBase);
        continue;
      }
      if (!r.ok || !r.body) {
        await r.body?.cancel();
        throw new Error(`Аудио Яндекса недоступно (HTTP ${r.status})`);
      }
      return r;
    }
    throw new Error('Слишком много перенаправлений аудио Яндекса');
  }

  prepare(id: string, duration: number, expectedHash?: string, options: { signal?: AbortSignal; priority?: 0 | 1 | 2 | 3; expectedBitrate?: number; restoredUrl?: string } = {}): Promise<PreparedYandexAudio> {
    return this.acquire(id, duration, expectedHash, options);
  }

  restoreSaved(id: string, duration: number, signal: AbortSignal, priority: 0 | 1 | 2 | 3): Promise<PreparedYandexAudio | null> {
    return this.restoring.run(`${id.split(':')[0]}:${duration}`, { signal },
      worker => this.prepareSubstitute(id, duration, worker, priority, 'fck'));
  }

  async playbackInput(id: string, duration: number, signal: AbortSignal, priority: 0 | 1 | 2 | 3,
    verified: (media: PreparedYandexAudio) => void) {
    let worker: AbortSignal | undefined;
    const result = this.acquire(id, duration, undefined, { signal, priority, onJoin: joined => { worker = joined; } })
      .then(media => { verified(media); return media.file; });
    void result.catch(() => {});
    await Promise.resolve();
    const transfer = worker && this.growing.get(worker);
    return transfer ? growingAudioInput({ get staging() { return transfer.staging; },
      get done() { return transfer.done; }, get error() { return transfer.error; }, result }, signal) : result;
  }

  private acquire(id: string, duration: number, expectedHash: string | undefined,
    options: { signal?: AbortSignal; priority?: 0 | 1 | 2 | 3; expectedBitrate?: number; restoredUrl?: string; onJoin?: (signal: AbortSignal) => void }) {
    if (!isYandexTrackId(id)) return Promise.reject(new Error('Некорректный ID трека Яндекса'));
    if (expectedHash && !/^[a-f\d]{64}$/.test(expectedHash)) return Promise.reject(new Error('Некорректный хеш аудио'));
    const key = `${id}:${expectedHash ?? ''}`;
    return this.pending.run(key, options, signal => {
      const priority = options.priority ?? 2;
      if (expectedHash) return this.run(id, duration, expectedHash, signal, priority, undefined, options.expectedBitrate, options.restoredUrl);
      const staging = path.join(this.cfg.dataDir, 'remote', 'yandex', `incoming-${crypto.randomUUID()}`);
      const task = this.run(id, duration, undefined, signal, priority, staging);
      const transfer: GrowingAudio = { staging, done: false, error: null, result: task.then(media => media.file) };
      this.growing.set(signal, transfer);
      void transfer.result.then(() => { transfer.done = true; }, (error: Error) => {
        transfer.error = error;
        transfer.done = true;
      });
      return task;
    });
  }

  async cover(url: string): Promise<{ data: Buffer; type: string } | null> {
    try {
      const r = await this.response(url, 8000);
      const rawType = (r.headers.get('content-type')?.split(';')[0] ?? '').trim().toLowerCase();
      const type = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) { await r.body?.cancel(); return null; }
      const reader = r.body!.getReader(); const parts: Uint8Array[] = []; let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          bytes += value.length; if (bytes > 4 * 1024 * 1024) return null;
          parts.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      return { data: Buffer.concat(parts), type };
    } catch { return null; }
  }

  private async run(id: string, duration: number, expectedHash: string | undefined, signal: AbortSignal,
    priority: 0 | 1 | 2 | 3, staging?: string, expectedBitrate?: number, restoredUrl?: string): Promise<PreparedYandexAudio> {
    signal?.throwIfAborted();
    const economy = !expectedHash && this.cfg.desktopAudioQuality === 'economy';
    const dir = path.join(this.cfg.dataDir, 'remote', 'yandex');
    await fsp.mkdir(dir, { recursive: true });
    const cached = expectedHash ? path.join(dir, `${expectedHash}.mp3`) : null;
    if (cached && fs.existsSync(cached)) {
      const content = await sha256File(cached);
      if (content.hash === expectedHash) {
        const probe = await this.ff.probe(cached);
        this.validateAudio(probe, duration);
        return { file: cached, ...content, probe, bitrate: Math.round((probe.bitrate ?? 0) / 1000) };
      }
      await fsp.rm(cached, { force: true });
    }
    if (expectedHash && restoredUrl) {
      try {
        const restored = await this.downloadSubstitute(id.split(':')[0], restoredUrl, duration, signal, priority);
        if (restored.hash === expectedHash) return restored;
      } catch {
        signal.throwIfAborted();
      }
    }
    // Unverified imports may select any catalog; saved tracks upgrade during playback preparation.
    const restored = expectedHash ? null : await this.prepareSubstitute(id, duration, signal, priority);
    if (restored) return restored;
    const all = await this.variants(id, signal);
    signal?.throwIfAborted();
    const choices = all.filter((v) => v.codec === 'mp3' && v.preview === false && (!v.transport || v.transport === 'raw') && !!v.downloadInfoUrl)
      .sort((a, b) => {
        if (expectedBitrate) return Math.abs(a.bitrateInKbps - expectedBitrate) - Math.abs(b.bitrateInKbps - expectedBitrate);
        if (economy) return (a.bitrateInKbps || Infinity) - (b.bitrateInKbps || Infinity);
        return (b.bitrateInKbps || 0) - (a.bitrateInKbps || 0);
      });
    if (!choices.length) throw new Error(all.some((v) => v.preview)
      ? 'Яндекс отдаёт только превью. Для AutoMix нужен полный трек, доступный вашему аккаунту.'
      : 'Полный MP3-поток этого трека недоступен. Зашифрованные форматы в этом адаптере не поддерживаются.');
    // Re-resolve expiring URLs on every attempt; never persist a signed URL.
    const choice = choices[0];
    let directUrl = choice.downloadInfoUrl;
    if (!choice.direct) {
      const r = await this.response(choice.downloadInfoUrl, 15000, signal);
      const reader = r.body!.getReader();
      const parts: Uint8Array[] = []; let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          bytes += value.length;
          if (bytes > 65536) throw new Error('Описание аудио Яндекса слишком большое');
          parts.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      directUrl = parseYandexDownloadXml(Buffer.concat(parts).toString('utf8'), this.apiBase);
    }
    if (staging) await fsp.mkdir(staging, { recursive: false });
    const temp = staging ? path.join(staging, 'track.mp3') : path.join(dir, `incoming-${crypto.randomUUID()}.mp3`);
    try {
      const checked = validateYandexMediaUrl(directUrl, this.apiBase);
      const native = !staging && await this.downloadWithHelper(checked.href, temp, { maxBytes: MAX_AUDIO_BYTES, timeoutMs: 120000, priority, signal,
        allowedDomains: ['yandex.net', 'yandex.ru', 'yandex.com', 'yandexmusic.net', 'yandexmusic.ru'],
        allowedOrigin: ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(this.apiBase).hostname) ? new URL(this.apiBase).origin : undefined });
      if (!native) {
        const r = await this.response(directUrl, 120000, signal, MAX_AUDIO_BYTES, priority);
        const reader = r.body!.getReader();
        const out = await fsp.open(temp, 'wx'); let bytes = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read(); if (done) break;
            bytes += value.length;
            if (bytes > MAX_AUDIO_BYTES) throw new Error('Аудиофайл Яндекса слишком большой');
            await out.writeFile(value);
          }
        } finally { await out.close(); await reader.cancel().catch(() => {}); }
      }
      return await this.finish(temp, duration, 'yandex', choice.bitrateInKbps, signal, dir);
    } finally {
      await fsp.rm(temp, { force: true });
      if (staging) await fsp.rmdir(staging);
    }
  }

  /** A restored recording is accepted only after the same MP3 and duration checks as the account stream. */
  private async prepareSubstitute(id: string, duration: number, signal?: AbortSignal, priority: 0 | 1 | 2 | 3 = 2, origin?: UncensoredOrigin): Promise<PreparedYandexAudio | null> {
    const resolver = this.substitutes;
    if (!resolver) return null;
    const baseId = id.split(':')[0];
    let urls: string[];
    // A cold catalog must never delay playback for long; the shared load continues in the background.
    const budget = AbortSignal.timeout(1500);
    try { urls = await resolver.candidates(baseId, signal ? AbortSignal.any([signal, budget]) : budget, origin); } catch { return null; }
    for (const url of urls) {
      signal?.throwIfAborted();
      try {
        const media = await this.downloadSubstitute(baseId, url, duration, signal, priority);
        resolver.succeeded(url);
        return media;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof InvalidSubstitute) resolver.failed(url);
      }
    }
    return null;
  }

  private async downloadSubstitute(id: string, url: string, duration: number, signal?: AbortSignal, priority: 0 | 1 | 2 | 3 = 2): Promise<PreparedYandexAudio> {
    const dir = path.join(this.cfg.dataDir, 'remote', 'yandex');
    await fsp.mkdir(dir, { recursive: true });
    const temp = path.join(dir, `incoming-${crypto.randomUUID()}.mp3`);
    try {
      const checked = this.acceptSubstitute(url, id);
      const native = await this.downloadWithHelper(checked.href, temp, { maxBytes: MAX_AUDIO_BYTES, timeoutMs: 90000, priority, signal,
        allowedDomains: ['githubusercontent.com', 'github.com'] });
      if (!native) {
        const r = await this.substituteResponse(checked, id, 90000, signal, priority);
        const reader = r.body!.getReader();
        const out = await fsp.open(temp, 'wx'); let bytes = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read(); if (done) break;
            bytes += value.length;
            if (bytes > MAX_AUDIO_BYTES) throw new InvalidSubstitute('Восстановленный трек слишком большой');
            await out.writeFile(value);
          }
        } finally { await out.close(); await reader.cancel().catch(() => {}); }
      }
      const media = await this.finish(temp, duration, 'uncensored', undefined, signal);
      return { ...media, restoredUrl: checked.href };
    } finally { await fsp.rm(temp, { force: true }); }
  }

  private async downloadWithHelper(url: string, temp: string, options: NetworkOptions): Promise<boolean> {
    const pending = nativeDownload(url, temp, options);
    if (!pending) return false;
    try { await pending; return true; }
    catch (error) {
      if (error instanceof Error && error.message === 'cannot create download file') return false;
      throw error;
    }
  }

  private async substituteResponse(input: URL, id: string, timeout: number, signal: AbortSignal | undefined, priority: 0 | 1 | 2 | 3): Promise<Response> {
    let current = this.acceptSubstitute(input.href, id);
    for (let redirects = 0; redirects <= 2; redirects++) {
      let r: Response;
      try { r = await networkFetch(current, { redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) }, MAX_AUDIO_BYTES, priority); }
      catch { throw new Error('Не удалось загрузить восстановленный трек'); }
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel();
        const location = r.headers.get('location');
        if (!location) break;
        current = this.acceptSubstitute(new URL(location, current).href, id);
        continue;
      }
      if (!r.ok || !r.body) {
        await r.body?.cancel();
        const message = `Восстановленный трек недоступен (HTTP ${r.status})`;
        if (r.status === 404 || r.status === 410) throw new InvalidSubstitute(message);
        throw new Error(message);
      }
      return r;
    }
    throw new Error('Слишком много перенаправлений восстановленного трека');
  }

  private async finish(temp: string, duration: number, origin: 'yandex' | 'uncensored', bitrate?: number, signal?: AbortSignal,
    dir = path.dirname(temp)): Promise<PreparedYandexAudio> {
    const [format, bytes] = await Promise.allSettled([this.ff.probe(temp), sha256File(temp)]);
    if (format.status === 'rejected') throw new Error(origin === 'yandex'
      ? 'Яндекс вернул файл, который не удалось декодировать' : 'Восстановленный трек не удалось декодировать');
    const probe = format.value;
    try { this.validateAudio(probe, duration); }
    catch (error) {
      if (origin === 'uncensored' && error instanceof Error) throw new InvalidSubstitute(error.message);
      throw error;
    }
    if (bytes.status === 'rejected') throw bytes.reason;
    const content = bytes.value;
    signal?.throwIfAborted();
    const file = path.join(dir, `${content.hash}.mp3`);
    if (!fs.existsSync(file)) {
      try { await fsp.rename(temp, file); }
      catch (error) {
        // Two distinct catalog IDs may resolve to identical audio. On Windows
        // the second atomic rename can fail because the first published it.
        // Accept only the verified same content, never an arbitrary file.
        const existing = await sha256File(file).catch(() => null);
        if (existing?.hash !== content.hash) throw error;
      }
    }
    return { file, ...content, probe, bitrate: bitrate ?? Math.round((probe.bitrate ?? 0) / 1000), origin };
  }

  private validateAudio(probe: ProbeResult, expectedDuration: number): void {
    if (!probe.hasAudio || probe.codec !== 'mp3' || !(probe.duration > 0.2)) throw new Error('Яндекс не предоставил полный декодируемый MP3');
    if (expectedDuration > 0 && Math.abs(probe.duration - expectedDuration) > Math.max(1, expectedDuration * 0.02)) {
      throw new Error('Длительность аудио не совпадает с треком: возможно, Яндекс вернул превью или другую версию');
    }
  }
}
