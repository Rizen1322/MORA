import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Authenticode signing for MORA release binaries.
 *
 * The release is unsigned by default: `package.mjs` passes `--no-sign` and
 * electron-builder runs with `signAndEditExecutable: false`. This helper is the
 * opt-in step: it does nothing when no certificate is configured, so it is safe
 * to call from a local or CI build that has no secrets.
 *
 * Expected environment (either pair works):
 *   WINDOWS_CERT_PFX_BASE64 + WINDOWS_CERT_PASSWORD
 *   CSC_LINK (path or data: URL) + CSC_KEY_PASSWORD
 * Optional: WINDOWS_TIMESTAMP_URL, SIGNTOOL_PATH.
 */

export const DEFAULT_TIMESTAMP_URL = 'http://timestamp.digicert.com';

/** @typedef {{ pfxPath: string | null, pfxBase64: string | null, password: string, timestampUrl: string, signtool: string | null }} SigningConfig */

/** @returns {SigningConfig} */
export function readSigningEnv(env = process.env) {
  const csc = env.CSC_LINK?.trim() ?? '';
  const cscIsData = csc.startsWith('data:');
  const cscIsUrl = /^https?:/i.test(csc);
  const pfxPath = env.WINDOWS_CERT_PFX?.trim() || (csc && !cscIsData && !cscIsUrl ? csc : null);
  const pfxBase64 = env.WINDOWS_CERT_PFX_BASE64?.trim()
    || (cscIsData ? csc.slice(csc.indexOf(',') + 1) : null);
  return {
    pfxPath: pfxPath || null,
    pfxBase64: pfxBase64 || null,
    password: env.WINDOWS_CERT_PASSWORD ?? env.CSC_KEY_PASSWORD ?? '',
    timestampUrl: env.WINDOWS_TIMESTAMP_URL?.trim() || DEFAULT_TIMESTAMP_URL,
    signtool: env.SIGNTOOL_PATH?.trim() || null,
  };
}

/** @param {SigningConfig} config */
export function signingAvailable(config) {
  return Boolean(config.pfxPath || config.pfxBase64);
}

/** @returns {string[]} `signtool sign` arguments for one file, SHA-256 + RFC 3161 timestamp. */
export function signArgs(file, config, pfxPath) {
  return ['sign', '/fd', 'SHA256', '/f', pfxPath, '/p', config.password, '/tr', config.timestampUrl, '/td', 'SHA256', file];
}

/** @returns {string[]} */
export function verifyArgs(file) {
  return ['verify', '/pa', '/all', file];
}

/**
 * Signs and verifies each existing file. Returns `{ skipped: true }` when no
 * certificate is configured; throws on a missing file, a missing signtool or a
 * non-zero exit code. The temporary PFX is always removed.
 *
 * @param {string[]} files
 * @param {SigningConfig} config
 * @param {{ spawn?: typeof spawnSync, writeTemp?: (data: Buffer, extension: string) => string, remove?: (file: string) => void, log?: (message: string) => void }} [deps]
 */
export function runSigning(files, config, deps = {}) {
  const spawn = deps.spawn ?? spawnSync;
  const log = deps.log ?? (() => {});
  if (!signingAvailable(config)) {
    log('Windows signing skipped: no WINDOWS_CERT_PFX_BASE64/CSC_LINK configured');
    return { skipped: true, signed: [] };
  }
  if (!files.length) throw Error('Nothing to sign: pass at least one executable path');
  for (const file of files) if (!fs.existsSync(file)) throw Error(`File to sign does not exist: ${file}`);
  const signtool = config.signtool || 'signtool.exe';

  let pfxPath = config.pfxPath;
  let temporary = null;
  if (!pfxPath) {
    const data = Buffer.from(config.pfxBase64, 'base64');
    if (!data.length) throw Error('WINDOWS_CERT_PFX_BASE64 is not valid base64');
    temporary = deps.writeTemp
      ? deps.writeTemp(data, 'pfx')
      : path.join(os.tmpdir(), `mora-sign-${process.pid}-${Date.now()}.pfx`);
    if (!deps.writeTemp) fs.writeFileSync(temporary, data);
    pfxPath = temporary;
  }

  try {
    for (const file of files) {
      log(`Signing ${file}`);
      const sign = spawn(signtool, signArgs(file, config, pfxPath), { stdio: 'inherit', windowsHide: true });
      if (sign.error) throw sign.error;
      if (sign.status !== 0) throw Error(`signtool sign failed for ${file} (${sign.status})`);
      const verify = spawn(signtool, verifyArgs(file), { stdio: 'inherit', windowsHide: true });
      if (verify.error) throw verify.error;
      if (verify.status !== 0) throw Error(`signtool verify failed for ${file} (${verify.status})`);
    }
  } finally {
    if (temporary) (deps.remove ?? ((file) => fs.rmSync(file, { force: true })))(temporary);
  }
  return { skipped: false, signed: files };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2).map((file) => path.resolve(file));
  try {
    const result = runSigning(files, readSigningEnv(), {
      spawn: spawnSync,
      log: (message) => console.log(message),
    });
    if (result.skipped) process.exit(0);
    console.log(`Signed and verified: ${result.signed.join(', ')}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
