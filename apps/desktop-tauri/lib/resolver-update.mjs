import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const versionPattern = /^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/;
const releaseRoot = 'https://github.com/yt-dlp/yt-dlp/releases/download/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Only official stable Windows executables; updates never overwrite bundled files. */
export class ResolverUpdater {
  /**
   * @param {{
   *   directory: string;
   *   bundled: string;
   *   fetcher?: any;
   *   fallbackFetcher?: any;
   *   probe?: (file: string) => Promise<string>;
   *   stallTimeoutMs?: number;
   *   maxRetries?: number;
   *   retryDelayMs?: number;
   * }} options
   */
  constructor({ directory, bundled, fetcher = fetch, fallbackFetcher = null, probe = async (file) => {
    const { stdout } = await exec(file, ['--version'], { timeout: 15000, windowsHide: true, maxBuffer: 4096 });
    return stdout.trim();
  }, stallTimeoutMs = 45_000, maxRetries = 4, retryDelayMs = 1000 }) {
    this.directory = directory;
    this.bundled = bundled;
    this.fetcher = fetcher;
    this.fallbackFetcher = fallbackFetcher;
    this.probe = probe;
    this.stallTimeoutMs = stallTimeoutMs;
    this.maxRetries = maxRetries;
    this.retryDelayMs = retryDelayMs;
    this.busy = false;
    this.latest = null;
    try { const v = fs.readFileSync(path.join(path.dirname(bundled), 'VERSION.txt'), 'utf8').trim(); this.bundledVersion = versionPattern.test(v) ? v : 'bundled'; }
    catch { this.bundledVersion = 'bundled'; }
  }

  readState() {
    try { return JSON.parse(fs.readFileSync(path.join(this.directory, 'active.json'), 'utf8')); } catch { return {}; }
  }

  verified(record) {
    if (!record || !versionPattern.test(record.version) || !/^[a-f0-9]{64}$/.test(record.sha256)) return null;
    const file = path.join(this.directory, record.version, 'yt-dlp.exe');
    try {
      const bytes = fs.readFileSync(file);
      return crypto.createHash('sha256').update(bytes).digest('hex') === record.sha256 ? file : null;
    } catch { return null; }
  }

  executable() { return this.verified(this.readState().active) || this.bundled; }

  status() {
    const state = this.readState();
    return { selected: this.verified(state.active) ? state.active.version : this.bundledVersion, latest: this.latest?.version ?? null,
      canRollback: !!state.active, busy: this.busy };
  }

  async bytes(url, limit, signal) {
    const init = {
      signal,
      headers: {
        'User-Agent': 'MORA-resolver-updater',
        Accept: url.startsWith('https://api.github.com/') ? 'application/vnd.github+json' : 'application/octet-stream',
      },
    };
    const readWith = async (fn) => {
      const response = await fn(url, init, limit);
      if (!response.ok || !response.body) {
        const err = new Error(`Сервер обновлений ответил ${response.status}`);
        /** @type {any} */ (err).httpStatus = response.status;
        throw err;
      }
      if (Number(response.headers.get('content-length')) > limit) throw new Error('Обновление слишком большое');
      const reader = response.body.getReader(); const chunks = []; let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.byteLength;
          if (size > limit) throw new Error('Обновление слишком большое');
          chunks.push(Buffer.from(value));
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      return Buffer.concat(chunks);
    };
    try {
      return await readWith(this.fetcher);
    } catch (err) {
      const status = /** @type {any} */ (err)?.httpStatus;
      const nonRetriable = err?.message === 'Обновление слишком большое' || (status >= 400 && status < 500 && status !== 429);
      if (!nonRetriable && !signal?.aborted && this.fallbackFetcher) {
        return await readWith(this.fallbackFetcher);
      }
      throw err;
    }
  }

