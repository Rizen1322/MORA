import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const FEED = 'https://github.com/Rizen1322/MORA/releases/latest/download/';
const LIMIT = 400 * 1048576;
const newer = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// A newer download may already be in progress when the shell becomes ready.
export async function pruneInstallers(profile, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return;
  const io = fs.promises;
  for (const entry of await io.readdir(profile, { withFileTypes: true })) {
    const staging = /^app-updates\.download-[a-zA-Z0-9]{6}$/.test(entry.name);
    if (!entry.isDirectory() || (!staging && entry.name !== 'app-updates')) continue;
    const dir = path.join(profile, entry.name);
    const files = await io.readdir(dir, { withFileTypes: true });
    for (const file of files) {
      const match = /^MORA-Setup-(\d+\.\d+\.\d+)\.exe$/.exec(file.name);
      if (!file.isFile() || !match || newer(match[1], version)) continue;
      const installer = path.join(dir, file.name);
      if (staging && Date.now() - (await io.stat(installer)).mtimeMs < 86400000) continue;
      await io.unlink(installer);
      if (staging && files.length === 1) await io.rmdir(dir);
    }
  }
}

class FatalUpdateError extends Error {
  constructor(message) {
    super(message);
    this.fatal = true;
  }
}

function isFatalError(error) {
  if (!error) return false;
  if (error.fatal) return true;
  const code = String(error.code ?? '');
  const msg = String(error.message ?? '');
  if (['ENOSPC', 'EACCES', 'EPERM', 'EROFS'].includes(code) || msg === 'ENOSPC') return true;
  if (/sha512 checksum mismatch|Размер обновления не совпадает/i.test(msg)) return true;
  if (error.name === 'TypeError' && /locked|disturbed|unusable/i.test(msg)) return true;
  return false;
}

function waitAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * electron-updater-shaped adapter over the same latest.yml feed, so AppUpdates drives it unchanged.
 */
export class GithubNsisUpdater {
  /**
   * @param {{
   *   directory: string;
   *   currentVersion: string;
   *   fetcher?: (url: string, init?: RequestInit, maxBytes?: number) => Promise<Response>;
   *   fallbackFetcher?: ((url: string, init?: RequestInit, maxBytes?: number) => Promise<Response>) | null;
   *   feed?: string;
   *   maxRetries?: number;
   *   retryBaseDelayMs?: number;
   *   stallTimeoutMs?: number;
   * }} options
   */
  constructor({
    directory,
    currentVersion,
    fetcher = fetch,
    fallbackFetcher = null,
    feed = FEED,
    maxRetries = 4,
    retryBaseDelayMs = 150,
    stallTimeoutMs = 45_000,
  }) {
    Object.assign(this, {
      directory,
      currentVersion,
      fetcher,
      fallbackFetcher,
      feed,
      maxRetries,
      retryBaseDelayMs,
      stallTimeoutMs,
      listeners: new Map(),
      info: null,
    });
  }
  on(event, callback) { this.listeners.set(event, [...this.listeners.get(event) ?? [], callback]); }
  emit(event, value) { for (const callback of this.listeners.get(event) ?? []) callback(value); }

