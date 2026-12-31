import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nativePort, workerPort } from '../src/bridge/server-port.ts';

const fixture = vi.hoisted(() => ({
  send: (_message: unknown) => {},
  remove: vi.fn(async () => {}),
  secretKey: vi.fn(async (): Promise<{ key: string }> => ({ key: 'test-unavailable' })),
  serverStatus: vi.fn(async () => ({ ready: true, booted: false })),
  serverAbandon: vi.fn(async () => {}),
  serverImportReset: vi.fn(async () => {}),
  serverImport: vi.fn(async (_chunk: unknown) => {}),
  serverImportDone: vi.fn(async () => {}),
  serverStart: vi.fn(async () => {}),
  serverSend: vi.fn(async (_message: unknown) => {}),
  addListener: vi.fn(async (_event: string, send: (message: unknown) => void) => {
    fixture.send = send;
    return { remove: fixture.remove };
  }),
}));

vi.mock('@capacitor/core', () => ({
  registerPlugin: () => fixture, CapacitorHttp: {}, Capacitor: { isNativePlatform: () => true },
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fixture.serverStatus.mockResolvedValue({ ready: true, booted: false });
  fixture.serverSend.mockImplementation(async () => { fixture.send({ t: 'ready' }); });
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const start = () => nativePort(() => {});

it('releases the boot deadline after ready, buffers the event and keeps the listener', async () => {
  const port = await start();
  const messages = vi.fn();
  port!.listen(messages, vi.fn());
  expect(messages).toHaveBeenCalledWith({ t: 'ready' });
  expect(fixture.remove).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['serverStart', 'serverSend'] as const)('detaches the page when %s rejects', async method => {
  fixture[method].mockRejectedValueOnce(new Error('fixture'));
  await expect(start()).rejects.toThrow();
  expect(fixture.remove).toHaveBeenCalledOnce();
  expect(fixture.serverAbandon).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('only falls back after confirming the uncommitted migration can be abandoned', async () => {
  fixture.serverSend.mockImplementationOnce(async () => { fixture.send({ t: 'boot-error', error: 'not ready' }); });
  expect(await start()).toBeNull();
  expect(fixture.serverAbandon).toHaveBeenCalledOnce();
  expect(fixture.remove).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('does not resurrect the old worker if native ready wins the abandonment race', async () => {
  fixture.serverSend.mockImplementationOnce(async () => { fixture.send({ t: 'boot-error', error: 'fixture' }); });
  fixture.serverAbandon.mockRejectedValueOnce(new Error('already in use'));
  await expect(start()).rejects.toThrow();
  expect(fixture.remove).toHaveBeenCalledOnce();
});

it('does not return a silent port after the already committed native library times out', async () => {
  fixture.serverStatus.mockResolvedValue({ ready: true, booted: true });
  fixture.serverSend.mockResolvedValueOnce();
  const boot = start().then(() => 'connected', () => 'failed');
  await vi.advanceTimersByTimeAsync(60_001);
  expect(await boot).toBe('failed');
  expect(fixture.remove).toHaveBeenCalledOnce();
  expect(fixture.serverAbandon).not.toHaveBeenCalled();
});

it('never migrates over a committed library when its import marker is missing', async () => {
  fixture.serverStatus.mockResolvedValue({ ready: false, booted: true });
  await expect(start()).rejects.toThrow();
  expect(fixture.serverImportDone).not.toHaveBeenCalled();
  expect(fixture.serverImportReset).not.toHaveBeenCalled();
});

it.each(['NotAllowedError', 'UnknownError', 'NotReadableError'])('does not commit an empty library on %s', async name => {
  fixture.serverStatus.mockResolvedValue({ ready: false, booted: false });
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({
    getDirectoryHandle: async () => { throw new DOMException('unavailable', name); },
  }) } });
  expect(await start()).toBeNull();
  expect(fixture.serverImportDone).not.toHaveBeenCalled();
  expect(fixture.serverStart).not.toHaveBeenCalled();
});

it('allows an actual first install with no mora folder', async () => {
  fixture.serverStatus.mockResolvedValue({ ready: false, booted: false });
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({
    getDirectoryHandle: async () => { throw new DOMException('absent', 'NotFoundError'); },
  }) } });
  expect(await start()).not.toBeNull();
  expect(fixture.serverImportDone).toHaveBeenCalledOnce();
  expect(fixture.serverImport).not.toHaveBeenCalled();
});

it('migrates the intact image, excludes caches and ignores a superseded temporary image', async () => {
  fixture.serverStatus.mockResolvedValue({ ready: false, booted: false });
  const file = (body: string) => ({ kind: 'file', getFile: async () => new Blob([body]) });
  const data = { kind: 'directory', async *[Symbol.asyncIterator]() {
    yield ['session-cache', { kind: 'directory' }];
    yield ['automix.sqlite.saving', file('unfinished')];
    yield ['automix.sqlite', file('original')];
  } };
  const root = { async *[Symbol.asyncIterator]() { yield ['data', data]; } };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => root }) } });
  expect(await start()).not.toBeNull();
  expect(fixture.serverImportDone).toHaveBeenCalledOnce();
  expect(fixture.serverImport).toHaveBeenCalledOnce();
  expect(fixture.serverImport).toHaveBeenCalledWith({ path: '/data/automix.sqlite', offset: 0, data: btoa('original') });
});

it('asks for the storage key once for a native connection and drops the timeout after resolution', async () => {
  await start();
  expect(fixture.secretKey).toHaveBeenCalledOnce();
  expect(fixture.serverSend).toHaveBeenCalledWith({ message: { t: 'secret-key', key: null } });
  expect(vi.getTimerCount()).toBe(0);
});

it('retains the keychain deadline for an unavailable bridge', async () => {
  fixture.secretKey.mockImplementationOnce(() => new Promise(() => {}));
  const result = start();
  await vi.advanceTimersByTimeAsync(2999);
  expect(fixture.serverSend).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).not.toBeNull();
  expect(fixture.serverSend).toHaveBeenCalledWith({ message: { t: 'secret-key', key: null } });
  expect(vi.getTimerCount()).toBe(0);
});

it('opens the fallback worker with its own single handshake', async () => {
  const sent = vi.fn();
  vi.stubGlobal('document', { baseURI: 'https://fixture.invalid/' });
  vi.stubGlobal('Worker', class { postMessage = sent; });
  workerPort();
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.secretKey).toHaveBeenCalledOnce();
  expect(sent).toHaveBeenCalledOnce();
  expect(sent).toHaveBeenCalledWith({ t: 'secret-key', key: null });
  expect(vi.getTimerCount()).toBe(0);
});
