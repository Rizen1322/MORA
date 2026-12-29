import { afterEach, expect, it, vi } from 'vitest';
import { uploadFile } from '../src/lib/api.ts';

function request() {
  const xhr = {
    open: vi.fn(), setRequestHeader: vi.fn(), upload: {}, send: vi.fn(),
    abort: vi.fn((): void => { xhr.onabort?.(); }), onabort: undefined as (() => void) | undefined,
    status: 200, responseText: '', onload: undefined as (() => void) | undefined,
  };
  vi.stubGlobal('XMLHttpRequest', vi.fn(function () { return xhr; }));
  return xhr;
}

const file = new File(['test'], 'fixture.wav');
afterEach(() => { vi.unstubAllGlobals(); });

it('does not send a pre-cancelled file and rejects in-flight cancellation', async () => {
  const xhr = request();
  const before = new AbortController();
  before.abort();
  const result = uploadFile(file, undefined, before.signal);
  expect(xhr.send).not.toHaveBeenCalled();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  const current = new AbortController();
  const pending = uploadFile(file, undefined, current.signal);
  current.abort();
  expect(xhr.abort).toHaveBeenCalledOnce();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});

it('rejects invalid upload acknowledgements and detaches the cancellation handler', async () => {
  const xhr = request();
  const current = new AbortController();
  const pending = uploadFile(file, undefined, current.signal);
  xhr.responseText = '<html>offline</html>';
  xhr.onload!();
  await expect(pending).rejects.toThrow();
  current.abort();
  expect(xhr.abort).not.toHaveBeenCalled();
});

it('preserves a successful import and ignores a later abort', async () => {
  const xhr = request();
  const current = new AbortController();
  const result = uploadFile(file, undefined, current.signal);
  const response = { trackId: 'local', title: 'Fixture', duplicate: true };
  xhr.responseText = JSON.stringify(response);
  xhr.onload!();
  await expect(result).resolves.toEqual(response);
  current.abort();
  expect(xhr.abort).not.toHaveBeenCalled();
});
