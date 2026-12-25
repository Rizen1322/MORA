// Build-time use of the same NSIS configuration as 0.5.24. No JS runtime is packaged.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { unifiedConfig, publishInstaller } from '../desktop-tauri/unified-installer.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const project = path.join(root, 'apps/desktop');
const version = /^version = "([\d.]+)"/m.exec(fs.readFileSync(path.join(here, 'Cargo.toml'), 'utf8'))[1];
const output = path.join(here, 'dist-windows');
const source = path.resolve(process.argv[2]);
const resources = path.resolve(process.argv[3]);
const config = JSON.parse(fs.readFileSync(path.join(project, 'electron-builder.json')));
fs.mkdirSync(output, { recursive: true });
const staging = fs.mkdtempSync(path.join(output, 'nsis-'));
try {
  const app = path.join(staging, 'payload');
  const extra = path.join(app, 'resources');
  fs.mkdirSync(extra, { recursive: true });
  for (const name of ['MORA.exe','README.md','MORA-Icon.png','THIRD_PARTY.txt']) {
    fs.copyFileSync(path.join(source, name), path.join(app, name));
  }
  for (const name of fs.readdirSync(source).filter(s => s.endsWith('.txt') && s !== 'THIRD_PARTY.txt')) {
    fs.copyFileSync(path.join(source, name), path.join(app, name));
  }
  for (const dir of ['yt-dlp','ffmpeg']) {
    fs.cpSync(path.join(resources, dir), path.join(extra, dir), {recursive:true});
  }
  fs.copyFileSync(path.join(resources, 'THIRD_PARTY.md'), path.join(extra, 'THIRD_PARTY.md'));
  const artifacts = path.join(staging, 'artifacts');
  const settings = unifiedConfig(config, version, artifacts, path.join(project, 'assets'));
  const file = path.join(staging, 'nsis.json');
  fs.writeFileSync(file, JSON.stringify(settings));
  const result = spawnSync(process.execPath, [
    path.join(root, 'node_modules/electron-builder/cli.js'),
    '--projectDir', project, '--prepackaged', app, '--win', '--x64',
    '--config', file, '--publish', 'never'
  ], {stdio: 'inherit', env: {...process.env, CSC_IDENTITY_AUTO_DISCOVERY:'false'}});
  if (result.status !== 0) throw Error('NSIS build failed');
  const test = spawnSync(process.execPath, [path.join(here,'check-update.mjs'), artifacts], {stdio:'inherit'});
  if (test.status !== 0) throw Error('0.5.24 updater rejected the package');
  publishInstaller(artifacts, output, version);
} finally {
  fs.rmSync(staging, {recursive:true, force:true});
}
