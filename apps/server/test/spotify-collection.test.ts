import { afterEach, expect, it, vi } from 'vitest';
import { fetchCollection } from '../src/public/collections.ts';
import type { YtDlp } from '../src/public/ytdlp.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const read = () => fetchCollection('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M', {} as YtDlp);

function mockPlaylist() {
  const entity = { trackList: Array.from({ length: 50 }, (_, i) => ({ title: String(i) })) };
  const state = { data: { entity }, settings: { session: { accessToken: 'test' } } };
  const data = JSON.stringify({ props: { pageProps: { state } } });
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(`<script id="__NEXT_DATA__">${data}</script>`))
    .mockImplementation(async () => new Response(null, { status: 400 }));
  vi.stubGlobal('fetch', request);
  return request;
}

it('keeps an embed with unknown playlist size eligible for retry', async () => {
  mockPlaylist();
  const result = await read();
  expect(result).toMatchObject({ complete: false, total: null });
  expect(result.items).toHaveLength(50);
});

it('keeps the larger page and the reported total after a later page fails', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ itemV2: { data: { name: String(i) } } }));
  mockPlaylist().mockResolvedValueOnce(Response.json({ data: { playlistV2: { content: { items, totalCount: 175 } } } }));
  const result = await read();
  expect(result).toMatchObject({ complete: false, total: 175 });
  expect(result.items).toHaveLength(100);
});
