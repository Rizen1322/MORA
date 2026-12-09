import { afterEach, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({ getAppearance: vi.fn(), saveAppearance: vi.fn() }));
vi.mock('../src/lib/desktop.ts', () => ({ desktop: bridge }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.resetModules();
});

it('retries an unsynced CSS edit on launch instead of restoring the older profile copy', async () => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const first = await import('../src/lib/player-custom.ts');
  bridge.getAppearance.mockResolvedValue(first.getPlayerCustom());
  bridge.saveAppearance.mockRejectedValueOnce(new Error('backend stopped'));
  const customCss = '.app { color: lime; }';
  first.savePlayerCustom({ ...first.getPlayerCustom(), customCss });
  await first.flushDesktopAppearance();

  vi.resetModules();
  const restored = await import('../src/lib/player-custom.ts');
  await restored.restoreDesktopAppearance();
  await restored.flushDesktopAppearance();
  expect(restored.getPlayerCustom().customCss).toBe(customCss);
  expect(bridge.getAppearance).not.toHaveBeenCalled();
  expect(bridge.saveAppearance).toHaveBeenLastCalledWith(expect.objectContaining({ customCss }));
  expect(values.has('mora.playerCustom.v1.pending')).toBe(false);
});

it('keeps the greeting first for existing themes and round-trips the three configurable surfaces', async () => {
  const { importPlayerCustomJson, exportPlayerCustomJson, DEFAULT_PLAYER_CUSTOM } = await import('../src/lib/player-custom.ts');
  const old = importPlayerCustomJson(JSON.stringify({ version: 1, home: { order: ['liked', 'recent'], hidden: ['featured'] } }));
  expect(old.home.order.slice(0, 3)).toEqual(['greeting', 'liked', 'recent']);
  expect(old.home.hidden).toEqual(['featured']);
  expect(old.sidebar).toEqual(DEFAULT_PLAYER_CUSTOM.sidebar);
  expect(old.dock).toEqual(DEFAULT_PLAYER_CUSTOM.dock);

  const changed = importPlayerCustomJson(JSON.stringify({
    home: { order: ['recent', 'greeting'], hidden: ['greeting'], accent: '#FF7A17', fontFamily: 'serif' },
    layout: { accent: '#3456ff', hiddenBlocks: ['automix'], fontFamily: 'mono' },
    sidebar: { order: ['playlists', 'playlists', 'unknown'], hidden: ['stats', 'home', 'settings'] },
    dock: { showMixControls: false, showNextPreview: false, showVolume: 'invalid' },
  }));
  expect(changed.home.order.slice(0, 2)).toEqual(['recent', 'greeting']);
  expect(changed.home).toMatchObject({ hidden: ['greeting'], accent: '#ff7a17', fontFamily: 'serif' });
  expect(changed.layout).toMatchObject({ accent: '#3456ff', hiddenBlocks: ['automix'], fontFamily: 'mono' });
  expect(changed.sidebar).toEqual({ order: ['playlists', 'listen', 'collection'], hidden: ['stats'] });
  expect(changed.dock).toEqual({ showMixControls: false, showNextPreview: false, showVolume: true });
  expect(importPlayerCustomJson(exportPlayerCustomJson(changed))).toEqual(changed);
});

it('round-trips the four full-player backgrounds and falls back for unknown styles', async () => {
  const { importPlayerCustomJson, exportPlayerCustomJson } = await import('../src/lib/player-custom.ts');
  for (const style of ['gradient-ascii', 'neon-glyphs', 'pattern-waves', 'micro-slats']) {
    const config = importPlayerCustomJson(JSON.stringify({ layout: { backdropStyle: style } }));
    expect(config.layout.backdropStyle).toBe(style);
    expect(importPlayerCustomJson(exportPlayerCustomJson(config)).layout.backdropStyle).toBe(style);
  }
  expect(importPlayerCustomJson(JSON.stringify({ layout: { backdropStyle: 'unavailable' } })).layout.backdropStyle).toBe('shader');
});
