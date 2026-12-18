import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProviderInfo, SpotifyStatus } from '../src/lib/api.ts';

const h = vi.hoisted(() => ({
  app: { player: { context: { type: 'wave' } }, providers: [] as ProviderInfo[] },
  saveSelection: vi.fn(),
  spotifyStatus: vi.fn<() => Promise<SpotifyStatus>>(),
}));
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla');
  return { create: <T>(initialize: () => T) => {
    const store = createStore(initialize);
    return Object.assign((select: (state: T) => unknown) => select(store.getState()), store);
  } };
});
vi.mock('../src/lib/desktop.ts', () => ({ desktop: { openSpotifyUrl: vi.fn() } }));
vi.mock('../src/lib/api.ts', () => ({ api: { spotifyStatus: h.spotifyStatus } }));
vi.mock('../src/store/app.ts', () => ({ useApp: (select: (state: typeof h.app) => unknown) => select(h.app) }));

import { clearSpotifyConnection, refreshSpotifyConnection, useSpotifyConnection } from '../src/lib/spotify-connection.ts';
import { useWaveSource } from '../src/lib/wave-source.ts';

const spotifyStatus = { connected: true, error: null, pending: false, clientId: '', redirect: '' };
const yandex = { id: 'yandex', status: 'connected', hasSecret: true } as ProviderInfo;

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: h.saveSelection });
  h.app.player.context.type = 'wave';
  h.app.providers = [];
  h.spotifyStatus.mockReset();
  useSpotifyConnection.setState({ status: undefined, error: undefined });
  useWaveSource()[1]('own');
  h.saveSelection.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

it('shows a restored artist station over an old source preference until the user switches', () => {
  const previous = h.app.player.context;
  h.app.providers = [yandex];
  h.app.player.context = { type: 'yandex-wave', ...{ id: 'artist:42', label: 'В стиле: DVRST' } };
  expect(useWaveSource()[0]).toBe('yandex');
  useWaveSource()[1]('online');
  expect(useWaveSource()[0]).toBe('online');
  h.app.player.context = previous;
});

it('falls back to the library while the saved Spotify source is unavailable and restores it after sign-in', async () => {
  useWaveSource()[1]('spotify');
  expect(useWaveSource()[0]).toBe('own');

  h.spotifyStatus.mockResolvedValue(spotifyStatus);
  await refreshSpotifyConnection();
  expect(useWaveSource()[0]).toBe('spotify');

  clearSpotifyConnection();
  expect(useWaveSource()[0]).toBe('own');
  expect(h.saveSelection).toHaveBeenCalledExactlyOnceWith('mora.wave.source', 'spotify');
});

it('falls back when the selected and active Yandex source loses its connection', () => {
  useWaveSource()[1]('yandex');
  h.app.player.context.type = 'yandex-wave';
  h.app.providers = [yandex];
  expect(useWaveSource()[0]).toBe('yandex');

  h.app.providers = [{ ...yandex, status: 'error' }];
  expect(useWaveSource()[0]).toBe('own');
  h.app.providers = [yandex];
  expect(useWaveSource()[0]).toBe('yandex');
  expect(h.saveSelection).toHaveBeenCalledExactlyOnceWith('mora.wave.source', 'yandex');
});

it('ignores a Spotify status response that started before disconnect', async () => {
  let respond!: (status: SpotifyStatus) => void;
  h.spotifyStatus.mockReturnValue(new Promise(resolve => { respond = resolve; }));
  const pendingRequest = refreshSpotifyConnection();

  clearSpotifyConnection();
  respond(spotifyStatus);
  await pendingRequest;

  expect(useSpotifyConnection.getState().status?.connected).not.toBe(true);
});
