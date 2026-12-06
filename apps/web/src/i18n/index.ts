/**
 * Dependency-free i18n for the MORA shell.
 *
 * There is no React context or provider: the language lives in a module-level
 * store, so components subscribe through `useT()` and plain modules can call
 * `t()` anywhere. Russian is the default and the fallback language.
 */
import { useSyncExternalStore } from 'react';
import { dictionaries, type Language, type MessageKey } from './dictionary.ts';

export type { Language, MessageKey };

/** localStorage key; keep stable so a language choice survives reloads. */
export const STORAGE_KEY = 'mora.lang';

export type MessageParams = Record<string, string | number>;
export type Translate = (key: MessageKey, params?: MessageParams) => string;

const listeners = new Set<() => void>();

function readStoredLanguage(): Language {
  try {
    if (typeof localStorage === 'undefined') return 'ru';
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === 'en' || stored === 'ru' ? stored : 'ru';
  } catch {
    // Storage can be unavailable (private mode, sandboxed iframe).
    return 'ru';
  }
}

function applyDocumentLanguage(next: Language): void {
  try {
    if (typeof document !== 'undefined' && document.documentElement) document.documentElement.lang = next;
  } catch {
    // Node/test environments may not have a real DOM.
  }
}

let language: Language = readStoredLanguage();
applyDocumentLanguage(language);

export function getLanguage(): Language {
  return language;
}

/** Switch the interface language, persist it and notify subscribers. */
export function setLanguage(next: Language): void {
  if (next === language) return;
  language = next;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Persisting is best-effort; the switch still applies for this session.
  }
  applyDocumentLanguage(next);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Fill `{name}` placeholders; unknown or missing params stay untouched instead of throwing. */
export function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
}

function lookup(lang: Language, key: string): string | undefined {
  const table = dictionaries[lang] as Record<string, string>;
  return table[key];
}

/** Current language -> Russian -> the key itself. */
export function t(key: MessageKey, params?: MessageParams): string {
  return interpolate(lookup(language, key) ?? lookup('ru', key) ?? key, params);
}

/** Russian plural form: 1 трек, 2 трека, 5 треков, 21 трек. */
export function plural(n: number, one: string, few: string, many: string): string {
  const value = Math.abs(n) % 100;
  const last = value % 10;
  if (value > 10 && value < 20) return many;
  if (last > 1 && last < 5) return few;
  if (last === 1) return one;
  return many;
}

/** Inline bilingual selector: returns `enText` when EN is active, `ruText` otherwise. */
export function tr(ruText: string, enText: string): string {
  return language === 'en' ? enText : ruText;
}

/** Subscribe a component to language changes; `t` and `tr` always read the current language. */
export function useT(): { t: Translate; tr: (ruText: string, enText: string) => string; language: Language; setLanguage: (next: Language) => void } {
  const current = useSyncExternalStore(subscribe, getLanguage, getLanguage);
  return { t, tr, language: current, setLanguage };
}
