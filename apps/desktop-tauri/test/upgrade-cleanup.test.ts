import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { backupBeforeUpgrade, pruneUpgradeBackups } from '../profile-backup.mjs';
import { pruneInstallers } from '../app-updater.mjs';

let profile: string;
beforeEach(() => { profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-clean-')); });
afterEach(() => fs.rmSync(profile, { recursive: true, force: true }));

it('rotates legacy snapshots only after a successful backup and preserves other libraries and settings', async () => {
  const root = path.join(profile, 'upgrade-backups');
  const data = path.join(profile, 'data');
  fs.mkdirSync(data);
  const db = new DatabaseSync(path.join(data, 'automix.sqlite'));
  db.exec('CREATE TABLE playlists(id TEXT)');
  db.close();
  fs.writeFileSync(path.join(profile, 'desktop.json'), '{"volume":0.5}');
  for (let i = 1; i <= 9; i++) {
    const version = '0.5.' + i;
    await backupBeforeUpgrade(profile, data, version);
    fs.writeFileSync(path.join(root, version, 'complete.json'), JSON.stringify({
      version, dataDir: i === 3 ? profile : data, createdAt: new Date(i * 1000).toISOString(),
    }));
  }
  fs.writeFileSync(path.join(root, '0.5.4', 'music.mp3'), 'mine');
  fs.writeFileSync(path.join(root, '0.5.5', 'complete.json'), '{');
  fs.truncateSync(path.join(root, '0.5.9', 'automix.sqlite'));
  const current = await backupBeforeUpgrade(profile, data, '0.5.10');
  await pruneUpgradeBackups(profile, data, '0.5.10', undefined);
  expect(fs.readdirSync(root)).toHaveLength(10);
  for (let i = 0; i < 2; i++) {
    await pruneUpgradeBackups(profile, data, '0.5.10', current);
    expect(fs.readdirSync(root).sort()).toEqual(['0.5.10','0.5.3','0.5.4','0.5.5','0.5.8','0.5.9']);
  }
  expect(fs.readFileSync(path.join(profile, 'desktop.json'), 'utf8')).toBe('{"volume":0.5}');
  expect(fs.statSync(path.join(data, 'automix.sqlite')).size).toBeGreaterThan(0);
});

it('removes installed releases and stale partial downloads but preserves pending newer versions', async () => {
  const put = (folder: string, name: string) => {
    const file = path.join(profile, folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'data');
    return file;
  };
  const old = put('app-updates.download-3brNqa', 'MORA-Setup-0.5.7.exe');
  fs.utimesSync(old, 1, 1);
  const fresh = put('app-updates.download-5s77lu', 'MORA-Setup-0.5.8.exe');
  const installed = put('app-updates', 'MORA-Setup-0.5.9.exe');
  const next = put('app-updates', 'MORA-Setup-0.5.10.exe');
  const other = put('app-updates', 'custom.exe');
  await pruneInstallers(profile, '0.5.9');
  expect([old, installed, fresh, next, other].map(f => fs.existsSync(f))).toEqual([false,false,true,true,true]);
});
