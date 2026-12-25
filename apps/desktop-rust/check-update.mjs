// Run the actual 0.5.24 client against staged release assets without publishing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { GithubNsisUpdater } from '../desktop-tauri/app-updater.mjs';
import { AppUpdates } from '../desktop-tauri/lib/app-update.mjs';

const root = path.resolve(process.argv[2]);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-upgrade-'));
try {
  const directory = path.join(temp, 'app-updates');
  const currentVersion = '0.5.24';
  const fetcher = async url => {
    const name = new URL(url).pathname.split('/').pop();
    assert.match(name, /^(latest\.yml|MORA-Setup-\d+\.\d+\.\d+\.exe)$/);
    const file = path.join(root, name);
    return new Response(Readable.toWeb(fs.createReadStream(file)), {
      headers: { 'Content-Length': String(fs.statSync(file).size) }
    });
  };
  const make = () => new AppUpdates({
    currentVersion, enabled: true,
    updater: new GithubNsisUpdater({ directory, currentVersion, fetcher, maxRetries: 0 })
  });
  const updates = make();
  const status = await updates.check();
  assert.equal(status.phase, 'available');
  assert.equal((await updates.download()).phase, 'downloaded');
  assert.equal((await make().check()).phase, 'downloaded');
  updates.install();
  const pending = JSON.parse(fs.readFileSync(path.join(directory, 'pending.json')));
  assert.deepEqual(pending, { version: status.version, file: 'MORA-Setup-' + status.version + '.exe' });
  assert.equal(fs.statSync(path.join(directory, pending.file)).size, status.size);
  fs.truncateSync(path.join(directory, pending.file), 1);
  assert.equal((await make().check()).phase, 'available');
  console.log('0.5.24 accepted the installer, verified SHA-512 and rejected a damaged cache.', pending);
} finally {
  fs.rmSync(temp, {recursive: true, force: true});
}
