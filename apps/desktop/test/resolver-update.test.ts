import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
// @ts-expect-error desktop shell modules are plain ESM JavaScript
import { ResolverUpdater } from '../../desktop-tauri/lib/resolver-update.mjs';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function fixture(executableBytes = Buffer.from('MZtest executable')) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-update-')); dirs.push(directory);
  let version = '2026.10.20'; let bytes = executableBytes; let corrupt = false; let foreign = false; let healthy = true;
  const calls: string[] = [];
  const updater = new ResolverUpdater({ directory, bundled: 'bundled.exe', probe: async () => healthy ? version : 'wrong', fetcher: async (url: string, options: RequestInit, limit = 16 << 20) => {
    calls.push(url);
    const root = `https://github.com/yt-dlp/yt-dlp/releases/download/${version}/`;
    if (url.endsWith('/latest')) {
      expect((options.headers as Record<string, string>).Accept).toBe('application/vnd.github+json');
      return new Response(JSON.stringify({ tag_name: version, assets: [
      { name: 'yt-dlp.exe', browser_download_url: foreign ? 'https://untrusted.test/a.exe' : root + 'yt-dlp.exe' },
      { name: 'SHA2-256SUMS', browser_download_url: root + 'SHA2-256SUMS' },
    ] })); }
    if (url.endsWith('SHA2-256SUMS')) return new Response(`${crypto.createHash('sha256').update(bytes).digest('hex')}  yt-dlp.exe\n`);
    if (bytes.length > limit) throw new Error('Transport response size limit');
    return new Response(corrupt ? Buffer.from('MZchanged') : bytes);
  } });
  return { updater, calls, directory, change: (v: string) => { version = v; bytes = Buffer.from(`MZ${v}`); }, corrupt: () => { corrupt = true; }, foreign: () => { foreign = true; }, unhealthy: () => { healthy = false; } };
}

describe('desktop resolver updates', () => {
  it('passes its executable limit to a transport capped at 16 MiB by default', async () => {
    const bytes = Buffer.alloc((16 << 20) + 1); bytes.write('MZ');
    const f = fixture(bytes);
    await f.updater.install();
    expect(fs.statSync(f.updater.executable()).size).toBe(bytes.length);
    expect(crypto.createHash('sha256').update(fs.readFileSync(f.updater.executable())).digest('hex'))
      .toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
    expect(f.updater.status().selected).toBe('2026.10.20');
  });
  it('checks without downloading an executable, installs verified versions and rolls back', async () => {
    const f = fixture();
    expect((await f.updater.check()).latest).toBe('2026.10.20');
    expect(f.calls.some((url) => url.endsWith('.exe'))).toBe(false);
    await f.updater.install();
    const first = f.updater.executable();
    expect(first).toContain('2026.10.20');
    f.change('2026.10.21'); await f.updater.install();
    expect(f.updater.executable()).toContain('2026.10.21');
    f.updater.rollback(); expect(f.updater.executable()).toBe(first);
    f.updater.rollback(); expect(f.updater.executable()).toBe('bundled.exe');
  });

  it('keeps the working version when checksum or startup checks fail', async () => {
    for (const mode of ['corrupt', 'unhealthy'] as const) {
      const f = fixture(); await f.updater.install(); const first = f.updater.executable();
      f.change('2026.10.21'); f[mode]();
      await expect(f.updater.install()).rejects.toThrow();
      expect(f.updater.executable()).toBe(first);
      expect(fs.readdirSync(f.directory).some((name) => name.startsWith('.staging-'))).toBe(false);
    }
  });

  it('rejects foreign asset URLs and falls back if the selected file is damaged', async () => {
    const f = fixture(); f.foreign();
    await expect(f.updater.install()).rejects.toThrow('адрес');
    expect(f.calls).toHaveLength(1);
    const g = fixture(); await g.updater.install();
    fs.writeFileSync(g.updater.executable(), 'broken');
    expect(g.updater.executable()).toBe('bundled.exe');
    expect(g.updater.status().selected).toBe('bundled');
  });

  it('rejects overlapping mutations', async () => {
    const f = fixture(); const pending = f.updater.install();
    await expect(f.updater.install()).rejects.toThrow('уже');
    expect(() => f.updater.rollback()).toThrow('Дождитесь');
    await pending;
  });

  it('resumes a mid-stream dropped executable download using Range (206 Partial Content)', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-update-range-')); dirs.push(directory);
    const payload = Buffer.alloc(64 * 1024, 0x41);
    payload[0] = 0x4d; payload[1] = 0x5a;
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    const rangeHeaders: (string | null)[] = [];
    let assetAttempt = 0;

    const updater = new ResolverUpdater({
      directory,
      bundled: 'bundled.exe',
      retryDelayMs: 5,
      maxRetries: 3,
      probe: async () => '2026.11.01',
      fetcher: async (url: string, options: RequestInit) => {
        const root = 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.01/';
        if (url.endsWith('/latest')) {
          return new Response(JSON.stringify({
            tag_name: '2026.11.01',
            assets: [
              { name: 'yt-dlp.exe', browser_download_url: `${root}yt-dlp.exe` },
              { name: 'SHA2-256SUMS', browser_download_url: `${root}SHA2-256SUMS` },
            ],
          }));
        }
        if (url.endsWith('SHA2-256SUMS')) return new Response(`${sha}  yt-dlp.exe\n`);
        assetAttempt++;
        const hdrs = (options.headers ?? {}) as Record<string, string>;
        rangeHeaders.push(hdrs.Range ?? null);
        if (assetAttempt === 1) {
          const split = 16384;
          const stream = new ReadableStream<Uint8Array>({
            async start(ctl) {
              ctl.enqueue(payload.subarray(0, split));
              await new Promise((r) => setTimeout(r, 15));
              ctl.error(new Error('network drop'));
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-length': String(payload.length) } });
        }
        const match = /^bytes=(\d+)-$/.exec(hdrs.Range ?? '');
        const start = match ? Number(match[1]) : 0;
        return new Response(payload.subarray(start), {
          status: 206,
          headers: { 'content-length': String(payload.length - start) },
        });
      },
    });

    await updater.install();
    expect(assetAttempt).toBe(2);
    expect(rangeHeaders).toEqual([null, 'bytes=16384-']);
    expect(fs.readFileSync(updater.executable())).toEqual(payload);
  });

  it('falls back to fallbackFetcher when primary fetcher fails', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-update-fb-')); dirs.push(directory);
    const payload = Buffer.from('MZfallback-exe');
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    const root = 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.02/';
    let fallbackUsed = 0;

    const updater = new ResolverUpdater({
      directory,
      bundled: 'bundled.exe',
      retryDelayMs: 5,
      maxRetries: 2,
      probe: async () => '2026.11.02',
      fetcher: async () => { throw new Error('primary proxy broken'); },
      fallbackFetcher: async (url: string) => {
        fallbackUsed++;
        if (url.endsWith('/latest')) {
          return new Response(JSON.stringify({
            tag_name: '2026.11.02',
            assets: [
              { name: 'yt-dlp.exe', browser_download_url: `${root}yt-dlp.exe` },
              { name: 'SHA2-256SUMS', browser_download_url: `${root}SHA2-256SUMS` },
            ],
          }));
        }
        if (url.endsWith('SHA2-256SUMS')) return new Response(`${sha}  yt-dlp.exe\n`);
        return new Response(payload);
      },
    });

    await updater.install();
    expect(fallbackUsed).toBeGreaterThanOrEqual(3);
    expect(fs.readFileSync(updater.executable())).toEqual(payload);
  });
});
