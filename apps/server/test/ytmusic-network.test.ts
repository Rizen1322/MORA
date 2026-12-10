import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.useRealTimers(); vi.resetModules(); });

it('radio failures do not block search, and the cooldown recovers', async () => {
  vi.useFakeTimers();
  const { setYtmTransport, searchYtm, radioYtm } = await import('../src/public/ytmusic.ts');
  const fetcher = vi.fn(async (url: unknown) => new Response('{}', { status: String(url).includes('/next?') ? 503 : 200 }));
  setYtmTransport(fetcher);
  for (let i = 0; i < 3; i++) await expect(radioYtm('abcdefghijk')).rejects.toThrow('503');
  await expect(searchYtm('test', 'song')).resolves.toEqual([]);
  await expect(radioYtm('abcdefghijk')).rejects.toThrow('временно');
  expect(fetcher).toHaveBeenCalledTimes(4);
  vi.advanceTimersByTime(15_001);
  await expect(radioYtm('abcdefghijk')).rejects.toThrow('503');
  expect(fetcher).toHaveBeenCalledTimes(5);
});

it('does not start an already cancelled request', async () => {
  const { setYtmTransport, searchYtm } = await import('../src/public/ytmusic.ts');
  const fetcher = vi.fn();
  setYtmTransport(fetcher);
  await expect(searchYtm('test', 'song', AbortSignal.abort())).rejects.toThrow('Отменено');
  expect(fetcher).not.toHaveBeenCalled();
});

it('cancels oversized chunked metadata as soon as the byte cap is exceeded', async () => {
  const { setYtmTransport, searchYtm } = await import('../src/public/ytmusic.ts');
  const cancel = vi.fn();
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    controller.enqueue(new Uint8Array(1 << 20));
    if (pull.mock.calls.length >= 12) controller.close();
  });
  const fetcher = vi.fn(async () => new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 })));
  setYtmTransport(fetcher);
  await expect(searchYtm('test', 'song')).rejects.toThrow('слишком большой');
  expect(pull.mock.calls.length).toBeLessThan(12);
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ maxBytes: expect.any(Number) }));
});
