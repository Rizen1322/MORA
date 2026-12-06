import { describe, expect, it } from 'vitest';
import {
  AI_PLUGIN_PROMPT_TEMPLATE,
  exportPluginJson,
  getPluginUnsafeScripts,
  importPluginJson,
  installPlugin,
  removePlugin,
  renderPluginTemplate,
  sanitizePlugin,
  setPluginUnsafeScripts,
  STARTER_PLUGINS,
  togglePlugin,
  getPlugins,
} from '../src/lib/plugins.ts';
import { isLocalCssValue, isSafeCssVar, sanitizeScopedCss } from '../src/lib/player-custom.ts';

describe('MORA plugin system', () => {
  it('validates and sanitizes plugin JSON, stripping markdown fences', () => {
    const fenced = '```json\n' + JSON.stringify({
      id: 'My-Cool-Plugin',
      name: 'Cool Plugin',
      version: '1.2.0',
      author: 'Tester',
      description: 'Shows track BPM',
      widget: { slot: 'player', title: 'Tempo', template: '{{bpm}} BPM', href: '#/library' },
      css: '.mora-plugin-widget { color: var(--accent); }',
    }) + '\n```';

    const plugin = importPluginJson(fenced);
    expect(plugin.id).toBe('my-cool-plugin');
    expect(plugin.name).toBe('Cool Plugin');
    expect(plugin.enabled).toBe(true);
    expect(plugin.widget?.slot).toBe('player');
    expect(plugin.widget?.href).toBe('#/library');
  });

  it('rejects invalid plugin IDs and unsafe widget hrefs', () => {
    expect(() => sanitizePlugin({ id: '../bad', name: 'Bad' })).toThrow();
    expect(() => sanitizePlugin({ id: 'a', name: 'Too Short' })).toThrow();
    expect(() => sanitizePlugin({ id: 'valid-id', name: '   ' })).toThrow();

    const unsafeLink = sanitizePlugin({
      id: 'safe-id',
      name: 'Safe Name',
      widget: { slot: 'home', title: 'Link', template: 'hi', href: 'https://evil.example' },
    });
    expect(unsafeLink.widget?.href).toBeUndefined();
  });

  it('interpolates widget template tokens safely', () => {
    const out = renderPluginTemplate('{{title}} — {{artist}} ({{bpm}} BPM · {{unknown}})', {
      title: 'Midnight',
      artist: 'MORA',
      bpm: '124',
    });
    expect(out).toBe('Midnight — MORA (124 BPM · —)');
  });

  it('installs, toggles, exports, and removes plugins cleanly', () => {
    const starter = STARTER_PLUGINS[0];
    const installed = installPlugin({ ...starter, enabled: true, createdAt: 1000 });
    expect(getPlugins().some((p) => p.id === installed.id)).toBe(true);

    togglePlugin(installed.id, false);
    expect(getPlugins().find((p) => p.id === installed.id)?.enabled).toBe(false);

    const exported = exportPluginJson(installed);
    const reimported = importPluginJson(exported);
    expect(reimported.id).toBe(installed.id);

    removePlugin(installed.id);
    expect(getPlugins().some((p) => p.id === installed.id)).toBe(false);
  });

  it('ships valid starter plugins and a comprehensive AI prompt template', () => {
    expect(STARTER_PLUGINS.length).toBeGreaterThanOrEqual(3);
    for (const s of STARTER_PLUGINS) {
      const clean = sanitizePlugin(s);
      expect(clean.id).toBe(s.id);
    }
    expect(AI_PLUGIN_PROMPT_TEMPLATE).toContain('api.onTrackChange');
    expect(AI_PLUGIN_PROMPT_TEMPLATE).toContain('api.setWidgetText');
    expect(AI_PLUGIN_PROMPT_TEMPLATE).toContain('{{bpm}}');
  });

  it('blocks unsafe CSS layout vars and network URLs', () => {
    expect(isSafeCssVar('--accent')).toBe(true);
    expect(isSafeCssVar('--sidebar-w')).toBe(false);
    expect(isSafeCssVar('--player-h')).toBe(false);
    expect(isLocalCssValue('#4ade9a')).toBe(true);
    expect(isLocalCssValue('url(https://evil.example/a.png)')).toBe(false);

    if (typeof CSSStyleSheet !== 'undefined') {
      const res = sanitizeScopedCss('@import url("https://x.com/a.css"); .foo { color: red; position: fixed; }');
      expect(res.skipped.length).toBeGreaterThan(0);
      expect(res.scoped).toContain('color: red');
      expect(res.scoped).not.toContain('position');
    }
  });

  it('toggles unsafe plugin script execution state', () => {
    expect(getPluginUnsafeScripts()).toBe(false);
    setPluginUnsafeScripts(true);
    expect(getPluginUnsafeScripts()).toBe(true);
    setPluginUnsafeScripts(false);
    expect(getPluginUnsafeScripts()).toBe(false);
  });
});
