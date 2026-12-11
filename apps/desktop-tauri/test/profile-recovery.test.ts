import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDesktopSettings } from '../lib/desktop-settings.ts';
import { backupBeforeUpgrade } from '../profile-backup.mjs';

let profile: string;
let file: string;
beforeEach(() => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-profile-'));
  file = path.join(profile, 'desktop.json');
});
afterEach(() => fs.rmSync(profile, { recursive: true, force: true }));

it('preserves invalid settings and refuses to replace unreadable files', async () => {
  for (const invalid of ['{', '[]', '{"dataDir":42}']) {
    fs.writeFileSync(file, invalid);
    await expect(openDesktopSettings(profile)).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(invalid);
  }
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  fs.writeFileSync(file + '.bak', '{}');
  await expect(openDesktopSettings(profile)).rejects.toThrow();
});

it('recovers the library path and serializes concurrent settings changes', async () => {
  fs.writeFileSync(file, 'broken');
  fs.writeFileSync(file + '.bak', JSON.stringify({ dataDir: 'Music', audio: { volume: 0.4 } }));
  const store = await openDesktopSettings(profile);
  expect(store.current.dataDir).toBe('Music');
  await Promise.all([store.saveQuality('lossless'), store.saveDiscordRpc(true), store.saveAudio({}, 'DAC')]);
  const recovered = await openDesktopSettings(profile);
  expect(recovered.current).toMatchObject({
    dataDir: 'Music', discordRpc: true, audio: { quality: 'lossless', volume: 0.4, outputDevice: 'DAC' },
  });
  const copy = fs.readdirSync(profile).find(name => name.startsWith('desktop.json.corrupt-'));
  expect(fs.readFileSync(path.join(profile, copy!), 'utf8')).toBe('broken');
});

it('keeps independent snapshots for two libraries and replaces a truncated snapshot safely', async () => {
  const start = vi.fn();
  const root = path.join(profile, 'upgrade-backups');
  const save = (id: string) => backupBeforeUpgrade(profile, path.join(profile, id), '1.0', start);
  for (const id of ['A', 'B']) {
    const dir = path.join(profile, id);
    fs.mkdirSync(dir);
    const db = new DatabaseSync(path.join(dir, 'automix.sqlite'));
    try {
      db.exec('CREATE TABLE library(id TEXT)');
      db.prepare('INSERT INTO library VALUES (?)').run(id);
    } finally { db.close(); }
    await save(id);
    await save(id);
  }
  expect(start).toHaveBeenCalledTimes(2);
  const ids = fs.readdirSync(root).map(name => {
    const db = new DatabaseSync(path.join(root, name, 'automix.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT id FROM library').get()?.id; } finally { db.close(); }
  });
  expect(ids.sort()).toEqual(['A', 'B']);
  fs.truncateSync(path.join(root, '1.0', 'automix.sqlite'));
  await save('A');
  await save('A');
  expect(start).toHaveBeenCalledTimes(3);
  expect(fs.readdirSync(root)).toHaveLength(3);
});
