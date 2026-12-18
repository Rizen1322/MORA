import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createLyricSearch } from '../src/lyrics-search.ts';
import { lyricsFromText } from '../src/lyrics.ts';

it('matches contiguous words across punctuation and limits repeats to one line per track', () => {
  const index = createLyricSearch([{
    trackId: 'track', recordingId: 'media', offsetMs: 2000,
    lyrics: lyricsFromText('[00:01.00]Там, где ёлки\n[00:20.00]Там, где ёлки', 'file'),
  }, {
    trackId: 'plain', recordingId: 'plain', offsetMs: 0,
    lyrics: lyricsFromText('You’re still here.\nOne more line', 'tag'),
  }]);

  const result = index.find('ГДЕ ЕЛКИ');
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ trackId: 'track', recordingId: 'media', position: 0 });
  expect(result[0].text.slice(result[0].start, result[0].end)).toBe('где ёлки');
  expect(index.find("you're still")[0]).toMatchObject({ trackId: 'plain', position: null });
  expect(index.find('где ел')).toEqual([]);
  expect(index.find('here one')).toEqual([]);
});

it('searches local sidecars, cached and edited lyrics with the chosen recording offset and no network traffic', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mora-lyrics-search-'));
  const app = await createApp({ dataDir: dir, stemsPython: null, accessToken: null, port: 0, analysisWorkers: 1 }, { startWorkers: false });
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
  try {
    const db = app.services.db;
    const track = db.prepare("INSERT INTO tracks(id, content_hash, title, provider, added_at, updated_at) VALUES (?, ?, ?, 'local', 1, 1)");
    track.run('track', 'original_hash', 'Track');
    track.run('media', 'chosen_hash', 'Chosen recording');
    track.run('cached', 'remote_hash', 'Cached recording');
    db.prepare("INSERT INTO track_bindings(track_id, asset_id, chosen_at) VALUES ('track','media',1)").run();
    db.prepare("INSERT INTO track_sources(track_id, provider, kind, path, meta) VALUES ('media','local','managed',?,'{}')").run(path.join(dir, 'chosen.wav'));
    await fs.writeFile(path.join(dir, 'chosen.lrc'), '[00:10.00]Над городом ночь');
    const cache = path.join(dir, 'cache', 'lyrics');
    await fs.mkdir(cache, { recursive: true });
    await fs.writeFile(path.join(cache, 'remote_hash.json'), JSON.stringify({ lyrics: lyricsFromText('Good evening', 'lrclib') }));

    const search = (query: string) => app.app.inject({ method: 'GET', url: `/api/lyrics/search?${new URLSearchParams({ q: query })}` });
    const sidecar = await search('городом ночь');
    expect(sidecar.statusCode).toBe(200);
    expect(sidecar.json().items).toContainEqual(expect.objectContaining({ trackId: 'track', recordingId: 'media', position: 10 }));
    expect((await search('good evening')).json().items).toContainEqual(expect.objectContaining({ trackId: 'cached', position: null }));

    const offset = await app.app.inject({ method: 'PUT', url: '/api/tracks/track/lyrics/offset', payload: { offsetMs: 1500 } });
    expect(offset.statusCode).toBe(200);
    expect((await search('городом ночь')).json().items).toContainEqual(expect.objectContaining({ trackId: 'track', position: 8.5 }));
    const edit = await app.app.inject({ method: 'PUT', url: '/api/tracks/track/lyrics/edit', payload: { text: 'Над городом свет', target: 'library' } });
    expect(edit.statusCode).toBe(200);
    expect((await search('городом ночь')).json().items).toEqual([]);
    expect((await search('городом свет')).json().items).toContainEqual(expect.objectContaining({ trackId: 'track', position: null }));
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    fetcher.mockRestore();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
