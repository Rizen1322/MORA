import { afterEach, describe, expect, it, vi } from 'vitest';
import { clipStart, clipWav, fetchClip, postcardFile, trackLink } from '../src/lib/music-postcard.ts';

describe('music postcard', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the selection inside the song', () => {
    expect(clipStart(8, 3)).toBe(0);
    expect(clipStart(180, 177)).toBe(165);
    expect(clipStart(180, 40.2)).toBe(40.2);
    expect(clipStart(180, -5)).toBe(0);
  });

  it('creates a short stereo WAV with both cuts softened', async () => {
    const samples = new Int16Array(44100 * 2).fill(-1000);
    const data = await clipWav(samples.buffer).arrayBuffer();
    const view = new DataView(data);
    expect(new TextDecoder().decode(data.slice(0, 4))).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(data.byteLength - 8);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint32(24, true)).toBe(44100);
    expect(view.getUint32(40, true)).toBe(samples.byteLength);
    expect(view.getInt16(44, true)).toBe(0);
    expect(view.getInt16(4444, true)).toBe(-1000);
    expect(view.getInt16(data.byteLength - 2, true)).toBe(0);
    expect(() => clipWav(new ArrayBuffer(3))).toThrow();
  });

  it('requests exactly 15 seconds and only accepts a shorter response at EOF', async () => {
    const headers = { 'X-PCM-Format': 's16le', 'X-Complete': '0' };
    const fetch = vi.fn(async () => new Response(new ArrayBuffer(400), { headers }));
    vi.stubGlobal('fetch', fetch);
    const { signal } = new AbortController();
    await expect(fetchClip('a/b', 2, signal)).rejects.toThrow('Incomplete');
    expect(fetch).toHaveBeenCalledWith('/api/tracks/a%2Fb/pcm?sr=44100&start=88200&frames=661500&format=s16le', { signal });
    headers['X-Complete'] = '1';
    expect((await fetchClip('a', 0, signal)).size).toBe(444);
  });

  it('keeps exported media offline and strips private link parameters', () => {
    expect(trackLink('file:///C:/song.wav')).toBeNull();
    expect(trackLink('https://youtube.com.example.org/watch?v=abc12345678')).toBeNull();
    expect(trackLink('https://music.youtube.com/watch?v=abc12345678&user=test')).toBe('https://www.youtube.com/watch?v=abc12345678');
    const html = postcardFile('<article>&lt;script&gt;</article>', '', 'data:audio/wav;base64,AAAA', 'https://music.yandex.ru/album/2/track/1?secret=yes', false);
    expect(html).toContain('media-src data:');
    expect(html).toContain('href="https://music.yandex.ru/album/2/track/1"');
    expect(html).not.toMatch(/secret|<script|autoplay/);
    expect(() => postcardFile('', '', 'javascript:alert(1)', null, true)).toThrow();
  });
});
