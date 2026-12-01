// Downloads the pinned LGPL (shared, no GPL parts) FFmpeg build into vendor/ffmpeg.
// Run once: node apps/desktop/scripts/fetch-ffmpeg.mjs
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG = 'autobuild-2026-11-30-12-45';
const NAME = 'ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-shared-9.1';
const SHA256 = '6a8af335105d39a89a4314b03d913e5e2d37a54301ba3c88e9d4a02b04fdced7';
const url = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${TAG}/${NAME}.zip`;

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(desktop, 'vendor', 'ffmpeg');
if (fs.existsSync(path.join(target, 'ffmpeg.exe')) && fs.readFileSync(path.join(target, 'VERSION.txt'), 'utf8').trim() === NAME) {
  console.log(`FFmpeg ${NAME} уже загружен`);
  process.exit(0);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'automix-ffmpeg-'));
try {
  console.log(`Загрузка ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const zip = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(zip).digest('hex');
  if (got !== SHA256) throw new Error(`SHA-256 не совпал: ${got}`);
  const zipPath = path.join(tmp, 'ffmpeg.zip');
  fs.writeFileSync(zipPath, zip);
  const out = path.join(tmp, 'x');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${out}'`], { stdio: 'inherit' });
  const bin = path.join(out, NAME, 'bin');
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  for (const f of fs.readdirSync(bin)) if (/^(ffmpeg|ffprobe)\.exe$|\.dll$/i.test(f)) fs.copyFileSync(path.join(bin, f), path.join(target, f));
  fs.copyFileSync(path.join(out, NAME, 'LICENSE.txt'), path.join(target, 'LICENSE.txt'));
  fs.writeFileSync(path.join(target, 'VERSION.txt'), `${NAME}\n`);
  fs.writeFileSync(path.join(target, 'SOURCE.txt'), `FFmpeg (LGPL v3: build uses --enable-version3, no GPL components), build ${NAME}\nBinary: ${url}\nSHA-256: ${SHA256}\nSource: https://github.com/FFmpeg/FFmpeg (build scripts: https://github.com/BtbN/FFmpeg-Builds)\n`);
  console.log(`FFmpeg установлен в ${target}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
