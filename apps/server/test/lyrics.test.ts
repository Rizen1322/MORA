import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findLyrics, lyricsFromText, parseLrc, parseWhisperLyrics, sanitizeLyrics } from '../src/lyrics.ts';
import { registerLyricsRoutes } from '../src/routes/lyrics.ts';
import type { Services } from '../src/app.ts';

vi.mock('../src/db.ts', () => ({ kvGet: () => 0, kvSet: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());
const query = { title: 'Song', artist: 'Artist', duration: 180 };
const row = { trackName: 'Song', artistName: 'Artist', duration: 180, syncedLyrics: '[00:01.00]First line' };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

describe('local word-timed lyrics', () => {
  const transcript = { version: 'whisper-words-1', words: [
    { start: 1, end: 1.3, word: ' Hello' }, { start: 1.35, end: 1.7, word: ' world.' },
  ], lines: [{ start: 1, end: 1.7, text: 'Hello world.' }] };

  it('keeps actual local Whisper word edges and text', () => {
    expect(parseWhisperLyrics(transcript, 10)).toEqual([{ t: 1, text: 'Hello world.', words: [
      { t: 1, end: 1.3, text: ' Hello' }, { t: 1.35, end: 1.7, text: ' world.' },
    ] }]);
  });

  it('rejects missing, malformed, or out-of-track timestamps', () => {
    expect(parseWhisperLyrics({ ...transcript, version: 'unknown' }, 10)).toBeNull();
    expect(parseWhisperLyrics({ ...transcript, words: [{ start: 1, end: 12, word: ' bad' }] }, 10)).toBeNull();
    expect(parseWhisperLyrics({ ...transcript, words: [{ start: 2, end: 3, word: 'later' }, transcript.words[0]] }, 10)).toBeNull();
  });

  it('keeps enhanced LRC word edges across a pause', () => {
    expect(parseLrc('[00:01.000]<00:01.050>Hello<00:01.300><00:01.500> world<00:01.900>')).toEqual([
      { t: 1, text: 'Hello world', words: [{ t: 1.05, end: 1.3, text: 'Hello' }, { t: 1.5, end: 1.9, text: ' world' }] },
    ]);
  });
});

describe('lyrics first-load recovery', () => {
  it('bounds retries and fallback lookups by one total deadline',async()=>{
    vi.useFakeTimers();
    const timeout=vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>{
      const c=new AbortController();if(ms===12000)setTimeout(()=>c.abort(new DOMException('Timeout','TimeoutError')),ms);return c.signal;
    });
    const fetcher=vi.fn((_url:unknown,init?:RequestInit)=>new Promise<Response>((_resolve,reject)=>init?.signal?.addEventListener('abort',()=>reject(init.signal!.reason),{once:true})))
      .mockResolvedValueOnce(json({},404));
    vi.stubGlobal('fetch',fetcher);
    try{
      const result=findLyrics(query).then(()=>null,error=>error);
      await vi.advanceTimersByTimeAsync(12000);expect((await result).name).toBe('TimeoutError');
      expect(fetcher).toHaveBeenCalledTimes(2);
    }finally{timeout.mockRestore();vi.useRealTimers();}
  });
  it('recovers from a cold connection without asking the listener to retry', async () => {
    const exact = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(json(row));
    const fetcher = vi.fn((url: URL) => url.pathname === '/api/get' ? exact() : Promise.resolve(json([], 404)));
    vi.stubGlobal('fetch', fetcher);
    expect((await findLyrics(query)).status).toBe('synced');
    expect(exact).toHaveBeenCalledTimes(2);
  });

  it('retries temporary service errors', async () => {
    const exact = vi.fn().mockResolvedValueOnce(json({}, 503)).mockResolvedValueOnce(json(row));
    const fetcher = vi.fn((url: URL) => url.pathname === '/api/get' ? exact() : Promise.resolve(json([], 404)));
    vi.stubGlobal('fetch', fetcher);
    expect((await findLyrics(query)).lines[0].text).toBe('First line');
    expect(exact).toHaveBeenCalledTimes(2);
  });

  it('uses search when the exact lookup remains unavailable', async () => {
    const fetcher = vi.fn(async (url: URL) => url.pathname === '/api/search' ? json([row]) : json({}, 503));
    vi.stubGlobal('fetch', fetcher);
    expect((await findLyrics(query)).status).toBe('synced');
    expect(fetcher.mock.calls.map(([url]) => url.pathname)).toContain('/api/search');
  });

  it('prefers NetEase word timing and rejects a different-length recording', async () => {
    const fetcher = vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      if (url.pathname === '/api/get') return json(row);
      if (url.pathname === '/api/cloudsearch/pc') return json({ result: { songs: [
        { id: 8, name: 'Song', ar: [{ name: 'Artist' }], dt: 199000 },
        { id: 7, name: 'Song', ar: [{ name: 'Artist' }], dt: 180000 },
      ] } });
      if (url.pathname === '/api/song/lyric/v1' && url.searchParams.get('id') === '7') return json({
        yrc: { lyric: '[1000,800](1050,250,0)First (1400,300,0)line\n[4000,800](4000,700,0)Second' },
      });
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetcher);
    const result = await findLyrics(query);
    expect(result.source).toBe('netease');
    expect(result.lines[0]).toEqual({ t: 1, text: 'First line', words: [
      { t: 1.05, end: 1.3, text: 'First ' }, { t: 1.4, end: 1.7, text: 'line' },
    ] });
    expect(fetcher.mock.calls.some(([url]) => new URL(url).searchParams.get('id') === '8')).toBe(false);
  });

  it('does not turn a failed lookup into a cacheable missing text', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: URL | string) => new URL(url).pathname === '/api/get' ? json({}, 503) : json({}, 404)));
    await expect(findLyrics(query)).rejects.toThrow('503');
  });

  it('does not retry an explicitly cancelled request', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(async () => { controller.abort(); throw new TypeError('cancelled'); });
    vi.stubGlobal('fetch', fetcher);
    await expect(findLyrics(query, controller.signal)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('shares a simultaneous sidebar/full-screen lookup and cache write', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mora-lyrics-'));
    const app = Fastify();
    const fetcher = vi.fn(async (url: URL) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return url.pathname === '/api/get' ? json(row) : json({}, 404);
    });
    vi.stubGlobal('fetch', fetcher);
    registerLyricsRoutes(app, { cfg: { dataDir: dir }, db: {}, stems: { wordLyrics: () => null }, lib: {
      get: () => query, media: () => ({ id: 'recording', content_hash: 'same-recording', duration: 180 }), sources: () => [],
    } } as unknown as Services);
    try {
      const replies = await Promise.all([app.inject('/api/tracks/one/lyrics'), app.inject('/api/tracks/two/lyrics')]);
      expect(replies.map((r) => r.statusCode)).toEqual([200, 200]);
      expect(replies.map((r) => r.json().status)).toEqual(['synced', 'synced']);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect((await app.inject('/api/tracks/one/lyrics')).json().status).toBe('synced');
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { await app.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('returns existing local word timing alongside synced lyrics without starting Whisper', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mora-lyrics-'));
    const app = Fastify();
    registerLyricsRoutes(app, { cfg: { dataDir: dir }, db: {}, stems: { wordLyrics: () => [{ t: 1, text: 'Hello world.', words: [
      { t: 1, end: 1.3, text: ' Hello' }, { t: 1.35, end: 1.7, text: ' world.' },
    ] }] }, lib: {
      get: () => query, media: () => ({ id: 'recording', content_hash: 'same-recording', duration: 180 }), sources: () => [],
    } } as unknown as Services);
    const offline=vi.fn(async()=>{throw new TypeError('offline');});
    vi.stubGlobal('fetch',offline);
    try {
      const reply = await app.inject('/api/tracks/one/lyrics');
      expect(reply.statusCode).toBe(200);expect(offline).not.toHaveBeenCalled();
      expect(reply.json().wordLines[0].words[1]).toEqual({ t: 1.35, end: 1.7, text: ' world.' });
    } finally { await app.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('strips NetEase JSON credit lines from plain, LRC, and cached lyrics', () => {
    const jsonCredit1 = '{"t":-1,"c":[{"tx":"作词: "},{"tx":"Rejoice Zandile Mazithulela"}]}';
    const jsonCredit2 = '{"t":-1,"c":[{"tx":"作曲: "},{"tx":"Rejoice Zandile Mazithulela"}]}';
    expect(lyricsFromText(`${jsonCredit1}\n${jsonCredit2}`, 'netease').status).toBe('none');
    const mixed = lyricsFromText(`[00:00.00]${jsonCredit1}\n[00:12.50]Real lyric line\n${jsonCredit2}`, 'netease');
    expect(mixed.status).toBe('synced');
    expect(mixed.lines).toEqual([{ t: 12.5, text: 'Real lyric line' }]);
    expect(mixed.plain).toBe('Real lyric line');
    const cleaned = sanitizeLyrics({
      status: 'plain',
      lines: [],
      plain: `${jsonCredit1}\nReal plain line\n${jsonCredit2}`,
      source: 'netease',
    });
    expect(cleaned.status).toBe('plain');
    expect(cleaned.plain).toBe('Real plain line');
  });
});
