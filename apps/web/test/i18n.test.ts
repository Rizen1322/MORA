import { afterEach, describe, expect, it, vi } from 'vitest';
import { en, ru, type MessageKey } from '../src/i18n/dictionary.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** Import a fresh i18n instance after the globals for this test are in place. */
async function i18n() {
  vi.resetModules();
  return import('../src/i18n/index.ts');
}

describe('dictionary', () => {
  it('keeps Russian and English key sets in parity', () => {
    const ruKeys = Object.keys(ru).sort();
    const enKeys = Object.keys(en).sort();
    expect(enKeys).toEqual(ruKeys);
    expect(ruKeys.length).toBeGreaterThan(40);
  });

  it('has no empty or leftover-Russian English message', () => {
    const cyrillic = /[А-Яа-яЁё]/;
    for (const key of Object.keys(ru) as MessageKey[]) {
      expect(en[key].trim(), key).not.toBe('');
      // Brand names such as "AutoMix" are identical in both languages on purpose.
      if (cyrillic.test(ru[key])) expect(en[key], key).not.toBe(ru[key]);
    }
  });
});

describe('t()', () => {
  it('translates to the default Russian copy', async () => {
    const { t, getLanguage } = await i18n();
    expect(getLanguage()).toBe('ru');
    expect(t('nav.home')).toBe('Главная');
    expect(t('titlebar.search')).toBe('Поиск музыки');
  });

  it('interpolates named params and leaves unknown placeholders alone', async () => {
    const { t } = await i18n();
    expect(t('import.active', { done: 3, total: 10 })).toBe('Импорт: 3 из 10');
    expect(t('import.failed', { count: 2, arrow: '▾' })).toBe('Не удалось добавить: 2 ▾');
    expect(t('import.active')).toBe('Импорт: {done} из {total}');
    // A missing param must not throw, and the rest still resolves.
    expect(t('playlists.item', {})).toBe('Плейлист · {count}');
  });

  it('speaks English after setLanguage("en")', async () => {
    const { t, setLanguage } = await i18n();
    setLanguage('en');
    expect(t('nav.home')).toBe('Home');
    expect(t('import.active', { done: 1, total: 2 })).toBe('Importing 1 of 2');
  });

  it('falls back from a missing English key to Russian, then to the key itself', async () => {
    const { t, setLanguage } = await i18n();
    const dictionary = await import('../src/i18n/dictionary.ts');
    setLanguage('en');
    const saved = dictionary.en['nav.home'];
    delete dictionary.en['nav.home'];
    try {
      expect(t('nav.home')).toBe(dictionary.ru['nav.home']);
      expect(t('nope.missing' as MessageKey)).toBe('nope.missing');
    } finally {
      dictionary.en['nav.home'] = saved;
    }
  });
});

describe('plural()', () => {
  it('picks Russian forms for 1, 2, 5 and the 11–14/21 edge cases', async () => {
    const { plural } = await i18n();
    expect(plural(1, 'трек', 'трека', 'треков')).toBe('трек');
    expect(plural(2, 'трек', 'трека', 'треков')).toBe('трека');
    expect(plural(5, 'трек', 'трека', 'треков')).toBe('треков');
    expect(plural(21, 'трек', 'трека', 'треков')).toBe('трек');
    expect(plural(22, 'трек', 'трека', 'треков')).toBe('трека');
    expect(plural(11, 'трек', 'трека', 'треков')).toBe('треков');
    expect(plural(111, 'трек', 'трека', 'треков')).toBe('треков');
  });
});

describe('language persistence', () => {
  it('defaults to Russian without storage', async () => {
    const { getLanguage } = await i18n();
    expect(getLanguage()).toBe('ru');
  });

  it('reads the stored language and writes changes back to localStorage', async () => {
    const store = new Map<string, string>([['mora.lang', 'en']]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    });
    const { getLanguage, setLanguage } = await i18n();
    expect(getLanguage()).toBe('en');
    setLanguage('ru');
    expect(store.get('mora.lang')).toBe('ru');
  });

  it('ignores an unsupported stored value', async () => {
    vi.stubGlobal('localStorage', { getItem: () => 'de', setItem: vi.fn() });
    const { getLanguage } = await i18n();
    expect(getLanguage()).toBe('ru');
  });

  it('does not crash when storage access throws', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    });
    const { getLanguage, setLanguage, t } = await i18n();
    expect(getLanguage()).toBe('ru');
    expect(() => setLanguage('en')).not.toThrow();
    expect(t('nav.home')).toBe('Home');
  });

  it('updates document.documentElement.lang on load and on switch', async () => {
    const doc = { documentElement: { lang: '' } };
    vi.stubGlobal('document', doc);
    const { setLanguage } = await i18n();
    expect(doc.documentElement.lang).toBe('ru');
    setLanguage('en');
    expect(doc.documentElement.lang).toBe('en');
  });

  it('treats a switch to the current language as a no-op', async () => {
    const doc = { documentElement: { lang: '' } };
    vi.stubGlobal('document', doc);
    const { getLanguage, setLanguage } = await i18n();
    const seen: string[] = [];
    setLanguage('ru');
    seen.push(getLanguage());
    setLanguage('en');
    seen.push(getLanguage());
    setLanguage('en');
    seen.push(getLanguage());
    expect(seen).toEqual(['ru', 'en', 'en']);
  });
});

describe('LanguageSwitch', () => {
  it('renders both options and marks the active language', async () => {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { setLanguage } = await i18n();
    const { LanguageSwitch } = await import('../src/components/LanguageSwitch.tsx');

    setLanguage('ru');
    const ruMarkup = renderToStaticMarkup(React.createElement(LanguageSwitch));
    expect(ruMarkup).toContain('RU');
    expect(ruMarkup).toContain('EN');
    expect(ruMarkup).toContain('aria-label="Русский"');
    expect(ruMarkup).toMatch(/aria-label="Русский"[^>]*aria-pressed="true"/);
    expect(ruMarkup).toMatch(/aria-label="English"[^>]*aria-pressed="false"/);

    setLanguage('en');
    const enMarkup = renderToStaticMarkup(React.createElement(LanguageSwitch));
    expect(enMarkup).toMatch(/aria-label="English"[^>]*aria-pressed="true"/);
  });

  it('switches inline strings with tr()', async () => {
    const { setLanguage, tr } = await i18n();
    setLanguage('ru');
    expect(tr('Привет', 'Hello')).toBe('Привет');
    setLanguage('en');
    expect(tr('Привет', 'Hello')).toBe('Hello');
    setLanguage('ru');
  });
});
