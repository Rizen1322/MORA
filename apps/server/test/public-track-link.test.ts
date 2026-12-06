import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { PublicMusic } from '../src/public/provider.ts';
import type { YtDlp } from '../src/public/ytdlp.ts';
import { registerSearchRoutes } from '../src/routes/search.ts';

it('resolves a SoundCloud permalink through the existing metadata resolver without downloading audio', async () => {
  const metadata = vi.fn(async () => ({ id: '123456', title: 'Track', uploader: 'Artist', duration: 180, url: 'https://cdn.example/stream' }));
  const publicMusic = new PublicMusic({} as never, {} as never, {} as never, {} as never, { metadata } as unknown as YtDlp);
  const known = vi.spyOn(publicMusic, 'known').mockReturnValue(new Map());
  const app = Fastify();
  registerSearchRoutes(app, { publicMusic } as never);
  const resolve = (url: string) => app.inject({ method: 'POST', url: '/api/public/resolve-link', payload: { url } });
  try {
    for (const url of ['https://soundcloud.com/artist/sets/playlist', 'https://soundcloud.com@other.example/artist/song']) {
      expect((await resolve(url)).statusCode).toBe(404);
    }
    expect(metadata).not.toHaveBeenCalled();
    const response = await resolve('https://m.soundcloud.com/artist/song?utm_source=share');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ audioProvider: 'soundcloud', externalId: '123456', title: 'Track', libraryTrackId: null });
    expect(metadata).toHaveBeenCalledOnce();
    expect(metadata).toHaveBeenCalledWith('https://soundcloud.com/artist/song');
    expect(known).toHaveBeenCalledWith('soundcloud', ['123456']);
  } finally { await app.close(); }
});
