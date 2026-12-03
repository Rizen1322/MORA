import { useSyncExternalStore } from 'react';

export type PlayerPresetId = 'studio' | 'yandex-clean' | 'vinyl-club' | 'minimal' | 'custom';
export type ScrubberStyle = 'bar' | 'waveform' | 'minimal';
export type CoverPosition = 'left' | 'center' | 'ambient';
export type PlayerFontFamily = 'inherit' | 'system' | 'grotesk' | 'mono' | 'serif';
export type PlayerBlockId = 'meta' | 'automix' | 'scrubber' | 'transport' | 'extras';

export interface PlayerCustomLayout {
  coverPosition: CoverPosition;
  coverRadius: number;
  controlsOrder: PlayerBlockId[];
  showVinyl: boolean;
  showAutomixPill: boolean;
  showBackdrop: boolean;
  showVolume: boolean;
  fontFamily: PlayerFontFamily;
}

export interface PlayerCustomConfig {
  version: 1;
  preset: PlayerPresetId;
  scrubberStyle: ScrubberStyle;
  layout: PlayerCustomLayout;
  customCss: string;
  customVars: Record<string, string>;
}

const STORAGE_KEY = 'mora.playerCustom.v1';
const STYLE_EL_ID = 'mora-custom-player-css';
const ALL_BLOCKS: PlayerBlockId[] = ['meta', 'automix', 'scrubber', 'transport', 'extras'];

export const PLAYER_PRESETS: Record<Exclude<PlayerPresetId, 'custom'>, {
  label: string;
  desc: string;
  scrubberStyle: ScrubberStyle;
  layout: PlayerCustomLayout;
}> = {
  studio: {
    label: 'MORA Studio',
    desc: 'Волна, винил, живой фон и баланс',
    scrubberStyle: 'waveform',
    layout: {
      coverPosition: 'left',
      coverRadius: 20,
      controlsOrder: ['meta', 'automix', 'scrubber', 'transport', 'extras'],
      showVinyl: true,
      showAutomixPill: true,
      showBackdrop: true,
      showVolume: true,
      fontFamily: 'inherit',
    },
  },
  'yandex-clean': {
    label: 'Чистая полоса',
    desc: 'Простой прогресс-бар без визуального шума',
    scrubberStyle: 'bar',
    layout: {
      coverPosition: 'center',
      coverRadius: 18,
      controlsOrder: ['meta', 'scrubber', 'transport', 'extras', 'automix'],
      showVinyl: false,
      showAutomixPill: true,
      showBackdrop: true,
      showVolume: true,
      fontFamily: 'system',
    },
  },
  'vinyl-club': {
    label: 'Винил-клуб',
    desc: 'Крупный винил, крупная обложка и волна',
    scrubberStyle: 'waveform',
    layout: {
      coverPosition: 'left',
      coverRadius: 24,
      controlsOrder: ['meta', 'scrubber', 'transport', 'automix', 'extras'],
      showVinyl: true,
      showAutomixPill: true,
      showBackdrop: true,
      showVolume: true,
      fontFamily: 'grotesk',
    },
  },
  minimal: {
    label: 'Минимал',
    desc: 'Максимум воздуха, тонкая линия и тишина',
    scrubberStyle: 'minimal',
    layout: {
      coverPosition: 'ambient',
      coverRadius: 28,
      controlsOrder: ['meta', 'scrubber', 'transport', 'extras', 'automix'],
      showVinyl: false,
      showAutomixPill: false,
      showBackdrop: false,
      showVolume: false,
      fontFamily: 'system',
    },
  },
};

export const DEFAULT_PLAYER_CUSTOM: PlayerCustomConfig = {
  version: 1,
  preset: 'studio',
  scrubberStyle: PLAYER_PRESETS.studio.scrubberStyle,
  layout: { ...PLAYER_PRESETS.studio.layout, controlsOrder: [...PLAYER_PRESETS.studio.layout.controlsOrder] },
  customCss: '',
  customVars: {},
};

