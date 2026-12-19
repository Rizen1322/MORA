import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { get } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ANALYZER_VERSION } from '@automix/core';
import { createApp } from '../../server/src/app.ts';
import { startLanListener } from '../lan.ts';
import { registerLanAudioRoutes } from '../lan-audio.ts';

it('refreshes LAN discovery after a temporary interface failure without losing pairing', async () => {
  const app = Fastify();
  await app.ready();
  const lan = await startLanListener(app, 'internal-desktop-token');
  const interfaces = vi.spyOn(os, 'networkInterfaces');
  try {
    interfaces.mockImplementationOnce(() => { throw new Error('interface enumeration unavailable'); });
    const paired = lan.info();
    expect(paired.hosts).toEqual([]);
    expect(JSON.parse(paired.qrPayload)).toMatchObject({ hosts: [], token: paired.token });
    const adapter: os.NetworkInterfaceInfoIPv4 = {
      address: '192.0.2.10', family: 'IPv4', internal: false,
      netmask: '255.255.255.0', cidr: '192.0.2.10/24', mac: '00:00:00:00:00:00',
    };
    interfaces.mockReturnValueOnce({
      ethernet: [adapter, { ...adapter, internal: true, address: '127.0.0.1' }],
      wifi: [adapter],
    });
    const response = await fetch(`http://127.0.0.1:${paired.port}/api/lan/info`, {
      headers: { 'x-access-token': paired.token },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ hosts: [adapter.address], token: paired.token, port: paired.port });
  } finally {
    interfaces.mockRestore();
    await lan.close();
    await app.close();
  }
});

it('serves paired phones while keeping Desktop endpoints and credentials private', async () => {
  const app = Fastify();
  const desktopToken = 'internal-desktop-token';
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers['x-access-token'] !== desktopToken) return reply.code(401).send();
  });
  app.get('/api/lan/info', async () => ({ token: desktopToken }));
  app.post('/api/handoff', async request => ({ snapshot: request.body }));
  app.get('/api/settings', async () => ({ ok: true }));
  await app.ready();
  let lan = await startLanListener(app, desktopToken);
  try {
    const { port, token } = lan.info();
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'x-access-token': token };
    expect(token).not.toBe(desktopToken);
    expect((await fetch(base + '/api/lan/info')).status).toBe(401);
    expect((await fetch(base + '/api/lan/info', { headers: { 'x-access-token': desktopToken } })).status).toBe(401);
    expect((await fetch(base + '/api/lan/info', { headers: { ...headers, origin: 'https://example.com' } })).status).toBe(401);
    expect(await (await fetch(base + '/api/lan/info', { headers })).json()).toMatchObject({ port, token });
    expect((await fetch(base + '/api/settings', { headers })).status).toBe(404);
    const snapshot = { trackId: 'track', positionSec: 32, queueTrackIds: ['track'] };
    const response = await fetch(base + '/api/handoff', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(snapshot),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ snapshot });
    await lan.close();
    lan = await startLanListener(app, desktopToken, { port, token });
    expect(lan.info()).toMatchObject({ port, token });
    const restartedStatus = await new Promise<number | undefined>((resolve, reject) => {
      get(base + '/api/lan/info', { headers, agent: false }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    expect(restartedStatus).toBe(200);
  } finally {
    await lan.close();
    await app.close();
  }
});

it('round-trips an original file larger than the JSON limit along with its ready beat grid', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mora-lan-audio-'));
  const desktopToken = 'internal-desktop-token';
  const instance = await createApp({ dataDir: directory, port: 0, accessToken: desktopToken }, { startWorkers: false });
  instance.services.ff.probe = async () => ({
    hasAudio: true, duration: 30, codec: 'pcm_s16le', sampleRate: 44100, channels: 2, bitrate: 1411200,
  });
  registerLanAudioRoutes(instance.app, instance.services);
  await instance.app.ready();
  const lan = await startLanListener(instance.app, desktopToken);
  try {
    const { port, token } = lan.info();
    const base = `http://127.0.0.1:${port}/api/lan/tracks`;
    const bytes = Buffer.alloc(5 * 1024 ** 2, 0x94);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const headers = { 'x-access-token': token };
    const analysis = { version: ANALYZER_VERSION, data: JSON.stringify({
      version: ANALYZER_VERSION, duration: 30, beat: { bpm: 120, beats: [0, 0.5, 1] }, phrases: [], loudness: {}, key: {},
    }), summary: JSON.stringify({ bpm: 120 }) };
    expect((await fetch(`${base}/${hash}/audio`)).status).toBe(401);
    expect((await fetch(`${base}/${hash}/analysis`, { method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ analysis }),
    })).status).toBe(200);
    const upload = (body: Buffer<ArrayBuffer>) => fetch(`${base}/${hash}/audio`, {
      method: 'PUT', body, headers: { ...headers, 'content-type': 'application/octet-stream',
        'x-mora-filename': encodeURIComponent('Артист - Трек.wav') },
    });
    expect((await upload(Buffer.from('different bytes'))).status).toBe(422);
    const transferred = await upload(bytes);
    expect(transferred.status, await transferred.clone().text()).toBe(200);
    const { trackId } = await transferred.json() as { trackId: string };
    expect(await (await upload(bytes)).json()).toEqual({ trackId });
    const manifest = await (await fetch(base, { headers })).json();
    expect(manifest).toEqual({ tracks: [{ id: trackId, hash, title: 'Трек', artist: 'Артист', name: 'Артист - Трек.wav', bytes: bytes.length }] });
    const download = await fetch(`${base}/${hash}/audio`, { headers });
    expect(createHash('sha256').update(Buffer.from(await download.arrayBuffer())).digest('hex')).toBe(hash);
    expect(await (await fetch(`${base}/${hash}/analysis`, { headers })).json()).toMatchObject({ analysis });
    expect(instance.services.analysis.get(hash)?.beat?.bpm).toBe(120);
  } finally {
    await lan.close();
    await instance.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
