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

it('keeps the greeting first for existing themes and round-trips configurable surfaces', async () => {
  const { importPlayerCustomJson, exportPlayerCustomJson, DEFAULT_PLAYER_CUSTOM } = await import('../src/lib/player-custom.ts');
  const old = importPlayerCustomJson(JSON.stringify({ version: 1, home: { order: ['liked', 'recent'], hidden: ['featured'] } }));
  expect(old.home.order.slice(0, 3)).toEqual(['greeting', 'liked', 'recent']);
  expect(old.home.hidden).toEqual(['featured', 'waveShortcut']);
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
  expect(changed.sidebar).toEqual({ order: ['playlists', 'primary', 'library'], hidden: [], hiddenItems: ['stats'] });
  expect(changed.dock).toMatchObject({ showMixControls: false, showNextPreview: false, showVolume: true });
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

it('upgrades a V1 profile while keeping its blocks, CSS and visibility', async () => {
  const { importPlayerCustomJson, exportPlayerCustomJson } = await import('../src/lib/player-custom.ts');
  const config = importPlayerCustomJson(JSON.stringify({ version: 1, preset: 'warm-analog',
    layout: { controlsOrder: ['custom-note', 'meta'], hiddenBlocks: ['custom-note'] },
    blocks: [{ id: 'custom-note', area: 'player', title: 'Note', text: 'Keep me' }], customCss: '.app { color: lime; }' }));
  expect(config.version).toBe(2);
  expect(config.layout.controlsOrder.slice(0, 2)).toEqual(['custom-note', 'meta']);
  expect(config.layout.hiddenBlocks).toEqual(['custom-note']);
  expect(config.layout.backdropStyle).toBe('cover');
  expect(config.sidebar.order).toEqual(['primary', 'library', 'playlists']);
  expect(config.dock.order).toEqual(['track', 'playback', 'tools']);
  expect(config.cssEnabled).toBe(true);
  expect(config.customCss).toContain('lime');
  expect(importPlayerCustomJson(exportPlayerCustomJson(config))).toEqual(config);
  expect(() => importPlayerCustomJson('{"version":3}')).toThrow('Unsupported');
});

it('restores built-ins, deduplicates order and removes cross-area or deleted references', async () => {
  const { importPlayerCustomJson, setBlockPlacement, getBlockPlacement, sanitizePlayerCustom } = await import('../src/lib/player-custom.ts');
  const config = importPlayerCustomJson(JSON.stringify({ version: 2,
    layout: { backdropStyle: 'spectrum', backdropReaction: 999, coverPosition: 'right' },
    sidebar: { order: ['custom-link', 'library', 'library'], hidden: ['custom-link', 'meta'] },
    dock: { order: ['tools', 'ghost'], hidden: ['playback', 'custom-link'] },
    blocks: [{ id: 'custom-link', area: 'sidebar', title: 'Link', href: '#/library' }], cssEnabled: false }));
  expect(config.layout).toMatchObject({ backdropStyle: 'spectrum', backdropReaction: 100, coverPosition: 'right' });
  expect(config.cssEnabled).toBe(false);
  expect(config.sidebar).toMatchObject({ order: ['custom-link', 'library', 'primary', 'playlists'], hidden: ['custom-link'] });
  expect(config.dock).toMatchObject({ order: ['tools', 'track', 'playback'], hidden: ['playback'] });
  expect(getBlockPlacement(setBlockPlacement(config, 'sidebar', { order: [], hidden: [] }), 'sidebar')).toEqual({ order: ['primary', 'library', 'playlists', 'custom-link'], hidden: [] });
  const removed = sanitizePlayerCustom({ ...config, blocks: [] });
  expect(removed.sidebar.order).not.toContain('custom-link');
  expect(removed.sidebar.hidden).toEqual([]);
});

it('bounds imported block sizes and removes geometry for missing or moved custom blocks', async () => {
  const { importPlayerCustomJson, exportPlayerCustomJson, sanitizePlayerCustom } = await import('../src/lib/player-custom.ts');
  const config = importPlayerCustomJson(JSON.stringify({ version: 2,
    blocks: [{ id: 'custom-note', area: 'home', title: 'Note' }], frames: {
      home: { 'custom-note': { span: 1, column: 20, height: 5000 }, missing: { span: 8 } },
      sidebar: { primary: { span: 8, column: 2, height: 120 } },
      dock: { playback: { span: 17, column: 8, height: 120 } },
    } }));
  expect(config.frames).toEqual({ home: { 'custom-note': { span: 2, column: 11, height: 1200 } },
    sidebar: { primary: { height: 120 } }, dock: { playback: { span: 17 } } });
  expect(importPlayerCustomJson(exportPlayerCustomJson(config))).toEqual(config);
  expect(sanitizePlayerCustom({ ...config, blocks: [] }).frames?.home).toBeUndefined();
});


it('preserves independent Home and Wave blocks, custom positions and legacy minimum heights', async () => {
  const { importPlayerCustomJson, exportPlayerCustomJson } = await import('../src/lib/player-custom.ts');
  const { blockFrameStyle } = await import('../src/lib/responsive-layout.ts');
  const legacy = importPlayerCustomJson(JSON.stringify({ version: 2, home: {
    order: ['greeting', 'featured', 'shortcuts', 'recent', 'liked', 'playlists', 'albums', 'forgotten', 'import'], hidden: ['featured'],
  } }));
  expect(legacy.home.order.slice(0, 3)).toEqual(['greeting', 'featured', 'waveShortcut']);
  expect(legacy.home.hidden).toEqual(['featured', 'waveShortcut']);
  expect(importPlayerCustomJson('{"home":{"hidden":{}}}').home.hidden).toEqual([]);

  const config = importPlayerCustomJson(JSON.stringify({
    home: { order: ['greeting', 'featured', 'waveShortcut'], hidden: ['featured'] },
    wave: { order: ['tuning', 'custom-note'], hidden: ['source'] },
    blocks: [{ id: 'custom-note', area: 'wave', title: 'Note' }],
    frames: { home: { featured: { height: 240 } }, wave: { tuning: { span: 12, row: 3, column: 1, height: 240, fixedHeight: true } } },
  }));
  expect(config.home.hidden).toEqual(['featured']);
  expect(config.wave.order.slice(0, 2)).toEqual(['tuning', 'custom-note']);
  expect(config.wave.hidden).toEqual(['source']);
  expect(config.frames?.wave?.tuning).toMatchObject({ span: 12, row: 3, column: 1, fixedHeight: true });
  expect(blockFrameStyle(config.frames?.wave?.tuning)).toHaveProperty('--layout-height', '240px');
  expect(blockFrameStyle(config.frames?.home?.featured)).toHaveProperty('--layout-min-height', '240px');
  expect(importPlayerCustomJson(exportPlayerCustomJson(config))).toEqual(config);
});

it('places blocks side by side and moves conflicting cells without overlap', async () => {
  const { resolveBlockGrid } = await import('../src/lib/responsive-layout.ts');
  const home = resolveBlockGrid('home', ['greeting', 'featured', 'waveShortcut', 'recent']);
  expect(home.featured).toEqual({ span: 8, row: 2, column: 1 });
  expect(home.waveShortcut).toEqual({ span: 4, row: 2, column: 9 });
  const wave = resolveBlockGrid('wave', ['onAir', 'source', 'tuning', 'upNext', 'about'], {
    onAir: { row: 1, column: 1, span: 12 }, source: { row: 1, column: 1, span: 5 },
  });
  expect(wave.onAir).toMatchObject({ span: 12, row: 1, column: 1 });
  expect(wave.source).toMatchObject({ row: 2, column: 1 });
  expect(wave.tuning).toMatchObject({ row: 2, column: 6 });
  expect(wave.upNext?.row).toBe(3);
  expect(wave.about?.row).toBe(4);
});
