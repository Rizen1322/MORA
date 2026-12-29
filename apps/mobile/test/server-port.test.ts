import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nativePort } from '../src/bridge/server-port.ts';
import type { FromWorker } from '../src/shared/protocol.ts';

const server = vi.hoisted(() => ({
  serverStatus: vi.fn(), serverImportReset: vi.fn(), serverImport: vi.fn(), serverImportDone: vi.fn(),
  serverStart: vi.fn(), serverSend: vi.fn(), serverAbandon: vi.fn(), addListener: vi.fn(),
}));
vi.mock('@capacitor/core', () => ({ registerPlugin: () => server }));
vi.mock('../src/bridge/native.ts', () => ({ secretKey: async () => null }));

let receive: (m: FromWorker) => void;
const remove = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server.serverStatus.mockResolvedValue({ ready: true, booted: true });
  server.serverImportReset.mockResolvedValue(undefined);
  server.addListener.mockImplementation(async (_, fn) => { receive = fn; return { remove }; });
  server.serverStart.mockImplementation(async () => receive({ t: 'ready' }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each(['NotAllowedError', 'NotFoundError'])('distinguishes an unreadable library from a new install (%s)', async (name) => {
  server.serverStatus.mockResolvedValue({ ready: false, booted: false });
  const getDirectoryHandle = vi.fn().mockRejectedValue(new DOMException('fixture', name));
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle }) } });
  const port = await nativePort(() => {});
  if (name === 'NotFoundError') {
    expect(port).not.toBeNull();
    expect(server.serverImportDone).toHaveBeenCalledOnce();
  } else {
    expect(server.serverImportDone).not.toHaveBeenCalled();
    expect(server.serverStart).not.toHaveBeenCalled();
    expect(port).toBeNull();
  }
});

it('never replaces a previously used library when the import marker is missing', async () => {
  server.serverStatus.mockResolvedValue({ ready: false, booted: true });
  await expect(nativePort(() => {})).rejects.toThrow();
  expect(server.serverImportReset).not.toHaveBeenCalled();
});

it('does not migrate a zero-length database as an empty native profile', async () => {
  server.serverStatus.mockResolvedValue({ ready: false, booted: false });
  const data = { kind: 'directory', async *[Symbol.asyncIterator]() {
    yield ['automix.sqlite', { kind: 'file', getFile: async () => new File([], 'automix.sqlite') }];
  } };
  const root = { async *[Symbol.asyncIterator]() { yield ['data', data]; } };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => root }) } });
  expect(await nativePort(() => {})).toBeNull();
  expect(server.serverImportDone).not.toHaveBeenCalled();
  expect(server.serverStart).not.toHaveBeenCalled();
});

it('bounds a hung native start call and ignores its late completion', async () => {
  let finish!: () => void;
  server.serverStart.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  const result = nativePort(() => {}).then(() => 'ready', (e: Error) => e.message);
  await vi.advanceTimersByTimeAsync(60_001);
  const outcome = await Promise.race([result, Promise.resolve('still waiting')]);
  finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(outcome).toMatch(/60/);
  expect(server.serverSend).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledOnce();
});

it('settles a request when delivery fails and still forwards the next one', async () => {
  const port = (await nativePort(() => {}))!;
  const onMessage = vi.fn();
  port.listen(onMessage, vi.fn());
  server.serverSend.mockRejectedValueOnce(new Error('offline'));
  port.post({ t: 'req', id: 8, method: 'GET', url: '/api/library', headers: {}, body: null });
  port.post({ t: 'abort', id: 9 });
  await vi.advanceTimersByTimeAsync(1);
  expect(onMessage).toHaveBeenCalledWith({ t: 'fail', id: 8, error: 'offline' });
  expect(server.serverSend).toHaveBeenLastCalledWith({ message: { t: 'abort', id: 9 } });
});

it('reports a startup timeout on a migrated library without falling back to stale OPFS', async () => {
  server.serverStart.mockResolvedValue(undefined);
  const check = expect(nativePort(() => {})).rejects.toThrow(/60/);
  await vi.advanceTimersByTimeAsync(60_001);
  await check;
  expect(remove).toHaveBeenCalledOnce();
  expect(server.serverAbandon).not.toHaveBeenCalled();
});
