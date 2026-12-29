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
    getDirectoryHandle: vi.fn(async () => ({ kind: 'directory' })),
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

it('rejects file and directory mixups before queuing any deletion', async () => {
  const store = await disk('regular', 'keep');
  await fs.promises.mkdir('/empty');
  await expect(fs.promises.rmdir('/regular')).rejects.toMatchObject({ code: 'ENOTDIR' });
  await expect(fs.promises.unlink('/empty')).rejects.toMatchObject({ code: 'EISDIR' });
  expect(() => fs.rmSync('/empty')).toThrow('EISDIR');
  expect(store.root.removeEntry).not.toHaveBeenCalled();
});

it('never upgrades a non-recursive removal to a recursive OPFS deletion', async () => {
  const store = await disk('regular2');
  await fs.promises.mkdir('/folder');
  store.root.removeEntry.mockRejectedValueOnce(new DOMException('new file', 'InvalidModificationError'));
  await expect(fs.promises.rmdir('/folder')).rejects.toThrow();
  expect(store.root.removeEntry).toHaveBeenCalledWith('folder', { recursive: false });
  expect(fs.statSync('/folder').isDirectory()).toBe(true);
});

it('allows an explicit recursive directory removal', async () => {
  const store = await disk('regular4');
  await fs.promises.mkdir('/folder');
  await fs.promises.rm('/folder', { recursive: true });
  expect(store.root.removeEntry).toHaveBeenCalledWith('folder', { recursive: true });
  expect(fs.existsSync('/folder')).toBe(false);
});

it('does not publish a rejected OPFS directory or its descendants', async () => {
  const store = await disk('refused-dir');
  store.root.getDirectoryHandle.mockRejectedValueOnce(Error('full'));
  await expect(fs.promises.mkdir('/missing/sub', { recursive: true })).rejects.toThrow('full');
  expect(fs.existsSync('/missing')).toBe(false);
  expect(await fs.promises.mkdir('/missing')).toBe('/missing');
});

it('shares a pending mkdir error and keeps the successfully created parent', async () => {
  const store = await disk('refused-child');
  const parent = { kind: 'directory', getDirectoryHandle: vi.fn().mockRejectedValue(Error('quota')) };
  store.root.getDirectoryHandle.mockResolvedValueOnce(parent);
  const mkdir = () => fs.promises.mkdir('/parent/child', { recursive: true });
  await Promise.all([expect(mkdir()).rejects.toThrow('quota'), expect(mkdir()).rejects.toThrow('quota')]);
  expect(parent.getDirectoryHandle).toHaveBeenCalledTimes(1);
  expect(fs.statSync('/parent').isDirectory()).toBe(true);
  expect(fs.existsSync('/parent/child')).toBe(false);
});

it('enforces access mode even on a shared writable OPFS handle', async () => {
  const store = await disk('mode', 'keep');
  const reader = await fs.promises.open('/mode', 'r');
  const writer = await fs.promises.open('/mode', 'r+');
  await expect(reader.write('lost')).rejects.toMatchObject({ code: 'EBADF' });
  await expect(reader.truncate()).rejects.toMatchObject({ code: 'EBADF' });
  expect(store.data()).toBe('keep');
  await writer.write('test');
  expect(await reader.readFile('utf8')).toBe('test');
  await reader.close();
  await writer.close();
  const append = await fs.promises.open('/mode', 'a');
  await expect(append.readFile()).rejects.toMatchObject({ code: 'EBADF' });
  await append.close();
});

it('cannot change a new OPFS file through a closed handle', async () => {
  const store = await disk('stale', 'old');
  const stale = await fs.promises.open('/stale', 'r+');
  await stale.close();
  await fs.promises.writeFile('/stale', 'new');
  await expect(stale.writeFile('bad')).rejects.toMatchObject({ code: 'EBADF' });
  await expect(stale.truncate()).rejects.toMatchObject({ code: 'EBADF' });
  await expect(stale.readFile()).rejects.toMatchObject({ code: 'EBADF' });
  expect(store.data()).toBe('new');
});

it('cannot change another native file when its descriptor number is reused', async () => {
  const host = { fs: { open: () => 7, write: vi.fn(() => 3), close: vi.fn(), truncate: vi.fn() } };
  vi.resetModules();
  vi.stubGlobal('moraHost', host);
  const native = await import('../src/jsc/native-fs.ts');
  const old = await native.promises.open('/old', 'r+');
  await old.close();
  const fresh = await native.promises.open('/new', 'w');
  await expect(old.write('bad')).rejects.toMatchObject({ code: 'EBADF' });
  await expect(old.truncate()).rejects.toMatchObject({ code: 'EBADF' });
  await fresh.write('new');
  await fresh.close();
  expect(host.fs.write).toHaveBeenCalledTimes(1);
  expect(host.fs.truncate).not.toHaveBeenCalled();
});

it('keeps rmdir non-recursive across the JavaScriptCore bridge', async () => {
  const host = { fs: { stat: () => ({ dir: true }), readdir: () => [], rm: vi.fn() } };
  vi.resetModules();
  vi.stubGlobal('moraHost', host);
  const native = await import('../src/jsc/native-fs.ts');
  await native.promises.rmdir('/folder');
  expect(host.fs.rm).toHaveBeenCalledWith('/folder', false, false);
});

it('rejects a move into a descendant without detaching the directory', async () => {
  await disk('regular3');
  await fs.promises.mkdir('/source');
  await expect(fs.promises.rename('/source', '/source/child')).rejects.toMatchObject({ code: 'EINVAL' });
  expect(fs.statSync('/source').isDirectory()).toBe(true);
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
