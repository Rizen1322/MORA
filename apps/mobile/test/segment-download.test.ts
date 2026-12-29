import { beforeEach, expect, it, vi } from 'vitest';
import { YtDlp } from '../src/worker/replace/ytdlp.ts';
import { setTimeout as delay } from '../src/worker/shims/timers-promises.ts';

const { search, fetch, file, save } = vi.hoisted(() => ({
  search: vi.fn(), fetch: vi.fn(), save: vi.fn(), file: { write: vi.fn(), sync: vi.fn(), close: vi.fn() },
}));
vi.mock('youtubei.js/web', () => ({ Platform: { shim: {} }, Innertube: { create: async () => ({ search }) } }));
vi.mock('orig-ytdlp', () => import('../../server/src/public/ytdlp.ts'));
vi.mock('orig-soundcloud', () => ({ parseSoundCloudSearch: vi.fn() }));
vi.mock('../src/worker/rpc.ts', () => ({ outboundFetch: fetch }));
vi.mock('../src/worker/opfs-fs.ts', () => ({
  promises: { mkdir: vi.fn(), open: async () => file, writeFile: save, rename: vi.fn(), stat: async () => ({ size: 8192 }) },
}));

const resolver = () => new YtDlp({ concurrency: 1, bin: null, jsRuntime: null, runtimeIsElectron: false, ffmpegDir: null, cacheDir: '/' });
const url = 'https://api.soundcloud.com/tracks/1';
function playlist(body: string, segment: (name: string, signal?: AbortSignal) => Promise<Response>) {
  fetch.mockImplementation(async (u: string, init: RequestInit) => {
    const { pathname, host } = new URL(u);
    if (host === 'soundcloud.com') return new Response('<script src="https://a-v2.sndcdn.com/assets/test.js">');
    if (host === 'a-v2.sndcdn.com') return new Response('client_id="00000000000000000000"');
    if (pathname === '/tracks/1') return Response.json({ id: 1, media: { transcodings: [
      { url: '/stream', format: { protocol: 'hls', mime_type: 'audio/mpeg' } },
    ] } });
    if (pathname === '/stream') return Response.json({ url: 'https://media.test/list' });
    if (pathname === '/list') return new Response('#EXTM3U\n' + body);
    return segment(pathname.slice(1), init.signal ?? undefined);
  });
}
beforeEach(() => { vi.clearAllMocks(); });

it('releases the retry listener when a delay completes normally', async () => {
  const { signal } = new AbortController();
  const remove = vi.spyOn(signal, 'removeEventListener');
  await delay(1, undefined, { signal });
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
});

it('rejects a cancelled queued search before the busy slot frees and never starts it', async () => {
  const api = resolver(), gate = Promise.withResolvers<object>(), abort = new AbortController();
  search.mockReturnValueOnce(gate.promise).mockResolvedValue({});
  const first = api.search('ytsearch', 'busy', 1);
  const queued = api.search('ytsearch', 'cancel', 1, abort.signal).then(() => 'ran', () => 'cancelled');
  abort.abort();
  const state = await Promise.race([queued, new Promise(r => setTimeout(() => r('pending'), 0))]);
  gate.resolve({});
  await Promise.all([first, queued]);
  expect([state, search.mock.calls.length]).toEqual(['cancelled', 1]);
});

it('releases the slot immediately when the caller cancels during a retry delay', async () => {
  const abort = new AbortController();
  const segment = vi.fn(async () => new Response(null, { status: 503 }));
  playlist('a', segment);
  vi.useFakeTimers();
  try {
    const result = resolver().download(url, '/', { priority: 0, signal: abort.signal }).catch(e => e.name);
    await vi.advanceTimersByTimeAsync(1);
    expect(segment).toHaveBeenCalledOnce();
    abort.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(file.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(await result).toBe('AbortError');
    expect(segment).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it('stops neighbouring segments before closing a failed progressive file', async () => {
  const slow = Promise.withResolvers<Response>();
  let sibling: AbortSignal | undefined;
  playlist('slow\nbig', async (name, signal) => {
    if (name === 'big') return new Response(new Uint8Array(1048577));
    sibling = signal;
    signal?.addEventListener('abort', () => slow.reject(signal.reason), { once: true });
    return slow.promise;
  });
  const progress = vi.fn();
  await expect(resolver().download(url, '/', { priority: 0, maxMb: 1, onProgress: progress })).rejects.toMatchObject({ kind: 'too-large' });
  slow.resolve(new Response(new Uint8Array(4096)));
  await new Promise(r => setTimeout(r, 0));
  expect(file.close).toHaveBeenCalledOnce();
  expect([sibling?.aborted, progress.mock.calls.length, file.write.mock.calls.length]).toEqual([true, 0, 0]);
});

it('counts fragmented MP4 initialization data toward the download limit', async () => {
  playlist('#EXT-X-MAP:URI="init"\na', async name => new Response(new Uint8Array(name === 'init' ? 4096 : 1048576)));
  await expect(resolver().download(url, '/', { priority: 0, maxMb: 1 })).rejects.toMatchObject({ kind: 'too-large' });
  expect(save).not.toHaveBeenCalled();
});

it('prepends the init segment exactly once to a complete fragmented recording', async () => {
  playlist('#EXT-X-MAP:URI="init"\na\nb', async name => new Response(new Uint8Array(2048).fill({ init: 3, a: 4, b: 5 }[name])));
  await resolver().download(url, '/', { priority: 0 });
  const bytes = save.mock.calls[0][1] as Uint8Array;
  expect([bytes.length, bytes[0], bytes[2048], bytes[4096]]).toEqual([6144, 3, 4, 5]);
  expect(file.write).not.toHaveBeenCalled();
});

it('keeps only one window ahead of the first unwritten progressive segment', async () => {
  const slow = Promise.withResolvers<Response>(), full = Promise.withResolvers<void>();
  const ids = Array.from({ length: 24 }, (_, i) => i + 1);
  const segment = vi.fn(async (name: string) => {
    if (name === '1') return slow.promise;
    if (name === '4') full.resolve();
    return new Response(new Uint8Array(4096).fill(Number(name)));
  });
  playlist(ids.join('\n'), segment);
  const result = resolver().download(url, '/', { priority: 0 });
  await full.promise;
  await new Promise(r => setTimeout(r, 0));
  const pending = segment.mock.calls.length;
  slow.resolve(new Response(new Uint8Array(4096).fill(1)));
  await result;
  expect(file.write.mock.calls.map(([bytes]) => bytes[0])).toEqual(ids);
  expect(pending).toBe(4);
});

it('preserves order for progressive segments and accepts a fractional MB limit', async () => {
  const first = Promise.withResolvers<Response>();
  playlist('a\nb', async name => {
    if (name === 'a') return first.promise;
    setTimeout(() => first.resolve(new Response(new Uint8Array(4096).fill(1))), 0);
    return new Response(new Uint8Array(4096).fill(2));
  });
  await resolver().download(url, '/', { priority: 0, maxMb: 0.5 });
  expect(file.write.mock.calls.map(([bytes]) => bytes[0])).toEqual([1, 2]);
  expect(file.sync).toHaveBeenCalledOnce();
  expect(file.close).toHaveBeenCalledOnce();
});