export const AI_STYLE_PROMPT_TEMPLATE = `Сделай кастомный CSS/JSON-стиль для полноэкранного плеера MORA (Desktop WebView).
Доступные селекторы:
- .full-player — корневой контейнер полноэкранного плеера
- .fp-backdrop — анимированный фон за плеером
- .fp-body — основная сетка (обложка + блок управления)
- .fp-art, .fp-cover-transition .cover — обложка трека (радиус задаётся --fp-cover-radius)
- .fp-vinyl — виниловая пластинка за обложкой
- .fp-info — колонка с метаданными, скраббером и кнопками
- .fp-title, .fp-artist — заголовок и исполнитель (шрифт --fp-font)
- .fp-controls, .play-circle — кнопки управления и главная кнопка Play
- .simple-seek, .simple-seek-fill — классическая полоса прогресса
- .wf-seekbar — скраббер-волна
- .player-bar — нижняя панель плеера

CSS-переменные темы:
--accent, --accent-soft, --accent-wash, --bg, --text, --text-2, --glow, --fp-cover-radius, --fp-font.

Верни чистый CSS (или JSON вида { "version": 1, "preset": "custom", "scrubberStyle": "bar", "customVars": { "--accent": "#ff5a7a" }, "customCss": "..." }).`;

const FONT_STACKS: Record<PlayerFontFamily, string> = {
  inherit: 'inherit',
  system: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  grotesk: '"Unbounded Variable", "Onest Variable", system-ui, sans-serif',
  mono: '"JetBrains Mono", "Cascadia Mono", ui-monospace, monospace',
  serif: 'Georgia, "Times New Roman", serif',
};

function sanitizeOrder(raw: unknown): PlayerBlockId[] {
  const arr = Array.isArray(raw) ? raw.filter((x): x is PlayerBlockId => ALL_BLOCKS.includes(x as PlayerBlockId)) : [];
  const seen = new Set<PlayerBlockId>();
  const out: PlayerBlockId[] = [];
  for (const item of arr) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  for (const item of ALL_BLOCKS) {
    if (!seen.has(item)) out.push(item);
  }
  return out;
}

export function sanitizePlayerCustom(raw: unknown): PlayerCustomConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<PlayerCustomConfig>;
  const preset: PlayerPresetId =
    r.preset && (r.preset === 'custom' || r.preset in PLAYER_PRESETS) ? r.preset : 'studio';
  const scrubberStyle: ScrubberStyle =
    r.scrubberStyle === 'bar' || r.scrubberStyle === 'waveform' || r.scrubberStyle === 'minimal'
      ? r.scrubberStyle
      : DEFAULT_PLAYER_CUSTOM.scrubberStyle;
  const lay = (r.layout && typeof r.layout === 'object' ? r.layout : {}) as Partial<PlayerCustomLayout>;
  const coverPosition: CoverPosition =
    lay.coverPosition === 'left' || lay.coverPosition === 'center' || lay.coverPosition === 'ambient'
      ? lay.coverPosition
      : 'left';
  const fontFamily: PlayerFontFamily =
    lay.fontFamily && lay.fontFamily in FONT_STACKS ? lay.fontFamily : 'inherit';
  const coverRadius =
    typeof lay.coverRadius === 'number' && Number.isFinite(lay.coverRadius)
      ? Math.max(0, Math.min(36, Math.round(lay.coverRadius)))
      : 20;
  const customVars: Record<string, string> = {};
  if (r.customVars && typeof r.customVars === 'object') {
    for (const [k, v] of Object.entries(r.customVars)) {
      if (typeof k === 'string' && /^--[a-zA-Z0-9_-]+$/.test(k) && typeof v === 'string' && v.length < 180) {
        customVars[k] = v.replace(/[;{}<>]/g, '');
      }
    }
  }
  const customCss = typeof r.customCss === 'string' ? r.customCss.slice(0, 32000) : '';
  return {
    version: 1,
    preset,
    scrubberStyle,
    layout: {
      coverPosition,
      coverRadius,
      controlsOrder: sanitizeOrder(lay.controlsOrder),
      showVinyl: lay.showVinyl !== false,
      showAutomixPill: lay.showAutomixPill !== false,
      showBackdrop: lay.showBackdrop !== false,
      showVolume: lay.showVolume !== false,
      fontFamily,
    },
    customCss,
    customVars,
  };
}

