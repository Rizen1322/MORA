import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { FfmpegTools } from '../src/ffmpeg.ts';
import { YandexAudio, type YandexAudioSubstitutes } from '../src/providers/yandex-audio.ts';
import { configureRustNetwork } from '../src/rust-network.ts';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture did not bind');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server | undefined): Promise<void> {
  if (!server) return;
  const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  server.closeAllConnections();
  await closed;
}

describe('YandexAudio restored-recording fallback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automix-uncensored-audio-'));
  const config = loadConfig();
  const bundled = path.resolve('apps/desktop-tauri/build/ffmpeg');
  const ffmpeg = fs.existsSync(path.join(bundled, 'ffmpeg.exe')) ? path.join(bundled, 'ffmpeg.exe') : config.ffmpeg;
  const ffprobe = fs.existsSync(path.join(bundled, 'ffprobe.exe')) ? path.join(bundled, 'ffprobe.exe') : config.ffprobe;
  const ff = new FfmpegTools(ffmpeg, ffprobe, config.decoderRust);
  let server: Server, base: string;
  let good: Buffer, long: Buffer;
  const requests: string[] = [];
  const makeMp3 = (frequency: number, seconds: number) => execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=44100:duration=${seconds}`,
    '-ac', '2', '-codec:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1',
  ], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });

  beforeAll(async () => {
    good = makeMp3(440, 3);
    long = makeMp3(880, 5);
    server = createServer((req, res) => {
      requests.push(req.url ?? '/');
      if (req.url === '/tracks/good') { res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end(good); return; }
      if (req.url === '/tracks/long') { res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end(long); return; }
      if (req.url === '/tracks/missing') { res.writeHead(404); res.end(); return; }
      if (req.url?.startsWith('/normal/')) { res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end(good); return; }
      res.writeHead(404); res.end();
    });
    base = await listen(server);
  });
  afterAll(async () => {
    await close(server);
    fs.rmSync(path.resolve(dir), { recursive: true, force: true });
  });

  const audio = (id: string, candidates: string[] | null, failed: string[] = [], seen: string[] = []) => {
    const substitutes: YandexAudioSubstitutes = {
      candidates: async (base) => { seen.push(base); return candidates ?? []; },
      failed: (url) => { failed.push(url); },
      succeeded: () => {},
    };
    return new YandexAudio(
      { ...config, dataDir: path.join(dir, id) },
      ff,
      base,
      async () => [{ codec: 'mp3', bitrateInKbps: 320, preview: false, direct: true, downloadInfoUrl: `${base}/normal/${id}.mp3` }],
      substitutes,
      (value) => new URL(value),
    );
  };

  it('uses a restored recording when it decodes and matches the catalog duration', async () => {
    const normalBefore = requests.filter((url) => url.startsWith('/normal/')).length;
    const seen: string[] = [];
    const media = await audio('good-id', [`${base}/tracks/good`], [], seen).prepare('100:10', 3);
    expect(seen).toEqual(['100']);
    expect(media.origin).toBe('uncensored');
    expect(media.probe.codec).toBe('mp3');
    expect(Math.abs(media.probe.duration - 3)).toBeLessThan(0.1);
    expect(requests.filter((url) => url.startsWith('/normal/')).length).toBe(normalBefore);
  });

  it('verifies a restored recording before exposing playable bytes on the progressive path', async () => {
    const normalBefore = requests.filter(url => url.startsWith('/normal/')).length;
    let origin: string | undefined;
    const input = await audio('progressive-restore', [`${base}/tracks/good`]).playbackInput(
      '105:10', 3, new AbortController().signal, 0, media => { origin = media.origin; },
    );
    expect(typeof input).toBe('string');
    expect(origin).toBe('uncensored');
    expect(requests.filter(url => url.startsWith('/normal/'))).toHaveLength(normalBefore);
  });

  it('rejects a restored recording with a different duration and falls back to the account stream', async () => {
    const failed: string[] = [];
    const media = await audio('long-id', [`${base}/tracks/long`], failed).prepare('101:10', 3);
    expect(media.origin).toBe('yandex');
    expect(failed).toEqual([`${base}/tracks/long`]);
    expect(requests).toContain('/normal/long-id.mp3');
  });

  it('keeps the restored recording if the native helper cannot write its temporary file', async () => {
    configureRustNetwork({
      fetch: (url, init) => fetch(url, init),
      download: async () => { throw new Error('cannot create download file'); },
      close: async () => {},
    });
    try {
      const media = await audio('disk-fallback', [`${base}/tracks/good`]).prepare('107:10', 3);
      expect(media.origin).toBe('uncensored');
      expect(requests).not.toContain('/normal/disk-fallback.mp3');
    } finally { configureRustNetwork(null); }
  });

  it('falls back when the restored file is missing', async () => {
    const failed: string[] = [];
    const media = await audio('missing-id', [`${base}/tracks/missing`], failed).prepare('102:10', 3);
    expect(media.origin).toBe('yandex');
    expect(failed).toEqual([`${base}/tracks/missing`]);
  });

  it('never swaps a recording that already has a verified content hash', async () => {
    const seen: string[] = [];
    const media = await audio('known-id', [`${base}/tracks/good`], [], seen).prepare('104:10', 3, 'a'.repeat(64));
    expect(media.origin).toBe('yandex');
    expect(seen).toEqual([]);
  });

  it('never adds a request when the catalog has no candidate', async () => {
    const before = requests.filter((url) => url.includes('/tracks/')).length;
    const media = await audio('plain-id', null).prepare('103:10', 3);
    expect(media.origin).toBe('yandex');
    expect(requests.filter((url) => url.includes('/tracks/')).length).toBe(before);
  });
});
