import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import os from 'node:os';
import { writeRustLicenses } from '../../tools/rust-licenses.mjs';
import { copyDirectory } from './copy-directory.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const source = path.join(root, 'apps/desktop/build');
const output = path.join(here, 'build');
const appVersion = JSON.parse(fs.readFileSync(path.join(here, 'src-tauri/tauri.conf.json'), 'utf8')).version;
const node = spawnSync(process.execPath, [path.join(here, 'fetch-node.mjs')], { stdio: 'inherit', windowsHide: true });
if (node.status !== 0) throw Error('Unable to prepare Node runtime');
const vite = spawnSync(
  process.execPath,
  [path.join(root, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'apps/web/vite.config.ts', '--outDir', path.join(source, 'web'), '--logLevel', 'warn', 'apps/web'],
  { cwd: root, stdio: 'inherit', windowsHide: true, env: { ...process.env, VITE_MORA_VERSION: appVersion } },
);
if (vite.status !== 0) throw Error('Unable to build web bundle');
for (const name of ['web', 'audio', 'decoder', 'network', 'ffmpeg', 'yt-dlp']) {
  if (!fs.existsSync(path.join(source, name))) throw Error(`Missing desktop build resource: ${name}`);
}
fs.rmSync(output, { recursive: true, force: true });
for (const name of ['web', 'audio', 'decoder', 'network', 'ffmpeg', 'yt-dlp']) copyDirectory(path.join(source, name), path.join(output, name));
fs.mkdirSync(path.join(output, 'node'), { recursive: true });
const nodeDir = path.join(here, 'toolchain/node-v22.23.4-win-x64');
for (const name of ['node.exe', 'LICENSE']) fs.copyFileSync(path.join(nodeDir, name), path.join(output, 'node', name));
fs.mkdirSync(path.join(output, 'backend'), { recursive: true });
fs.copyFileSync(path.join(source, 'backend/analysisWorker.mjs'), path.join(output, 'backend/analysisWorker.mjs'));
const banner = "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);";
// Keep the LGPL tag writer and its sources as a separately replaceable Node module.
const tags = createRequire(import.meta.url).resolve('node-taglib-sharp/package.json');
const tagsSource = path.dirname(tags);
const tagsDest = path.join(output, 'backend/node_modules/node-taglib-sharp');
fs.mkdirSync(tagsDest, { recursive: true });
fs.copyFileSync(path.join(tagsSource, 'LICENSE'), path.join(tagsDest, 'LICENSE'));
fs.copyFileSync(path.join(tagsSource, 'tsconfig.json'), path.join(tagsDest, 'tsconfig.json'));
copyDirectory(path.join(tagsSource, 'src'), path.join(tagsDest, 'src'));
const tagsManifest = JSON.parse(fs.readFileSync(tags, 'utf8'));
fs.writeFileSync(path.join(tagsDest, 'package.json'), JSON.stringify({ ...tagsManifest, main: 'index.cjs' }, null, 2));
await build({ entryPoints: [path.join(tagsSource, tagsManifest.main)], outfile: path.join(tagsDest, 'index.cjs'),
  bundle: true, platform: 'node', target: 'node22', format: 'cjs', legalComments: 'linked' });
for (const pkg of ['@snazzah/davey', '@snazzah/davey-win32-x64-msvc', 'opusscript', 'prism-media']) {
  const serverSrc = path.join(root, 'apps/server/node_modules', pkg);
  const rootSrc = path.join(root, 'node_modules', pkg);
  const pkgSrc = fs.existsSync(serverSrc) ? serverSrc : rootSrc;
  if (fs.existsSync(pkgSrc)) copyDirectory(pkgSrc, path.join(output, 'backend/node_modules', pkg));
}
await build({ entryPoints: [path.join(here, 'backend.ts')], outfile: path.join(output, 'backend/tauri-backend.mjs'),
  bundle: true,
  define: { __MORA_BUNDLE_VERSION__: JSON.stringify(appVersion) },
  external: ['node-taglib-sharp', '@snazzah/davey', 'opusscript', 'prism-media', 'zlib-sync', 'bufferutil', 'utf-8-validate', 'erlpack', '@discordjs/opus', 'sodium-native', 'libsodium-wrappers', 'tweetnacl', 'mediaplex'],
  platform: 'node', target: 'node22', format: 'esm', banner: { js: banner }, legalComments: 'linked' });
await build({ entryPoints: { migrate: path.join(here, 'migrate-wrapper.mjs'), import: path.join(here, 'import.mjs') },
  outdir: path.join(output, 'backend'), outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', target: 'node22',
  format: 'esm', banner: { js: banner }, legalComments: 'linked' });
const cargo = process.env.CARGO || path.join(os.homedir(), '.cargo/bin/cargo.exe');
writeRustLicenses(cargo, path.join(here, 'src-tauri/Cargo.toml'), path.join(output, 'shell-licenses'));
fs.copyFileSync(path.join(root, 'apps/desktop/THIRD_PARTY.md'), path.join(output, 'THIRD_PARTY.md'));
console.log(`Tauri resources prepared: ${output}`);
