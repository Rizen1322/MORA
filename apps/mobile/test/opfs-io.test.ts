import { afterEach, expect, it, vi } from 'vitest';
import fs, { initFs } from '../src/worker/opfs-fs.ts';

// Model WebKit returning only a prefix of each requested read or write.
async function disk(name: string, initial = '', limit = 2) {
  let bytes = Buffer.from(initial);
  const handle = {
    getSize: () => bytes.length, flush() {}, close() {},
    truncate(size: number) { bytes = bytes.subarray(0, size); },
    read(view: Uint8Array, { at }: { at: number }) {
      const part = bytes.subarray(at, at + Math.min(limit, view.length));
      view.set(part);
      return part.length;
    },
    write(view: Uint8Array, { at }: { at: number }) {
      const part = Buffer.from(view.subarray(0, limit));
      bytes = Buffer.concat([bytes.subarray(0, at), part, bytes.subarray(at + part.length)]);
      return part.length;
    },
  };
  const file = { kind: 'file', getFile: async () => new File([bytes], name), createSyncAccessHandle: async () => handle };
  const root = {
    async *[Symbol.asyncIterator]() { yield [name, file]; },
    getFileHandle: vi.fn(async () => file), removeEntry: vi.fn(),
  };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => root }) } });
  await initFs();
  return { root, handle, data: () => bytes.toString() };
}
afterEach(() => { vi.unstubAllGlobals(); });

it('reads all bytes without creating a replacement for a missing file', async () => {
  const store = await disk('read', 'abcdefg');
  expect(await fs.promises.readFile('/read', 'utf8')).toBe('abcdefg');
  expect(fs.readFileSync('/read', 'utf8')).toBe('abcdefg');
  expect(store.root.getFileHandle).toHaveBeenCalledWith('read', { create: false });
});

it('finishes short writes and reports a stalled write as an error', async () => {
  const store = await disk('write');
  await fs.promises.writeFile('/write', 'abcdefgh');
  expect(store.data()).toBe('abcdefgh');
  await disk('full', '', 0);
  await expect(fs.promises.writeFile('/full', 'abc')).rejects.toThrow();
});

it('never silently fills a stalled read with zeroes', async () => {
  await disk('stalled', 'content', 0);
  await expect(fs.promises.readFile('/stalled')).rejects.toThrow();
});

it('renaming a file to itself keeps the original', async () => {
  const store = await disk('same', 'data');
  await fs.promises.rename('/same', '/same');
  expect(store.root.removeEntry).not.toHaveBeenCalled();
  expect(store.data()).toBe('data');
});

it('releases a stream destroyed while its file is opening', async () => {
  const store = await disk('cancelled', 'audio');
  const read = vi.spyOn(store.handle, 'read');
  const stream = fs.createReadStream('/cancelled');
  stream.read(1);
  stream.destroy();
  await new Promise(resolve => setImmediate(resolve));
  expect(store.root.getFileHandle).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

it('preserves the original size when opening for overwrite fails', async () => {
  const store = await disk('locked', 'data');
  vi.spyOn(store.handle, 'truncate').mockImplementation(() => { throw new Error('locked'); });
  await expect(fs.promises.open('/locked', 'w')).rejects.toThrow('locked');
  expect(fs.statSync('/locked').size).toBe(4);
});
