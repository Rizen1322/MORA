import fs from 'node:fs/promises';
import path from 'node:path';

const maxAge = 7 * 24 * 60 * 60 * 1000;
const report = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.dmp$/i;

export async function pruneCrashReports(profile, now = Date.now()) {
  let directory = profile;
  for (const segment of ['webview2', 'EBWebView', 'Crashpad', 'reports']) {
    directory = path.join(directory, segment);
    const stat = await fs.lstat(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
  }
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !report.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile() && stat.mtimeMs < now - maxAge) await fs.unlink(file);
    } catch { /* Crashpad can move or lock a report. Retry on next launch. */ }
  }
}
