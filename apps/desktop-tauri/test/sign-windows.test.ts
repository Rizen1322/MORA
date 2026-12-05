import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIMESTAMP_URL,
  readSigningEnv,
  runSigning,
  signArgs,
  signingAvailable,
  verifyArgs,
} from '../sign-windows.mjs';

const dir = path.join(os.tmpdir(), `mora-sign-test-${process.pid}`);
const exe = path.join(dir, 'MORA.exe');
const pfx = path.join(dir, 'cert.pfx');

function prepare() {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(exe, 'MZ');
  fs.writeFileSync(pfx, 'pfx');
}

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('signing configuration', () => {
  it('is unavailable without a certificate and never calls signtool', () => {
    const config = readSigningEnv({});
    expect(signingAvailable(config)).toBe(false);
    const spawn = vi.fn();
    expect(runSigning([exe], config, { spawn })).toEqual({ skipped: true, signed: [] });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('reads the base64 PFX pair and the data: URL form of CSC_LINK', () => {
    const direct = readSigningEnv({ WINDOWS_CERT_PFX_BASE64: 'AAAA', WINDOWS_CERT_PASSWORD: 'p' });
    expect(direct).toMatchObject({ pfxBase64: 'AAAA', password: 'p', timestampUrl: DEFAULT_TIMESTAMP_URL });
    expect(signingAvailable(direct)).toBe(true);

    const csc = readSigningEnv({ CSC_LINK: 'data:application/x-pkcs12;base64,BBBB', CSC_KEY_PASSWORD: 'q' });
    expect(csc).toMatchObject({ pfxBase64: 'BBBB', password: 'q' });
  });

  it('reads a CSC_LINK path and keeps the custom timestamp server', () => {
    const config = readSigningEnv({ CSC_LINK: 'C:/certs/mora.pfx', CSC_KEY_PASSWORD: 'secret', WINDOWS_TIMESTAMP_URL: 'http://ts.example' });
    expect(config).toMatchObject({ pfxPath: 'C:/certs/mora.pfx', password: 'secret', timestampUrl: 'http://ts.example' });
  });

  it('builds sign and verify arguments with SHA-256 and RFC 3161', () => {
    const config = readSigningEnv({ WINDOWS_CERT_PFX: 'cert.pfx', WINDOWS_CERT_PASSWORD: 'p' });
    expect(signArgs('MORA.exe', config, 'cert.pfx')).toEqual([
      'sign', '/fd', 'SHA256', '/f', 'cert.pfx', '/p', 'p', '/tr', DEFAULT_TIMESTAMP_URL, '/td', 'SHA256', 'MORA.exe',
    ]);
    expect(verifyArgs('MORA.exe')).toEqual(['verify', '/pa', '/all', 'MORA.exe']);
  });
});

describe('signing run', () => {
  it('signs and verifies every file with the configured PFX path', () => {
    prepare();
    const calls: string[][] = [];
    const spawn = vi.fn((_tool: string, args: string[]) => {
      calls.push(args);
      return { status: 0, error: undefined } as never;
    });
    const result = runSigning([exe], readSigningEnv({ WINDOWS_CERT_PFX: pfx, WINDOWS_CERT_PASSWORD: 'p' }), { spawn });
    expect(result).toEqual({ skipped: false, signed: [exe] });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('sign');
    expect(calls[1]).toEqual(['verify', '/pa', '/all', exe]);
  });

  it('writes a temporary PFX for base64 secrets and always removes it', () => {
    prepare();
    const temp = path.join(dir, 'temp.pfx');
    const remove = vi.fn();
    const spawn = vi.fn(() => ({ status: 0, error: undefined }) as never);
    const result = runSigning([exe], readSigningEnv({ WINDOWS_CERT_PFX_BASE64: 'AAAA', WINDOWS_CERT_PASSWORD: 'p' }), {
      spawn,
      writeTemp: () => temp,
      remove,
    });
    expect(result.signed).toEqual([exe]);
    expect(remove).toHaveBeenCalledWith(temp);
  });

  it('propagates a failed signature and still cleans up', () => {
    prepare();
    const remove = vi.fn();
    const spawn = vi.fn(() => ({ status: 1, error: undefined }) as never);
    expect(() => runSigning([exe], readSigningEnv({ WINDOWS_CERT_PFX_BASE64: 'AAAA', WINDOWS_CERT_PASSWORD: 'p' }), {
      spawn, writeTemp: () => path.join(dir, 'temp.pfx'), remove,
    })).toThrow(/sign failed/);
    expect(remove).toHaveBeenCalledWith(path.join(dir, 'temp.pfx'));
  });

  it('refuses a missing file before invoking signtool', () => {
    const spawn = vi.fn();
    expect(() => runSigning([path.join(dir, 'missing.exe')], readSigningEnv({ WINDOWS_CERT_PFX: pfx, WINDOWS_CERT_PASSWORD: 'p' }), { spawn }))
      .toThrow(/does not exist/);
    expect(spawn).not.toHaveBeenCalled();
  });
});
