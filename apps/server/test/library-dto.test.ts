import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { parseFile } from 'music-metadata';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automix-library-dto-'));
let a: Awaited<ReturnType<typeof createApp>>;

beforeAll(async () => {
  a = await createApp({ dataDir: dir, stemsPython: null, accessToken: null, port: 0, analysisWorkers: 1 }, { startWorkers: false });
  const db = a.services.db;
  const track = db.prepare('INSERT INTO tracks(id, content_hash, title, provider, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  const source = db.prepare('INSERT INTO track_sources(track_id, provider, kind, external_id, meta) VALUES (?, ?, ?, ?, ?)');
  track.run('y1', 'a'.repeat(64), 'Yandex song', 'yandex', 1, 1);
  source.run('y1', 'yandex', 'remote', '12345:678', '{"pageUrl":"https://music.yandex.ru/track/12345"}');
  // A sync row for the same track under another album id must still be found.
  db.prepare("INSERT INTO yandex_reaction_sync(track_id, external_id, value, status, updated_at) VALUES (NULL, '12345:999', 1, 'synced', 5)").run();
  db.prepare("INSERT INTO yandex_reaction_sync(track_id, external_id, value, status, updated_at) VALUES (NULL, '123456', -1, 'synced', 9)").run();
  track.run('w1', 'w'.repeat(64), 'Wrapper', 'youtube', 2, 2);
  source.run('w1', 'youtube', 'remote', 'aaaaaaaaaaa', '{"pageUrl":"x","metadataSource":"ytmusic","uploader":"U"}');
  track.run('r1', 'r'.repeat(64), 'Recording', 'soundcloud', 3, 3);
  source.run('r1', 'soundcloud', 'remote', '42', '{"metadataSource":"soundcloud","uploader":"S"}');
  db.prepare('INSERT INTO track_bindings(track_id, asset_id, chosen_at) VALUES (?, ?, 1)').run('w1', 'r1');
  db.prepare('INSERT INTO reactions(track_id, value, updated_at) VALUES (?, 1, 7)').run('w1');
});
afterAll(async () => { await a?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

it('builds one track exactly as the full list does, without reading the whole list', () => {
  const list = a.services.lib.listDTO();
  for (const id of ['y1', 'w1', 'r1']) expect(a.services.lib.trackDTO(id)).toEqual(list.find((t) => t.id === id));
  expect(a.services.lib.trackDTO('y1')!.reaction).toBe(1);
  expect(a.services.lib.trackDTO('w1')).toMatchObject({ likedAt: 7, binding: { assetId: 'r1', origin: { uploader: 'S' } } });
});

it('returns a batch of changed tracks, their binding dependents and deleted IDs', async () => {
  const expected = a.services.lib.listDTO().filter(track => track.id === 'r1' || track.id === 'w1');
  const changed = await a.app.inject({ method: 'POST', url: '/api/library/changes', payload: { ids: ['r1', 'deleted', 'r1'] } });
  expect(changed.statusCode).toBe(200);
  expect(changed.json()).toEqual({ tracks: expect.arrayContaining(expected), removed: ['deleted'] });
  expect(changed.json().tracks).toHaveLength(2);
  const tooLarge = await a.app.inject({ method: 'POST', url: '/api/library/changes', payload: { ids: Array(129).fill('r1') } });
  expect(tooLarge.statusCode).toBe(400);
});

it('keeps ordered subsets, reactions and bindings beyond the SQLite variable limit', () => {
  const { lib } = a.services;
  const row = lib.get('r1')!;
  const rows = Array.from({ length: 32767 }, (_, i) => ({ ...row, id: 'item-' + i }));
  rows.push(lib.get('w1')!);
  const result = lib.listDTO(rows);
  expect(result).toHaveLength(rows.length);
  expect(result[0].id).toBe('item-0');
  expect(result.at(-1)).toMatchObject({ id: 'w1', reaction: 1, binding: { assetId: 'r1' } });
});

it('keeps an edited managed file when the original audio bytes are imported again', async () => {
  const { lib, ff } = a.services;
  const rate = 8000, length = rate * 2;
  const wav = Buffer.alloc(44 + length);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + length, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(length, 40);
  const probe = vi.spyOn(ff, 'probe').mockResolvedValue({ hasAudio: true, duration: 1, codec: 'pcm_s16le',
    channels: 1, bitrate: 128, sampleRate: rate });
  try {
    const first = path.join(dir, 'first.wav');
    fs.writeFileSync(first, wav);
    const { track } = await lib.importFile(first, 'first.wav', 'managed');
    const original = lib.sources(track.id)[0].path;
    await lib.writeTags(track.id, { title: 'Edited title' });
    const edited = lib.sources(track.id)[0].path!;
    expect(edited).not.toBe(original);
    const second = path.join(dir, 'second.wav');
    fs.writeFileSync(second, wav);
    const reimport = await lib.importFile(second, 'second.wav', 'managed');
    expect(reimport.track.id).not.toBe(track.id);
    expect(lib.sources(reimport.track.id)[0].path).toBe(original);
    expect((await parseFile(edited)).common.title).toBe('Edited title');
  } finally { probe.mockRestore(); }
});
