import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import taglib from 'node-taglib-sharp';
import { afterAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.ts';
import { openDb, q } from '../src/db.ts';
import { EventHub } from '../src/events.ts';
import { FfmpegTools } from '../src/ffmpeg.ts';
import { Library } from '../src/library.ts';

/** Minimal valid PCM WAV: 0.1 s of silence, mono 16-bit 44.1 kHz. */
function wav(): Buffer {
  const sampleRate = 44100, channels = 1, bits = 16;
  const data = Buffer.alloc(Math.floor(sampleRate * 0.1) * channels * (bits / 8));
  const file = Buffer.alloc(44 + data.length);
  file.write('RIFF', 0);
  file.writeUInt32LE(36 + data.length, 4);
  file.write('WAVE', 8);
  file.write('fmt ', 12);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(channels, 22);
  file.writeUInt32LE(sampleRate, 24);
  file.writeUInt32LE(sampleRate * channels * (bits / 8), 28);
  file.writeUInt16LE(channels * (bits / 8), 32);
  file.writeUInt16LE(bits, 34);
  file.write('data', 36);
  file.writeUInt32LE(data.length, 40);
  data.copy(file, 44);
  return file;
}

describe('Library.writeTags', () => {
  const dir = path.join(os.tmpdir(), `mora-tag-write-${process.pid}`);

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('writes tags into the file, migrates analysis to the new hash and keeps the row correct', async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'song.wav');
    await fs.writeFile(file, wav());
    const db = openDb(dir);
    const lib = new Library(db, { dataDir: dir } as AppConfig, new FfmpegTools('ffmpeg', 'ffprobe'), new EventHub());
    try {
      q(db, `INSERT INTO tracks(id, content_hash, title, artist, album, album_artist, genre, duration, provider, status, added_at, updated_at)
        VALUES ('t1', 'old-hash', 'Old title', 'Old artist', 'Old album', 'Old artist', 'old', 0.1, 'local', 'ok', 1, 1)`).run();
      const stat = await fs.stat(file);
      q(db, `INSERT INTO track_sources(track_id, provider, kind, path, size, mtime) VALUES ('t1', 'local', 'linked', ?, ?, ?)`)
        .run(file, stat.size, Math.round(stat.mtimeMs));
      q(db, `INSERT INTO analysis(content_hash, version, status, data, summary, updated_at) VALUES ('old-hash', 'v1', 'done', '{}', '{}', 1)`).run();

      await lib.writeTags('t1', {
        title: 'New title', artist: 'New artist', album: 'New album', albumArtist: 'New artist',
        year: 2024, trackNo: 2, discNo: 1, genre: 'house',
      });

      const track = lib.get('t1')!;
      expect(track.title).toBe('New title');
      expect(track.artist).toBe('New artist');
      expect(track.album).toBe('New album');
      expect(track.year).toBe(2024);
      expect(track.content_hash).not.toBe('old-hash');
      expect((db.prepare('SELECT COUNT(*) AS n FROM analysis WHERE content_hash = ?').get(track.content_hash) as { n: number }).n).toBe(1);

      const tag = taglib.File.createFromPath(file);
      try {
        expect(tag.tag.title).toBe('New title');
        expect(tag.tag.performers).toContain('New artist');
        expect(tag.tag.album).toBe('New album');
        expect(tag.tag.year).toBe(2024);
      } finally {
        tag.dispose();
      }
    } finally {
      db.close();
    }
  });
});