  async checkForUpdates() {
    const fetchMeta = async (fn) => {
      const response = await fn(`${this.feed}latest.yml`, { headers: { 'User-Agent': 'MORA-updater' } }, 65536);
      if (!response.ok) throw Error(`Сервер обновлений ответил ${response.status}`);
      return response.text();
    };
    let text;
    try {
      text = await fetchMeta(this.fetcher);
    } catch (error) {
      if (!this.fallbackFetcher) throw error;
      text = await fetchMeta(this.fallbackFetcher);
    }
    const field = (name) => new RegExp(`^${name}: *'?([^'\\r\\n]+)`, 'm').exec(text)?.[1];
    const version = field('version'), file = field('path'), sha512 = field('sha512'), size = Number(/^ +size: *(\d+)/m.exec(text)?.[1]);
    if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !/^MORA-Setup-\d+\.\d+\.\d+\.exe$/.test(file ?? '') ||
        !/^[A-Za-z0-9+/]{86}==$/.test(sha512 ?? '') || !(size > 0 && size <= LIMIT)) throw Error('Некорректное описание обновления');
    if (!newer(version, this.currentVersion)) return { isUpdateAvailable: false, updateInfo: { version } };
    this.info = { version, file, sha512, size };
    const controller = new AbortController();
    const cancellationToken = { cancelled: false, signal: controller.signal, cancel() { this.cancelled = true; controller.abort(); } };
    const installedFile = path.join(this.directory, file);
    this.ready = null;
    try {
      if ((await fs.promises.stat(installedFile)).size === size) {
        const digest = crypto.createHash('sha512');
        for await (const chunk of fs.createReadStream(installedFile)) digest.update(chunk);
        if (digest.digest('base64') === sha512) this.ready = { version, file };
      }
    } catch { /* Missing or unreadable cached installer can be downloaded again. */ }
    return { isUpdateAvailable: true, cancellationToken, updateInfo: { version, files: [{ url: file, size }] }, cached: !!this.ready };
  }

  async downloadUpdate(token) {
    const { version, file, sha512, size } = this.info;
    this.ready = null;
    let received = 0;
    let staging;
    let promoted = false;
    try {
      fs.mkdirSync(path.dirname(this.directory), { recursive: true });
      staging = fs.mkdtempSync(`${this.directory}.download-`);
      const partPath = path.join(staging, file);

      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        token.signal.throwIfAborted();
        if (attempt > 0 && fs.existsSync(partPath)) {
          received = fs.statSync(partPath).size;
        }
        const useFallback = !!this.fallbackFetcher && attempt >= 2;
        const activeFetcher = useFallback ? this.fallbackFetcher : this.fetcher;
        const attemptAbort = new AbortController();
        let stalled = false;
        let watchdog;
        const armWatchdog = () => {
          clearTimeout(watchdog);
          if (this.stallTimeoutMs > 0) {
            watchdog = setTimeout(() => {
              stalled = true;
              attemptAbort.abort(Error('HTTP request timed out'));
            }, this.stallTimeoutMs);
          }
        };
        const onCancel = () => attemptAbort.abort(token.signal.reason ?? Error('Cancelled'));
        token.signal.addEventListener('abort', onCancel, { once: true });

        let response = null;
        let writer = null;
        try {
          armWatchdog();
          const headers = {
            'User-Agent': 'MORA-updater',
            Accept: 'application/octet-stream',
            ...(received > 0 ? { Range: `bytes=${received}-` } : {}),
          };
          response = await activeFetcher(`${this.feed}${file}`, { signal: attemptAbort.signal, headers }, LIMIT);
          if (!response.ok || !response.body) {
            const status = response.status;
            await response.body?.cancel().catch(() => {});
            if (status === 416 && received > 0) {
              received = 0;
              fs.rmSync(partPath, { force: true });
              continue;
            }
            if ([400, 401, 403, 404, 410].includes(status)) {
              throw new FatalUpdateError(`Сервер обновлений ответил ${status}`);
            }
            throw Error(`Сервер обновлений ответил ${status}`);
          }

          let resuming = received > 0 && response.status === 206;
          if (resuming) {
            const rangeHeader = response.headers?.get?.('content-range');
            const rangeMatch = rangeHeader ? /^bytes\s+(\d+)-/i.exec(rangeHeader) : null;
            if (rangeMatch && Number(rangeMatch[1]) !== received) {
              resuming = false;
            }
          }
          if (!resuming && received > 0) {
            received = 0;
          }

          const progress = new Transform({
            transform: (chunk, _encoding, done) => {
              armWatchdog();
              received += chunk.length;
              if (received > size) return done(new FatalUpdateError('Размер обновления не совпадает'));
              this.emit('download-progress', { percent: (received / size) * 100 });
              done(null, chunk);
            },
          });
          writer = fs.createWriteStream(partPath, { flags: resuming ? 'a' : 'w' });
          await pipeline(Readable.fromWeb(response.body), progress, writer, { signal: attemptAbort.signal });
          token.signal.throwIfAborted();

          const finalSize = fs.statSync(partPath).size;
          if (finalSize < size) {
            received = finalSize;
            throw Error(`HTTP body interrupted (${finalSize}/${size})`);
          }
          if (finalSize > size) {
            throw new FatalUpdateError('Размер обновления не совпадает');
          }
          const digest = crypto.createHash('sha512');
          for await (const chunk of fs.createReadStream(partPath)) digest.update(chunk);
          if (digest.digest('base64') !== sha512) {
            throw new FatalUpdateError('sha512 checksum mismatch');
          }
          fs.rmSync(this.directory, { recursive: true, force: true });
          fs.renameSync(staging, this.directory);
          promoted = true;
          this.ready = { version, file };
          this.emit('update-downloaded', { version });
          return;
        } catch (error) {
          await response?.body?.cancel().catch(() => {});
          if (writer && !writer.closed) {
            await new Promise((resolve) => {
              writer.once('close', resolve);
              writer.destroy();
            });
          }
          if (token.cancelled || token.signal.aborted) {
            token.signal.throwIfAborted();
          }
          const finalError = stalled ? Error('HTTP request timed out') : error;
          if (isFatalError(finalError) || attempt >= this.maxRetries) {
            throw finalError;
          }
          await waitAbortable(this.retryBaseDelayMs * (attempt + 1), token.signal);
        } finally {
          clearTimeout(watchdog);
          token.signal.removeEventListener('abort', onCancel);
        }
      }
    } finally {
      if (!promoted && staging) fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /** The shell launches the installer named here; it only accepts a file inside this directory. */
  quitAndInstall() {
    if (!this.ready) throw Error('Обновление не скачано');
    fs.writeFileSync(path.join(this.directory, 'pending.json'), JSON.stringify(this.ready));
  }
}
