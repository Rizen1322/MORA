import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { EventHub } from '../src/events.ts';
import type { FfmpegTools } from '../src/ffmpeg.ts';
import { ImportError, Library } from '../src/library.ts';

/**
 * Broken-file matrix: empty files, unsupported extensions, undecodable bytes and
 * files with no audio track must be rejected with a typed error and must never
 * leave a half-imported row in the library.
 */
describe('broken files are rejected before they reach the library', () => {
  const dir = path.join(os.tmpdir(), `mora-corrupt-${process.pid}`);

  async function withLibrary(run: (lib: Library, db: ReturnType<typeof openDb>) => Promise<void>) {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    const db = openDb(dir);
    const ff = {
      probe: vi.fn(async () => { throw new Error('probe failed'); }),
    } as unknown as FfmpegTools;
    const lib = new Library(db, { dataDir: dir } as AppConfig, ff, new EventHub());
    try {
      await run(lib, db);
    } finally {
      db.close();
    }
  }

  const count = (db: ReturnType<typeof openDb>) => (db.prepare('SELECT COUNT(*) AS n FROM tracks').get() as { n: number }).n;

  it('rejects an empty file as "empty"', async () => {
    await withLibrary(async (lib, db) => {
      const file = path.join(dir, 'empty.mp3');
      await fs.writeFile(file, Buffer.alloc(0));
      await expect(lib.importFile(file, 'empty.mp3', 'managed')).rejects.toMatchObject({ code: 'empty' });
      expect(count(db)).toBe(0);
    });
  });

  it('rejects an unsupported extension as "format"', async () => {
    await withLibrary(async (lib, db) => {
      const file = path.join(dir, 'notes.txt');
      await fs.writeFile(file, 'not audio');
      await expect(lib.importFile(file, 'notes.txt', 'managed')).rejects.toMatchObject({ code: 'format' });
      expect(count(db)).toBe(0);
    });
  });

  it('rejects bytes the decoder cannot probe as "corrupt"', async () => {
    await withLibrary(async (lib, db) => {
      const file = path.join(dir, 'broken.mp3');
      await fs.writeFile(file, 'ID3 definitely not an mp3 frame');
      await expect(lib.importFile(file, 'broken.mp3', 'managed')).rejects.toMatchObject({ code: 'corrupt' });
      expect(count(db)).toBe(0);
    });
  });

  it('rejects a valid container without an audio track as "no-audio"', async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    const db = openDb(dir);
    const ff = {
      probe: vi.fn(async () => ({ hasAudio: false, duration: 0 })),
    } as unknown as FfmpegTools;
    const lib = new Library(db, { dataDir: dir } as AppConfig, ff, new EventHub());
    try {
      const file = path.join(dir, 'silent.m4a');
      await fs.writeFile(file, 'not really a container');
      const error = await lib.importFile(file, 'silent.m4a', 'managed').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ImportError);
      expect((error as ImportError).code).toBe('no-audio');
      expect(count(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
});
