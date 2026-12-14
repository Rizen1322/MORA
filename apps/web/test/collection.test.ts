import { expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Track } from '../src/lib/api.ts';

vi.mock('../src/audio/controller.ts', () => ({
  PlayerController: class { state = {}; subscribe() {} },
}));
vi.mock('../src/components/SleeveScene.tsx', () => ({ SleeveScene: () => null }));
vi.mock('../src/components/ListenRoomProvider.tsx', () => ({ useOptionalListenRoom: () => null }));

it('shows favorites and playlists first, keeps existing pins and only adds new pins on request', async () => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (id: string) => values.get(id), setItem: (id: string, value: string) => values.set(id, value) });
  vi.stubGlobal('location', { hash: '#/library' });
  try {
    const { useApp } = await import('../src/store/app.ts');
    const { api } = await import('../src/lib/api.ts');
    const { LibraryPage } = await import('../src/pages/Library.tsx');
    const playlists = [{ id: 'existing', name: 'Road', count: 2, coverUrl: null }];
    vi.spyOn(api, 'playlists').mockImplementation(async () => ({ playlists: [...playlists] }) as Awaited<ReturnType<typeof api.playlists>>);
    await useApp.getState().loadPlaylists();
    playlists.push({ id: 'new', name: 'Night', count: 1, coverUrl: null });
    await useApp.getState().loadPlaylists();
    expect(useApp.getState().sidebarPlaylistIds).toEqual(['existing']);
    const tracks = [0, 1].map(reaction => ({ id: String(reaction), sourceKind: 'remote', reaction, analysis: {}, addedAt: 1, duration: 60 } as Track));
    useApp.setState({ tracks: new Map(tracks.map(track => [track.id, track])), order: ['0','1'], loaded: true });
    // Zustand uses the initial snapshot for server rendering.
    Object.assign(useApp.getInitialState(), useApp.getState());
    const html = renderToStaticMarkup(createElement(LibraryPage));
    expect(html).toContain('#/liked');
    expect(html).toContain('#/playlist/new');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-pressed="true"');
    useApp.getState().togglePlaylistPin('existing');
    useApp.getState().togglePlaylistPin('new');
    expect(JSON.parse(values.get('mora.sidebarPlaylistIds')!)).toEqual(['new']);
    location.hash = '#/library/genres';
    const genres = renderToStaticMarkup(createElement(LibraryPage));
    expect(genres).toContain('1 трек');
    expect(genres).not.toContain('2 трека');
  } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); }
});
