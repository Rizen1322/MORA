import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const versionArg = args.find((arg) => /^\d+\.\d+\.\d+$/.test(arg));
const doBuild = args.includes('--build');
const doCommit = args.includes('--commit');
const doPublish = args.includes('--publish');

const tauriConfPath = path.join(root, 'apps/desktop-tauri/src-tauri/tauri.conf.json');
const cargoTomlPath = path.join(root, 'apps/desktop-tauri/src-tauri/Cargo.toml');
const cargoLockPath = path.join(root, 'apps/desktop-tauri/src-tauri/Cargo.lock');

const readCurrentVersion = () => JSON.parse(fs.readFileSync(tauriConfPath, 'utf8')).version;

const bumpPatch = (ver) => {
  const parts = ver.split('.').map(Number);
  parts[2] += 1;
  return parts.join('.');
};

const currentVersion = readCurrentVersion();
const targetVersion = versionArg ?? bumpPatch(currentVersion);

if (!/^\d+\.\d+\.\d+$/.test(targetVersion)) {
  console.error(`Invalid version "${targetVersion}". Expected semver x.y.z.`);
  process.exit(1);
}

// 1. Update tauri.conf.json
const tauriConf = fs.readFileSync(tauriConfPath, 'utf8');
const nextTauriConf = tauriConf.replace(
  /"version":\s*"\d+\.\d+\.\d+"/,
  `"version": "${targetVersion}"`,
);
fs.writeFileSync(tauriConfPath, nextTauriConf);

// 2. Update Cargo.toml
const cargoToml = fs.readFileSync(cargoTomlPath, 'utf8');
const nextCargoToml = cargoToml.replace(
  /(\[package\]\r?\nname\s*=\s*"mora-desktop-native"\r?\nversion\s*=\s*")\d+\.\d+\.\d+(")/,
  `$1${targetVersion}$2`,
);
fs.writeFileSync(cargoTomlPath, nextCargoToml);

// 3. Update Cargo.lock
const cargoLock = fs.readFileSync(cargoLockPath, 'utf8');
const nextCargoLock = cargoLock.replace(
  /(name\s*=\s*"mora-desktop-native"\r?\nversion\s*=\s*")\d+\.\d+\.\d+(")/,
  `$1${targetVersion}$2`,
);
fs.writeFileSync(cargoLockPath, nextCargoLock);

console.log(`Version bumped: ${currentVersion} -> ${targetVersion}`);

const run = (cmd, cmdArgs) => {
  const res = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  if (res.status !== 0) process.exit(res.status ?? 1);
};

if (doBuild) {
  run('node', ['apps/desktop-tauri/package.mjs']);
  run('node', ['apps/desktop-tauri/unified-installer.mjs']);
}

if (doCommit) {
  run('git', [
    'add', '--',
    'apps/desktop-tauri/src-tauri/tauri.conf.json',
    'apps/desktop-tauri/src-tauri/Cargo.toml',
    'apps/desktop-tauri/src-tauri/Cargo.lock',
  ]);
  run('git', ['commit', '-m', `chore(release): v${targetVersion}`]);
  run('git', ['push', 'origin', 'main']);
}

if (doPublish) {
  const distDir = 'apps/desktop-tauri/dist-unified';
  const artifacts = [
    `${distDir}/MORA-Setup-${targetVersion}.exe`,
    `${distDir}/MORA-Setup-${targetVersion}.exe.blockmap`,
    `${distDir}/latest.yml`,
  ];
  for (const file of artifacts) {
    if (!fs.existsSync(path.join(root, file))) {
      console.error(`Missing release artifact: ${file}. Run with --build first.`);
      process.exit(1);
    }
  }
  run('gh', [
    'release', 'create', `v${targetVersion}`,
    ...artifacts,
    '--title', `MORA ${targetVersion}`,
    '--generate-notes',
  ]);
}

if (!doBuild || !doCommit || !doPublish) {
  console.log('\nNext steps:');
  if (!doCommit) {
    console.log(`  git add apps/desktop-tauri/src-tauri/tauri.conf.json apps/desktop-tauri/src-tauri/Cargo.toml apps/desktop-tauri/src-tauri/Cargo.lock`);
    console.log(`  git commit -m "chore(release): v${targetVersion}" && git push origin main`);
  }
  if (!doBuild) {
    console.log('  node apps/desktop-tauri/package.mjs');
    console.log('  node apps/desktop-tauri/unified-installer.mjs');
  }
  if (!doPublish) {
    console.log(`  gh release create v${targetVersion} "apps/desktop-tauri/dist-unified/MORA-Setup-${targetVersion}.exe" "apps/desktop-tauri/dist-unified/MORA-Setup-${targetVersion}.exe.blockmap" "apps/desktop-tauri/dist-unified/latest.yml" --title "MORA ${targetVersion}" --generate-notes`);
  }
}