let currentConfig: PlayerCustomConfig = (() => {
  if (typeof localStorage === 'undefined') return DEFAULT_PLAYER_CUSTOM;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? sanitizePlayerCustom(JSON.parse(raw)) : DEFAULT_PLAYER_CUSTOM;
  } catch {
    return DEFAULT_PLAYER_CUSTOM;
  }
})();

const listeners = new Set<() => void>();

export function getPlayerCustom(): PlayerCustomConfig {
  return currentConfig;
}

export function applyPlayerCustomCss(cfg: PlayerCustomConfig): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (!root) return;
  root.style.setProperty('--fp-cover-radius', `${cfg.layout.coverRadius}px`);
  if (cfg.layout.fontFamily === 'inherit') {
    root.style.removeProperty('--fp-font');
  } else {
    root.style.setProperty('--fp-font', FONT_STACKS[cfg.layout.fontFamily]);
  }
  const customEntries = Object.entries(cfg.customVars);
  const accent = cfg.customVars['--accent'];
  const derived: [string, string][] = accent
    ? [
        ...(cfg.customVars['--accent-soft'] ? [] : [['--accent-soft', `color-mix(in srgb, ${accent} 72%, white)`] as [string, string]]),
        ...(cfg.customVars['--accent-wash'] ? [] : [['--accent-wash', `color-mix(in srgb, ${accent} 18%, transparent)`] as [string, string]]),
      ]
    : [];
  const varLines = [...customEntries, ...derived]
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n');
  const safeUserCss = cfg.customCss.replace(/<\/style/gi, '/* blocked */');
  const combined = [
    varLines ? `.full-player, .player-bar, .pc-modal {\n${varLines}\n}` : '',
    safeUserCss,
  ]
    .filter(Boolean)
    .join('\n\n');

  let el = document.getElementById(STYLE_EL_ID) as HTMLStyleElement | null;
  if (!combined.trim()) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_EL_ID;
    document.head.appendChild(el);
  }
  if (el.textContent !== combined) el.textContent = combined;
}

export function savePlayerCustom(next: PlayerCustomConfig): PlayerCustomConfig {
  const clean = sanitizePlayerCustom(next);
  currentConfig = clean;
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
    } catch { /* ignore quota */ }
  }
  applyPlayerCustomCss(clean);
  for (const fn of listeners) fn();
  return clean;
}

export function applyPlayerPreset(presetId: Exclude<PlayerPresetId, 'custom'>): PlayerCustomConfig {
  const p = PLAYER_PRESETS[presetId];
  return savePlayerCustom({
    ...currentConfig,
    preset: presetId,
    scrubberStyle: p.scrubberStyle,
    layout: { ...p.layout, controlsOrder: [...p.layout.controlsOrder] },
  });
}

export function resetPlayerCustom(): PlayerCustomConfig {
  return savePlayerCustom({
    ...DEFAULT_PLAYER_CUSTOM,
    layout: { ...DEFAULT_PLAYER_CUSTOM.layout, controlsOrder: [...DEFAULT_PLAYER_CUSTOM.layout.controlsOrder] },
  });
}

export function exportPlayerCustomJson(cfg: PlayerCustomConfig): string {
  return JSON.stringify(cfg, null, 2);
}

export function importPlayerCustomJson(raw: string): PlayerCustomConfig {
  const parsed = JSON.parse(raw);
  return sanitizePlayerCustom({ ...parsed, preset: parsed?.preset ?? 'custom' });
}

export function usePlayerCustom(): PlayerCustomConfig {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getPlayerCustom,
    () => DEFAULT_PLAYER_CUSTOM,
  );
}
