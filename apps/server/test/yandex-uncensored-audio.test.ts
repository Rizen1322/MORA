import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { FfmpegTools } from '../src/ffmpeg.ts';
import { YandexAudio, type YandexAudioSubstitutes } from '../src/providers/yandex-audio.ts';
import { configureRustNetwork } from '../src/rust-network.ts';
import { createApp } from '../src/app.ts';
import { nativeSources } from '../src/native-sources.ts';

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
      if (req.url === '/tracks/busy') { res.writeHead(503); res.end(); return; }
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

  it('falls back without banning a temporarily unavailable recording', async () => {
    const failed: string[] = [];
    const media = await audio('busy', [`${base}/tracks/busy`], failed).prepare('104:10', 3);
    expect(media.origin).toBe('yandex');
    expect(failed).toEqual([]);
  });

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

  it('updates saved audio before opening PCM and keeps the original track ID', async () => {
    const dataDir = path.join(dir, 'saved-upgrade');
    const secret = 'fixture-desktop-pcm-token';
    const app = await createApp({ dataDir, accessToken: null, stemsPython: null, ffmpeg, ffprobe,
      desktopPlaybackToken: secret }, { startWorkers: false });
    const { lib } = app.services;
    const mediaDir = path.join(dataDir, 'remote', 'yandex');
    fs.mkdirSync(mediaDir, { recursive: true });
    const original = makeMp3(220, 3);
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const originalFile = path.join(mediaDir, `${hash(original)}.mp3`);
    fs.writeFileSync(originalFile, original);
    const probe = await ff.probe(originalFile);
    const save = (id: string) => lib.addRemote({ provider: 'yandex', externalId: `${id}:10`, title: 'Saved song', artist: 'Artist',
      duration: probe.duration, meta: { audioHash: hash(original), audioOrigin: 'yandex' },
      content: { hash: hash(original), size: original.length, probe } });
    const saved = save('110'), rejected = save('111'), mobile = save('112');
    lib.setPinned(saved.id, true);
    const urlTemplate = 'raw.githubusercontent.com/fcensor-data/FkCensorData_23/refs/heads/main/tracks/%%';
    const restoredUrl = `https://${urlTemplate.replace('%%', '110')}`;
    const rejectedUrl = `https://${urlTemplate.replace('%%', '111')}`;
    const mobileUrl = `https://${urlTemplate.replace('%%', '112')}`;
    const downloads: string[] = [];
    configureRustNetwork({
      nativeDownloads: false,
      fetch: async input => {
        const url = String(input);
        if (url.includes('/fcensor-data/FkCensorData/') && url.endsWith('/list_v2.json')) {
          return Response.json({ sources: [{ tracksStorages: [{ urlTemplate, trackIds: [110, 111, 112] }] }] });
        }
        if (url === restoredUrl || url === rejectedUrl || url === mobileUrl) {
          downloads.push(url);
          return new Response(new Uint8Array(url === rejectedUrl ? long : good));
        }
        return new Response(null, { status: 404 });
      },
      download: async () => { throw Error('unused'); },
      close: async () => {},
    });
    const desktop = (trackId: string, sourceId?: string) => app.app.inject({
      method: 'POST', url: '/internal/desktop/pcm-source', headers: { 'x-mora-desktop-token': secret },
      payload: { trackId, sampleRate: 44100, frames: 1, sourceId },
    });
    try {
      const before = await desktop(saved.id);
      expect(before.statusCode, before.body).toBe(200);
      expect(downloads).toEqual([]);
      const originalSource = before.json().sourceId;
      const toggled = await app.app.inject({ method: 'PUT', url: '/api/settings', payload: { yandex: { uncensored: true } } });
      expect(toggled.statusCode, toggled.body).toBe(200);

      const [after, concurrent] = await Promise.all([desktop(saved.id), desktop(saved.id)]);
      expect(after.statusCode, after.body).toBe(200);
      expect(after.json().sourceId).toBe(`${hash(good)}_44100`);
      expect(concurrent.json().sourceId).toBe(after.json().sourceId);
      expect((await desktop(saved.id, originalSource)).json().sourceId).toBe(originalSource);
      expect(lib.get(saved.id)).toMatchObject({ title: saved.title, added_at: saved.added_at, saved: 1, pinned: 1, content_hash: hash(good) });
      expect(JSON.parse(lib.sources(saved.id)[0].meta)).toMatchObject({ audioHash: hash(good), audioOrigin: 'uncensored', restoredUrl });
      expect(downloads).toEqual([restoredUrl]);

      const fallback = await desktop(rejected.id);
      expect(fallback.statusCode, fallback.body).toBe(200);
      expect(fallback.json().sourceId).toBe(originalSource);
      expect(lib.get(rejected.id)?.content_hash).toBe(hash(original));

      const entries = [{ trackId: mobile.id, entryId: 'native-entry', file: 0 }];
      const offline = await nativeSources(app.services, entries, saved.id, [mobile.id], true);
      expect(offline.items[0].source.kind).toBe('upload');
      expect(lib.get(mobile.id)?.content_hash).toBe(hash(original));
      const online = await nativeSources(app.services, entries, saved.id);
      expect(online.items[0]).toMatchObject({ trackId: mobile.id, source: { kind: 'upload' } });
      expect(lib.get(mobile.id)?.content_hash).toBe(hash(good));

      const replacementFile = path.join(mediaDir, `${hash(good)}.mp3`);
      fs.unlinkSync(replacementFile);
      const repaired = await nativeSources(app.services, entries, saved.id);
      expect(repaired.items[0].source.kind).toBe('upload');
      expect(fs.readFileSync(replacementFile)).toEqual(good);
      fs.unlinkSync(replacementFile);
      expect(await lib.resolveMediaPath(saved.id)).toBe(replacementFile);
      expect(fs.readFileSync(replacementFile)).toEqual(good);
      expect(downloads).toEqual([restoredUrl, rejectedUrl, mobileUrl, mobileUrl, restoredUrl]);
    } finally {
      await app.close();
      configureRustNetwork(null);
    }
  });
});