  /**
   * Streams the resolver executable directly to disk with Range (206) resume,
   * per-chunk stall watchdog, and optional fallbackFetcher on the final attempt.
   */
  async downloadFile(url, destPath, limit) {
    let lastError;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      let offset = 0;
      try { offset = fs.statSync(destPath).size; } catch { offset = 0; }
      const useFallback = attempt === this.maxRetries && !!this.fallbackFetcher;
      const fn = useFallback ? this.fallbackFetcher : this.fetcher;
      const headers = { 'User-Agent': 'MORA-resolver-updater', Accept: 'application/octet-stream' };
      if (offset > 0) headers.Range = `bytes=${offset}-`;

      const ctl = new AbortController();
      let stallTimer = setTimeout(() => ctl.abort(new Error('Таймаут ожидания данных')), this.stallTimeoutMs);
      const resetStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => ctl.abort(new Error('Таймаут ожидания данных')), this.stallTimeoutMs);
      };

      let reader = null;
      let writer = null;
      try {
        const response = await fn(url, { headers, signal: ctl.signal }, limit);
        if (response.status === 416) {
          try { fs.rmSync(destPath, { force: true }); } catch { /* ignore */ }
          throw new Error('Range mismatch');
        }
        if (!response.ok || !response.body) {
          throw new Error(`Сервер обновлений ответил ${response.status}`);
        }
        const resuming = offset > 0 && response.status === 206;
        if (!resuming) offset = 0;
        const cl = Number(response.headers.get('content-length'));
        if (Number.isFinite(cl) && cl > 0 && offset + cl > limit) {
          throw new Error('Обновление слишком большое');
        }

        writer = fs.createWriteStream(destPath, { flags: resuming ? 'a' : 'w' });
        reader = response.body.getReader();
        let written = offset;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetStall();
          if (value?.byteLength) {
            written += value.byteLength;
            if (written > limit) throw new Error('Обновление слишком большое');
            if (!writer.write(Buffer.from(value))) {
              await new Promise((resolve, reject) => {
                writer.once('drain', resolve);
                writer.once('error', reject);
              });
            }
          }
        }
        return;
      } catch (err) {
        lastError = err;
        if (err?.message === 'Обновление слишком большое') throw err;
        if (attempt < this.maxRetries) {
          await sleep(this.retryDelayMs * 2 ** (attempt - 1));
        }
      } finally {
        clearTimeout(stallTimer);
        await reader?.cancel().catch(() => {});
        try { reader?.releaseLock(); } catch { /* ignore */ }
        if (writer) {
          await new Promise((resolve) => {
            writer.once('close', resolve);
            writer.once('error', resolve);
            writer.end();
          });
        }
      }
    }
    throw lastError ?? new Error('Не удалось скачать обновление');
  }

  async checkRelease() {
    this.latest = null;
    const signal = AbortSignal.timeout(20000);
    const release = JSON.parse((await this.bytes('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', 2 << 20, signal)).toString('utf8'));
    if (release.draft || release.prerelease || !versionPattern.test(release.tag_name)) throw new Error('Не удалось проверить стабильную версию');
    const version = release.tag_name;
    const asset = release.assets?.find((a) => a.name === 'yt-dlp.exe');
    const sums = release.assets?.find((a) => a.name === 'SHA2-256SUMS');
    const base = `${releaseRoot}${version}/`;
    if (asset?.browser_download_url !== `${base}yt-dlp.exe` || sums?.browser_download_url !== `${base}SHA2-256SUMS`) throw new Error('Неизвестный адрес обновления');
    const text = (await this.bytes(sums.browser_download_url, 1 << 20, signal)).toString('utf8');
    const sha256 = text.split(/\r?\n/).map((s) => /^([a-f0-9]{64})\s+\*?yt-dlp\.exe$/.exec(s.trim())).find(Boolean)?.[1];
    if (!sha256) throw new Error('Нет контрольной суммы обновления');
    this.latest = { version, sha256, url: asset.browser_download_url };
    return this.status();
  }

  async check() {
    if (this.busy) throw new Error('Обновление уже выполняется');
    this.busy = true;
    try { await this.checkRelease(); return { ...this.status(), busy: false }; } finally { this.busy = false; }
  }

  writeState(state) {
    fs.mkdirSync(this.directory, { recursive: true });
    const tmp = path.join(this.directory, 'active.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, path.join(this.directory, 'active.json'));
  }

  async install() {
    if (this.busy) throw new Error('Обновление уже выполняется');
    this.busy = true; let staging;
    try {
      // Re-read metadata on installation instead of trusting stale renderer data.
      await this.checkRelease(); const release = this.latest;
      const old = this.readState();
      if (old.active?.version === release.version && this.verified(old.active)) return { ...this.status(), busy: false };
      fs.mkdirSync(this.directory, { recursive: true });
      staging = fs.mkdtempSync(path.join(this.directory, '.staging-'));
      const file = path.join(staging, 'yt-dlp.exe');
      await this.downloadFile(release.url, file, 100 << 20);
      const head = Buffer.alloc(2);
      const fd = fs.openSync(file, 'r');
      let readLen = 0;
      try { readLen = fs.readSync(fd, head, 0, 2, 0); } finally { fs.closeSync(fd); }
      const hash = crypto.createHash('sha256');
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(file);
        rs.on('data', (chunk) => hash.update(chunk));
        rs.on('end', resolve);
        rs.on('error', reject);
      });
      if (readLen < 2 || head[0] !== 0x4d || head[1] !== 0x5a || hash.digest('hex') !== release.sha256) {
        throw new Error('Проверка файла обновления не пройдена');
      }
      if (await this.probe(file) !== release.version) throw new Error('Новая версия не запускается; сохранена прежняя');
      const target = path.join(this.directory, release.version);
      // Version directories are immutable; a conflicting folder is not replaced.
      if (fs.existsSync(target)) {
        if (!this.verified(release)) throw new Error('Папка этой версии повреждена; сохранена прежняя');
      } else { fs.renameSync(staging, target); staging = null; }
      this.writeState({ active: { version: release.version, sha256: release.sha256 }, previous: this.verified(old.active) ? old.active : null });
      return { ...this.status(), busy: false };
    } finally {
      if (staging) fs.rmSync(staging, { recursive: true, force: true });
      this.busy = false;
    }
  }

  rollback() {
    if (this.busy) throw new Error('Дождитесь окончания обновления');
    const previous = this.readState().previous;
    this.writeState({ active: this.verified(previous) ? previous : null, previous: null });
    return this.status();
  }
}
