import { afterEach, expect, it, vi } from 'vitest';
import fs, { initFs } from '../src/worker/opfs-fs.ts';

// Model WebKit returning only a prefix of each requested read or write.
function diskFile(name: string, initial = '', limit = 2) {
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
  return { file, handle, data: () => bytes.toString() };
}
async function disk(name: string, initial = '', limit = 2) {
  const { file, handle, data } = diskFile(name, initial, limit);
  const root = {
    async *[Symbol.asyncIterator]() { yield [name, file]; },
    getFileHandle: vi.fn(async () => file), removeEntry: vi.fn(),
  };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => root }) } });
  await initFs();
  return { root, file, handle, data };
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

it('copying a file onto itself leaves its bytes and size alone', async () => {
  const store = await disk('original', 'audio');
  await fs.promises.copyFile('/original', '/./original');
  expect(fs.statSync('/original').size).toBe(5);
  expect(store.root.getFileHandle).not.toHaveBeenCalled();
});

it('does not publish nonexistent files when storage refuses a new handle', async () => {
  const store = await disk('library', 'good');
  store.root.getFileHandle.mockRejectedValueOnce(Error('full'));
  await expect(fs.promises.open('/tmp', 'wx')).rejects.toThrow('full');
  expect(fs.existsSync('/tmp')).toBe(false);
  expect(fs.statSync('/library').size).toBe(4);
});

it('keeps the original and the recovery copy visible when replacement fails', async () => {
  const store = await disk('library.db', 'old');
  const tmp = diskFile('library.db.saving');
  store.root.getFileHandle.mockResolvedValueOnce(tmp.file);
  await fs.promises.writeFile('/library.db.saving', 'new image');
  store.root.getFileHandle.mockRejectedValueOnce(Error('read failed'));
  await expect(fs.promises.rename('/library.db.saving', '/library.db')).rejects.toThrow('read failed');
  expect(fs.statSync('/library.db').size).toBe(3);
  expect(fs.statSync('/library.db.saving').size).toBe(9);
  expect(store.data()).toBe('old');
  expect(tmp.data()).toBe('new image');
  expect(store.root.removeEntry).not.toHaveBeenCalled();
});

it('does not unlink the source path again after a successful native move', async () => {
  const store = await disk('active', 'bytes');
  Object.assign(store.file, { move: vi.fn().mockResolvedValue(undefined) });
  await fs.promises.rename('/active', '/saved');
  expect(store.root.removeEntry).not.toHaveBeenCalled();
  expect(fs.statSync('/saved').size).toBe(5);
  expect(fs.existsSync('/active')).toBe(false);
});

it('does not publish a copy if opening the source fails', async () => {
  const store = await disk('source', 'old');
  store.root.getFileHandle.mockRejectedValueOnce(Error('busy'));
  await expect(fs.promises.copyFile('/source', '/copy')).rejects.toThrow('busy');
  expect(fs.existsSync('/copy')).toBe(false);
});

it('publishes the full copy after short storage writes', async () => {
  const store = await disk('source2', 'abcdefg');
  const target = diskFile('target');
  store.root.getFileHandle.mockResolvedValueOnce(store.file).mockResolvedValueOnce(target.file);
  await fs.promises.copyFile('/source2', '/target');
  expect(fs.statSync('/target').size).toBe(7);
  expect(target.data()).toBe('abcdefg');
  expect(store.data()).toBe('abcdefg');
});

it('leaves the directory entry visible when deleting a file fails', async () => {
  const store = await disk('retained', 'keep');
  store.root.removeEntry.mockRejectedValueOnce(Error('busy'));
  await expect(fs.promises.unlink('/retained')).rejects.toThrow('busy');
  expect(fs.statSync('/retained').size).toBe(4);
});

it('keeps a newer file at the same path when an older deletion fails', async () => {
  const store = await disk('replaced', 'old');
  store.root.removeEntry.mockRejectedValueOnce(Error('busy'));
  const removing = expect(fs.promises.unlink('/replaced')).rejects.toThrow('busy');
  await fs.promises.writeFile('/replaced', 'new data');
  await removing;
  expect(fs.statSync('/replaced').size).toBe(8);
  expect(store.data()).toBe('new data');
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
