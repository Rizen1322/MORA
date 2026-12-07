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
