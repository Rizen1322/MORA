import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';

const profileFiles = [
  'desktop.json', 'desktop.json.bak', 'secret.bin', 'tauri-secret.bin', 'Local State',
  'playback-recovery.json', 'playback-recovery-position.json',
];

function checkDatabase(db, message) {
  const rows = db.prepare('PRAGMA quick_check').all();
  if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') throw Error(message);
}

async function checkCopy(file, verified) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size < 512) throw Error('Резервная копия медиатеки повреждена; обновление остановлено');
  // Only skip the full SQLite scan for a previously verified, unchanged snapshot.
  if (verified?.size === stat.size && verified.mtimeMs === stat.mtimeMs) return verified;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    checkDatabase(db, 'Резервная копия медиатеки повреждена; обновление остановлено');
  } finally { db.close(); }
  return { size: stat.size, mtimeMs: stat.mtimeMs };
}

function dataIdentity(directory) {
  const resolved = path.resolve(directory);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function optionalRead(operation) {
  try { return await operation(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function isComplete(target, version, dataDir) {
  try {
    const marker = JSON.parse(await fs.readFile(path.join(target, 'complete.json'), 'utf8'));
    if (marker?.version !== version || typeof marker.dataDir !== 'string' ||
        dataIdentity(marker.dataDir) !== dataIdentity(dataDir)) return false;
    if (marker.profileFiles !== undefined) {
      if (!Array.isArray(marker.profileFiles) || marker.profileFiles.some(name => !profileFiles.includes(name))) return false;
      for (const name of marker.profileFiles) {
        if (!(await fs.stat(path.join(target, name))).isFile()) return false;
      }
    }
    await checkCopy(path.join(target, 'automix.sqlite'), marker.verified);
    return true;
  } catch { return false; }
}

/** Snapshot before schema migrations; media files remain in place and are never rewritten. */
export async function backupBeforeUpgrade(profile, dataDir, version, starting = () => {}) {
  if (!/^[0-9A-Za-z._-]+$/.test(version) || version === '.' || version === '..') throw Error('Invalid upgrade version');
  dataDir = path.resolve(dataDir);
  const source = path.join(dataDir, 'automix.sqlite');
  if (!await optionalRead(() => fs.stat(source))) return;
  const root = path.join(profile, 'upgrade-backups');
  const key = createHash('sha256').update(dataIdentity(dataDir)).digest('hex');
  const alternate = `${version}~${key}`;
  const entries = await optionalRead(() => fs.readdir(root)) ?? [];
  for (const name of [version, ...entries.filter(name => name === alternate || name.startsWith(`${alternate}-`))]) {
    if (await isComplete(path.join(root, name), version, dataDir)) return;
  }

  starting();
  await fs.mkdir(root, { recursive: true });
  const staging = await fs.mkdtemp(path.join(root, '.staging-'));
  try {
    const destination = path.join(staging, 'automix.sqlite');
    const db = new DatabaseSync(source, { readOnly: true });
    try {
      checkDatabase(db, 'Исходная медиатека повреждена; обновление остановлено');
      await backup(db, destination);
    } finally { db.close(); }
    const verified = await checkCopy(destination);
    const copied = [];
    for (const name of profileFiles) {
      if (!await optionalRead(() => fs.stat(path.join(profile, name)))) continue;
      await fs.copyFile(path.join(profile, name), path.join(staging, name));
      copied.push(name);
    }
    await fs.writeFile(path.join(staging, 'complete.json'), JSON.stringify({
      version, dataDir, createdAt: new Date().toISOString(), profileFiles: copied, verified,
    }));

    for (const name of [version, alternate, `${alternate}-${randomUUID()}`]) {
      const target = path.join(root, name);
      if (await optionalRead(() => fs.lstat(target))) {
        if (await isComplete(target, version, dataDir)) return;
        continue;
      }
      try {
        await fs.rename(staging, target);
        return;
      } catch (error) {
        // A second process may have published a snapshot since lstat.
        if (!await optionalRead(() => fs.lstat(target))) throw error;
        if (await isComplete(target, version, dataDir)) return;
      }
    }
    throw Error('Не удалось опубликовать резервную копию медиатеки');
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
