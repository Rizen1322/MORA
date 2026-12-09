import { useSyncExternalStore } from 'react';
import { desktop } from './desktop.ts';
import { deriveDynamicAccent, relativeLuminance } from './color.ts';

export type PlayerPresetId = 'studio' | 'yandex-clean' | 'vinyl-club' | 'minimal' | 'neon-studio' | 'warm-analog' | 'custom';
export type ScrubberStyle = 'bar' | 'waveform' | 'minimal';
export type CoverPosition = 'left' | 'center' | 'ambient';
const PATTERN_BACKDROPS = ['gradient-ascii', 'neon-glyphs', 'pattern-waves', 'micro-slats'] as const;
export type PatternBackdropStyle = (typeof PATTERN_BACKDROPS)[number];
export type BackdropStyle = 'shader' | 'cover' | 'amoled' | PatternBackdropStyle;
export const isPatternBackdropStyle = (value: unknown): value is PatternBackdropStyle => PATTERN_BACKDROPS.some((style) => style === value);
export type PlayerFontFamily = 'inherit' | 'system' | 'grotesk' | 'mono' | 'serif';

export const OPEN_APPEARANCE_EDITOR = 'mora:open-appearance-editor';
export function openAppearanceEditor(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(OPEN_APPEARANCE_EDITOR));
}

export const ACCENT_PRESETS: ReadonlyArray<{ id: string; label: string; enLabel: string; color: string | null }> = [
  { id: 'default', label: 'По теме', enLabel: 'Theme', color: null },
  { id: 'mint', label: 'Мята', enLabel: 'Mint', color: '#4ade9a' },
  { id: 'rose', label: 'Роза', enLabel: 'Rose', color: '#ff6b8b' },
  { id: 'amber', label: 'Янтарь', enLabel: 'Amber', color: '#f59e0b' },
  { id: 'nord', label: 'Небо', enLabel: 'Nord', color: '#60a5fa' },
  { id: 'violet', label: 'Фиолет', enLabel: 'Violet', color: '#a78bfa' },
  { id: 'crimson', label: 'Рубин', enLabel: 'Crimson', color: '#f87171' },
];
export const PLAYER_BLOCKS = {
  meta: 'Название, артист и альбом',
  automix: 'AutoMix',
  scrubber: 'Полоса прогресса',
  transport: 'Кнопки воспроизведения',
  extras: 'Действия с треком и громкость',
  next: 'Следующий трек',
} as const;

export const HOME_BLOCKS = {
  greeting: 'Приветствие и поиск',
  featured: 'Волна и текущее прослушивание',
  recent: 'Недавнее прослушивание',
  forYou: 'Для тебя',
  shortcuts: 'Быстрые ссылки',
  liked: 'Любимое',
  playlists: 'Плейлисты',
  albums: 'Альбомы',
  forgotten: 'Давно не звучали',
  import: 'Добавление музыки',
} as const;

export const SIDEBAR_GROUPS = ['listen', 'collection', 'playlists'] as const;
export const SIDEBAR_OPTIONAL_ITEMS = ['wave', 'liked', 'stats', 'playlists'] as const;
export type SidebarGroupId = typeof SIDEBAR_GROUPS[number];
export type SidebarOptionalItemId = typeof SIDEBAR_OPTIONAL_ITEMS[number];
export type PlayerBlockId = keyof typeof PLAYER_BLOCKS;
export type HomeBlockId = keyof typeof HOME_BLOCKS;
export type CustomBlockId = `custom-${string}`;

export interface CustomBlock {
  id: CustomBlockId;
  area: 'player' | 'home';
  title: string;
  text: string;
  href?: string;
}

export interface PlayerCustomLayout {
  coverPosition: CoverPosition;
  coverRadius: number;
  controlsOrder: (PlayerBlockId | CustomBlockId)[];
  hiddenBlocks: (PlayerBlockId | CustomBlockId)[];
  showVinyl: boolean;
  showAutomixPill: boolean;
  showBackdrop: boolean;
  backdropStyle?: BackdropStyle;
  showVolume: boolean;
  showControlPanel: boolean;
  showRoomOverlay?: boolean;
  fontFamily: PlayerFontFamily;
  accent?: string | null;
}

export interface PlayerCustomConfig {
  version: 1;
  preset: PlayerPresetId;
  scrubberStyle: ScrubberStyle;
  layout: PlayerCustomLayout;
  home: {
    order: (HomeBlockId | CustomBlockId)[];
    hidden: (HomeBlockId | CustomBlockId)[];
    fontFamily?: PlayerFontFamily;
    accent?: string | null;
  };
  sidebar: { order: SidebarGroupId[]; hidden: SidebarOptionalItemId[] };
  dock: { showMixControls: boolean; showNextPreview: boolean; showVolume: boolean };
  app: {
    fontFamily: PlayerFontFamily;
    radius: number | null;
    glassBlur?: number | null;
    ambientIntensity?: number | null;
    showRoomReactions?: boolean;
  };
  blocks: CustomBlock[];
  customCss: string;
  customVars: Record<string, string>;
}

const STORAGE_KEY = 'mora.playerCustom.v1';
const PENDING_KEY = STORAGE_KEY + '.pending';
const STYLE_EL_ID = 'mora-custom-player-css';
const ALL_BLOCKS = Object.keys(PLAYER_BLOCKS) as PlayerBlockId[];
const ALL_HOME_BLOCKS = Object.keys(HOME_BLOCKS) as HomeBlockId[];
const PREVIOUS_HOME_ORDER = ['greeting', 'featured', 'shortcuts', 'recent', 'liked', 'playlists', 'albums', 'forgotten', 'import'];

export const PLAYER_PRESETS: Record<Exclude<PlayerPresetId, 'custom'>, {
  label: string;
  desc: string;
  scrubberStyle: ScrubberStyle;
  layout: PlayerCustomLayout;
}> = {
  studio: {
    label: 'MORA Studio',
    desc: 'Полоса, винил и живой фон',
    scrubberStyle: 'bar',
    layout: {
      coverPosition: 'left',
      coverRadius: 20,
      controlsOrder: ALL_BLOCKS,
      hiddenBlocks: [],
      showVinyl: true,
      showAutomixPill: true,
      showBackdrop: true,
      showVolume: true,
      showControlPanel: true,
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
      controlsOrder: ['meta', 'scrubber', 'transport', 'extras', 'automix', 'next'],
      hiddenBlocks: [],
      showVinyl: false,
      showAutomixPill: true,
      showBackdrop: true,
      showVolume: true,
      showControlPanel: true,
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
      controlsOrder: ['meta', 'scrubber', 'transport', 'automix', 'extras', 'next'],
      hiddenBlocks: [],
      showVinyl: true,
      showAutomixPill: true,
      showBackdrop: true,
      showVolume: true,
      showControlPanel: true,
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
      controlsOrder: ['meta', 'scrubber', 'transport', 'extras', 'automix', 'next'],
      hiddenBlocks: [],
      showVinyl: false,
      showAutomixPill: false,
      showBackdrop: false,
      showVolume: false,
      showControlPanel: false,
      fontFamily: 'system',
    },
  },
  'neon-studio': {
    label: 'Неоновая студия',
    desc: 'Волна по центру, живой градиент и геометрический гротеск',
    scrubberStyle: 'waveform',
    layout: {
      coverPosition: 'center',
      coverRadius: 22,
      controlsOrder: ['meta', 'scrubber', 'transport', 'automix', 'extras', 'next'],
      hiddenBlocks: [],
      showVinyl: false,
      showAutomixPill: true,
      showBackdrop: true,
      backdropStyle: 'shader',
      showVolume: true,
      showControlPanel: true,
      fontFamily: 'grotesk',
    },
  },
  'warm-analog': {
    label: 'Тёплый аналог',
    desc: 'Классический винил, антиква и тёплая витрина',
    scrubberStyle: 'bar',
    layout: {
      coverPosition: 'left',
      coverRadius: 12,
      controlsOrder: ALL_BLOCKS,
      hiddenBlocks: [],
      showVinyl: true,
      showAutomixPill: true,
      showBackdrop: true,
      backdropStyle: 'cover',
      showVolume: true,
      showControlPanel: true,
      fontFamily: 'serif',
    },
  },
};

export const DEFAULT_PLAYER_CUSTOM: PlayerCustomConfig = {
  version: 1,
  preset: 'studio',
  scrubberStyle: PLAYER_PRESETS.studio.scrubberStyle,
  layout: { ...PLAYER_PRESETS.studio.layout, controlsOrder: [...PLAYER_PRESETS.studio.layout.controlsOrder] },
  home: { order: ALL_HOME_BLOCKS, hidden: [] },
  sidebar: { order: [...SIDEBAR_GROUPS], hidden: [] },
  dock: { showMixControls: true, showNextPreview: false, showVolume: true },
  app: { fontFamily: 'inherit', radius: null, glassBlur: null, ambientIntensity: null, showRoomReactions: true },
  blocks: [],
  customCss: '',
  customVars: {},
};

export const AI_STYLE_PROMPT_TEMPLATE = `Ты помогаешь оформить приложение MORA для Windows. Ниже — готовое задание для нейросети. Скопируй его целиком, допиши в конце свои пожелания и попроси вернуть CSS или JSON.

ЗАДАЧА
Измени только внешний вид интерфейса. Не переписывай разметку, не удаляй кнопки, не добавляй скрипты, ссылки на сайты, картинки из интернета и шрифты по URL. Интерфейс должен остаться рабочим.

ЧТО МОЖНО МЕНЯТЬ
- Цвет акцента и фона: --accent, --accent-soft, --accent-wash, --on-accent, --bg, --surface-1, --surface-2, --text, --text-2, --glow.
- Форму и стекло: --radius-card, --radius-panel, --fp-cover-radius, --fp-panel-radius, --mora-glass-blur; шрифты: --font-ui, --font-display, --fp-font.
- Пластинку в полном плеере: --fp-vinyl-label (цвет пятачка), --fp-vinyl-outer и --fp-vinyl-groove (цвет и бороздки), --fp-vinyl-sheen (блик).
- Стеклянную панель: --fp-panel-bg, --fp-panel-border, --fp-panel-shadow, --fp-panel-padding.

ЧЕГО НЕЛЬЗЯ ДЕЛАТЬ
- Не меняй display, position, inset, top/left/right/bottom, width/height, margin/padding, transform, overflow, pointer-events, z-index, grid/flex, order и content. Из-за них интерфейс разъезжается, кнопки пропадают и перестают нажиматься.
- Не прячь кнопки и блоки через display: none или visibility: hidden. Для скрытия блоков есть hiddenBlocks/home.hidden в JSON.
- Только цвета, фон, рамки, радиусы, тени, шрифты, прозрачность и переменные. Никаких сетевых ресурсов, @import и url().

СЕЛЕКТОРЫ
- .app — всё приложение, .sidebar — меню, .main — содержимое, .titlebar — верхняя панель.
- .home-page, .home-featured, .wave-hero, .home-session, .home-shortcuts, .section, .card, .cover — главная и карточки.
- .room-shell, .room-masthead, .room-stage, .room-workspace, .room-chat-panel, .room-dock — комната совместного прослушивания и плавающий док.
- .track-row, .btn, .icon-btn, .input, .select — строки и элементы управления.
- .menu, .menu button — контекстное меню; его фон и скругления задают --menu-bg, --menu-hover и --menu-radius.
- .player-bar, .mini-player — нижний и мини-плеер.
- .full-player, .fp-backdrop, .fp-top, .fp-body, .fp-art .cover, .fp-vinyl, .fp-info, .fp-title, .fp-artist, .fp-controls, .play-circle, .fp-listening-tools, .volume, .fp-up-next — полный плеер.
- .simple-seek, .simple-seek-fill — полоса прогресса; .wf-seekbar — волна.
- [data-custom-block="custom-note"] — твой блок с id custom-note.

ФОРМАТ ОТВЕТА
Верни только один блок без Markdown и без пояснений.
1) Если нужен новый вид без своих блоков — верни CSS. Пример:
:root { --accent: #ff6b8b; --fp-vinyl-label: #ffd166; }
.full-player .fp-info { background: transparent; }
2) Если нужны новые блоки или другой порядок — верни JSON. Пример:
{
  "version": 1,
  "preset": "custom",
  "scrubberStyle": "bar",
  "layout": { "showControlPanel": true, "controlsOrder": ["meta", "scrubber", "transport", "custom-note", "extras", "next"], "hiddenBlocks": [] },
  "home": { "order": ["greeting", "featured", "recent", "forYou", "shortcuts", "liked", "playlists", "albums", "forgotten", "import"], "hidden": [] },
  "blocks": [{ "id": "custom-note", "area": "player", "title": "Мой блок", "text": "Подпись", "href": "#/library" }],
  "customVars": { "--accent": "#ff6b8b" },
  "customCss": "[data-custom-block=custom-note] { border-radius: 0; }"
}
У блока area: "player" или "home"; href — необязательная ссылка вида "#/library". Порядок блоков задают controlsOrder и home.order, скрытие — hiddenBlocks и home.hidden.

МОИ ПОЖЕЛАНИЯ (допиши здесь):
Сделай стиль спокойным и аккуратным, сохрани читаемость текста.
`;

const FONT_STACKS: Record<PlayerFontFamily, string> = {
  inherit: 'inherit',
  system: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  grotesk: '"Unbounded Variable", "Onest Variable", system-ui, sans-serif',
  mono: '"JetBrains Mono", "Cascadia Mono", ui-monospace, monospace',
  serif: 'Georgia, "Times New Roman", serif',
};

function sanitizeIds<T extends string>(raw: unknown, allowed: readonly T[]): T[] {
  return Array.isArray(raw)
    ? [...new Set(raw.filter((id): id is T => allowed.includes(id)))]
    : [];
}

function sanitizeBlocks(raw: unknown): CustomBlock[] {
  if (!Array.isArray(raw)) return [];
  const blocks = new Map<string, CustomBlock>();
  for (const item of raw.slice(0, 24)) {
    if (!item || typeof item !== 'object') continue;
    const { id, area, title, text, href } = item as Partial<CustomBlock>;
    if (typeof id !== 'string' || !/^custom-[a-z0-9-]{1,40}$/.test(id) || blocks.has(id)) continue;
    if (area !== 'player' && area !== 'home') continue;
    blocks.set(id, {
      id,
      area,
      title: typeof title === 'string' ? title.slice(0, 80) : '',
      text: typeof text === 'string' ? text.slice(0, 1200) : '',
      href: typeof href === 'string' && /^#\/(?!\/)[^\s<>"\\]{0,300}$/.test(href) ? href : undefined,
    });
  }
  return [...blocks.values()];
}

function fontChoice(value: unknown): PlayerFontFamily {
  return typeof value === 'string' && Object.hasOwn(FONT_STACKS, value) ? value as PlayerFontFamily : 'inherit';
}

function accentChoice(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

function radiusChoice(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(max, Math.round(value)))
    : null;
}

export function isLocalCssValue(value: string): boolean {
  // Escaped function names and resource-loading functions are excluded.
  return !/\\|\/\*|(?:url|src|(?:-webkit-)?image-set|image)\s*\(/i.test(value);
}

/** Cosmetic-only allowlist: layout, positioning and hit-testing are owned by the app. */
const SAFE_CSS_PROPERTY = /^(?:color|background(?:-.+)?|border(?:-.+)?|box-shadow|text-shadow|font-(?:family|weight|style|variant.*)|letter-spacing|word-spacing|text-transform|text-decoration(?:-.+)?|opacity|backdrop-filter|accent-color|fill|stroke(?:-.+)?|outline(?:-.+)?|transition(?:-.+)?|animation(?:-.+)?|mix-blend-mode)$/i;
/** Shell geometry must never come from an AI-generated theme. */
const LAYOUT_VAR = /^--(?:sidebar-w|queue-w|player-h|tab-h|mini-h|gutter|titlebar-h|app-height|app-width|track-list-row-height|safe-)/i;
export const isSafeCssVar = (name: string) => !LAYOUT_VAR.test(name);
const isSafeVar = isSafeCssVar;

function boolChoice(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function sanitizePlayerCustom(raw: unknown): PlayerCustomConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<PlayerCustomConfig>;
  const preset: PlayerPresetId =
    r.preset && (r.preset === 'custom' || Object.hasOwn(PLAYER_PRESETS, r.preset)) ? r.preset : 'studio';
  const base = PLAYER_PRESETS[preset === 'custom' ? 'studio' : preset];
  const scrubberStyle: ScrubberStyle =
    r.scrubberStyle === 'bar' || r.scrubberStyle === 'waveform' || r.scrubberStyle === 'minimal'
      ? r.scrubberStyle
      : base.scrubberStyle;
  const lay = r.layout;
  const coverPosition = lay?.coverPosition === 'left' || lay?.coverPosition === 'center' || lay?.coverPosition === 'ambient'
    ? lay.coverPosition
    : base.layout.coverPosition;
  const backdropStyle: BackdropStyle = lay?.backdropStyle === 'cover' || lay?.backdropStyle === 'amoled' || lay?.backdropStyle === 'shader' || isPatternBackdropStyle(lay?.backdropStyle)
    ? lay.backdropStyle
    : 'shader';
  const blocks = sanitizeBlocks(r.blocks);
  const controlIds = [...base.layout.controlsOrder, ...blocks.filter((block) => block.area === 'player').map((block) => block.id)];
  const homeIds = [...ALL_HOME_BLOCKS, ...blocks.filter((block) => block.area === 'home').map((block) => block.id)];
  let homeOrder = sanitizeIds(r.home?.order, homeIds);
  // The greeting used to sit outside the editor, always above the other sections.
  if (!homeOrder.includes('greeting')) homeOrder.unshift('greeting');
  if (homeOrder.length === PREVIOUS_HOME_ORDER.length && PREVIOUS_HOME_ORDER.every((id, index) => id === homeOrder[index])) {
    homeOrder = ALL_HOME_BLOCKS;
  }
  const customVars: Record<string, string> = {};
  if (r.customVars && typeof r.customVars === 'object') {
    for (const [k, v] of Object.entries(r.customVars)) {
      if (/^--[a-zA-Z0-9_-]+$/.test(k) && isSafeVar(k) && typeof v === 'string' && v.length < 320 && isLocalCssValue(v) && !/[;{}<>]/.test(v)) {
        customVars[k] = v;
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
      coverRadius: radiusChoice(lay?.coverRadius, 36) ?? base.layout.coverRadius,
      fontFamily: fontChoice(lay?.fontFamily ?? base.layout.fontFamily),
      accent: accentChoice(lay?.accent),
      controlsOrder: [...new Set([...sanitizeIds(lay?.controlsOrder, controlIds), ...controlIds])],
      hiddenBlocks: sanitizeIds(lay?.hiddenBlocks, controlIds),
      showVinyl: boolChoice(lay?.showVinyl, base.layout.showVinyl),
      showAutomixPill: boolChoice(lay?.showAutomixPill, base.layout.showAutomixPill),
      showBackdrop: boolChoice(lay?.showBackdrop, base.layout.showBackdrop),
      backdropStyle,
      showVolume: boolChoice(lay?.showVolume, base.layout.showVolume),
      showControlPanel: boolChoice(lay?.showControlPanel, base.layout.showControlPanel),
      showRoomOverlay: boolChoice(lay?.showRoomOverlay, true),
    },
    home: {
      order: [...new Set([...homeOrder, ...homeIds])],
      hidden: sanitizeIds(r.home?.hidden, homeIds),
      fontFamily: fontChoice(r.home?.fontFamily),
      accent: accentChoice(r.home?.accent),
    },
    sidebar: {
      order: [...new Set([...sanitizeIds(r.sidebar?.order, SIDEBAR_GROUPS), ...SIDEBAR_GROUPS])],
      hidden: sanitizeIds(r.sidebar?.hidden, SIDEBAR_OPTIONAL_ITEMS),
    },
    dock: {
      showMixControls: boolChoice(r.dock?.showMixControls, true),
      showNextPreview: boolChoice(r.dock?.showNextPreview, DEFAULT_PLAYER_CUSTOM.dock.showNextPreview),
      showVolume: boolChoice(r.dock?.showVolume, true),
    },
    app: {
      fontFamily: fontChoice(r.app?.fontFamily),
      radius: radiusChoice(r.app?.radius, 36),
      glassBlur: radiusChoice(r.app?.glassBlur, 32),
      ambientIntensity: radiusChoice(r.app?.ambientIntensity, 100),
      showRoomReactions: boolChoice(r.app?.showRoomReactions, true),
    },
    blocks,
    customCss,
    customVars,
  };
}

let currentConfig: PlayerCustomConfig = (() => {
  if (typeof localStorage === 'undefined') return DEFAULT_PLAYER_CUSTOM;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PLAYER_CUSTOM;
    const saved: Partial<PlayerCustomConfig> | null = JSON.parse(raw);
    // The old Studio preset selected the waveform implicitly. Other presets
    // and saved custom choices retain their existing progress display.
    if (!saved?.app && saved?.preset === 'studio' && saved.scrubberStyle === 'waveform') {
      return sanitizePlayerCustom({ ...saved, scrubberStyle: 'bar' });
    }
    return sanitizePlayerCustom(saved);
  } catch {
    return DEFAULT_PLAYER_CUSTOM;
  }
})();

const listeners = new Set<() => void>();
let appearanceRevision = 0;
let pendingAppearance: PlayerCustomConfig | undefined;
let savingAppearance = false;

let desktopAppearanceWrite: Promise<void> = Promise.resolve();

export function flushDesktopAppearance(): Promise<void> {
  return desktopAppearanceWrite;
}

function saveDesktopAppearance(cfg: PlayerCustomConfig): void {
  const save = desktop?.saveAppearance;
  if (!save) return;
  const serialized = JSON.stringify(cfg);
  try { localStorage.setItem(PENDING_KEY, serialized); } catch { /* use the in-memory write */ }
  pendingAppearance = cfg;
  if (savingAppearance) return;
  savingAppearance = true;
  desktopAppearanceWrite = (async () => {
    while (pendingAppearance) {
      const next = pendingAppearance;
      pendingAppearance = undefined;
      try {
        await save(next);
        if (localStorage.getItem(PENDING_KEY) === JSON.stringify(next)) localStorage.removeItem(PENDING_KEY);
      } catch { /* Retry the locally saved edit on next launch. */ }
    }
    savingAppearance = false;
  })();
}

export async function restoreDesktopAppearance(): Promise<void> {
  if (!desktop?.getAppearance) return;
  const revision = appearanceRevision;
  try {
    let pending: string | null = null;
    try { pending = localStorage.getItem(PENDING_KEY); } catch { /* storage disabled */ }
    if (pending) {
      const config = sanitizePlayerCustom(JSON.parse(pending));
      setPlayerCustom(config);
      saveDesktopAppearance(config);
      return;
    }
    const saved = await desktop.getAppearance();
    if (revision !== appearanceRevision) return;
    if (saved) setPlayerCustom(sanitizePlayerCustom(saved));
    else if (currentConfig !== DEFAULT_PLAYER_CUSTOM) saveDesktopAppearance(currentConfig);
  } catch { /* The locally cached appearance remains usable when the backend is restarting. */ }
}

export function getPlayerCustom(): PlayerCustomConfig {
  return currentConfig;
}

function accentVars(vars: Record<string, string>): Record<string, string> {
  if (!vars['--accent']) return vars;
  return {
    '--mora-accent-override': 'var(--accent)',
    '--mora-accent-soft-override': 'var(--accent-soft)',
    '--mora-on-accent-override': 'var(--on-accent)',
    '--accent-soft': 'color-mix(in srgb, var(--accent) 72%, white)',
    '--accent-wash': 'color-mix(in srgb, var(--accent) 18%, transparent)',
    '--btn-primary-bg': 'linear-gradient(180deg, var(--accent-soft), var(--accent))',
    '--btn-primary-hover': 'var(--accent-soft)',
    '--btn-primary-shadow': '0 10px 24px -10px var(--accent)',
    '--play-circle-bg': 'linear-gradient(145deg, var(--accent-soft), var(--accent))',
    '--play-circle-shadow': '0 12px 26px -10px var(--accent)',
    '--tint-accent-line': 'var(--accent-soft)',
    ...vars,
  };
}

function declarations(vars: Record<string, string>): string {
  return Object.entries(vars).map(([name, value]) => name + ': ' + value + ';').join('\n');
}

function scopedAccentVars(accent: string): Record<string, string> {
  const rgb: [number, number, number] = [1, 3, 5].map((offset) => parseInt(accent.slice(offset, offset + 2), 16)) as [number, number, number];
  const onAccent = relativeLuminance(rgb) > 0.179 ? '#000000' : '#ffffff';
  return {
    ...accentVars({ '--accent': accent, '--on-accent': onAccent, '--accent-soft': deriveDynamicAccent(rgb).accentSoft }),
    // Keep the text legible on every point of the button background.
    '--btn-primary-bg': 'var(--accent)',
    '--btn-primary-hover': 'var(--accent)',
    '--play-circle-bg': 'var(--accent)',
  };
}

function localCss(raw: string): { scoped: string; rootTokens: string; skipped: string[] } {
  if (!raw.trim() || typeof CSSStyleSheet === 'undefined') return { scoped: '', rootTokens: '', skipped: [] };
  const sheet = new CSSStyleSheet();
  const skipped: string[] = [];
  const withoutComments = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const _ of withoutComments.matchAll(/(?:^|[;}])\s*@import\b/gi)) skipped.push('@import');
  // Parsing in an unattached sheet keeps resource-loading rules inactive.
  sheet.replaceSync(raw);
  function clean(rule: CSSRule, tokensOnly: boolean): string {
    if (rule instanceof CSSStyleRule || rule instanceof CSSKeyframeRule) {
      const style = rule.style;
      const authoredSelector = rule instanceof CSSStyleRule ? rule.selectorText : rule.keyText;
      const documentSelector = /^(?::root|html|body)(?:,\s*(?::root|html|body))*$/.test(authoredSelector);
      if (tokensOnly && !documentSelector) return '';
      const properties = Object.fromEntries(Array.from(style).flatMap((name) => {
        const value = style.getPropertyValue(name);
        const custom = name.startsWith('--') && isSafeVar(name);
        const allowed = (custom || SAFE_CSS_PROPERTY.test(name)) && isLocalCssValue(value);
        if (!allowed && !tokensOnly) skipped.push(name);
        if (!allowed || (tokensOnly ? !documentSelector || !custom : documentSelector && custom)) return [];
        return [[name, style.getPropertyPriority(name) ? value + ' !important' : value]];
      }));
      const selector = documentSelector
        ? tokensOnly ? ':root[data-mora-personalized]' : '.app'
        : authoredSelector;
      const nested = !tokensOnly && rule instanceof CSSStyleRule
        ? Array.from(rule.cssRules ?? [], (child) => clean(child, false)).join('\n')
        : '';
      const body = [declarations(accentVars(properties)), nested].filter(Boolean).join('\n');
      return body ? selector + ' {\n' + body + '\n}' : '';
    }
    const header = rule.cssText.slice(0, rule.cssText.indexOf('{')).trim();
    if ((rule instanceof CSSGroupingRule && /^@(media|supports|container|layer)\b/i.test(header))
      || (!tokensOnly && rule instanceof CSSKeyframesRule)) {
      const body = Array.from(rule.cssRules, (child) => clean(child, tokensOnly)).filter(Boolean).join('\n');
      return body ? header + ' {\n' + body + '\n}' : '';
    }
    if (!tokensOnly) skipped.push(header.split(/\s/)[0] || rule.cssText.split(/\s/)[0] || 'правило');
    return '';
  }
  const rules = Array.from(sheet.cssRules);
  return {
    scoped: rules.map((rule) => clean(rule, false)).filter(Boolean).join('\n'),
    rootTokens: rules.map((rule) => clean(rule, true)).filter(Boolean).join('\n'),
    skipped,
  };
}

export function sanitizeScopedCss(raw: string): { scoped: string; rootTokens: string; skipped: string[] } {
  try {
    return localCss(raw);
  } catch {
    return { scoped: '', rootTokens: '', skipped: ['syntax'] };
  }
}

export function inspectPlayerCss(raw: string) {
  const { scoped, rootTokens, skipped } = localCss(raw);
  return { applied: !!(scoped || rootTokens), skipped };
}

export function applyPlayerCustomCss(cfg: PlayerCustomConfig): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const vars = {
    '--fp-cover-radius': cfg.layout.coverRadius + 'px',
    ...(cfg.layout.fontFamily === 'inherit' ? {} : { '--fp-font': FONT_STACKS[cfg.layout.fontFamily] }),
    ...(cfg.app.fontFamily === 'inherit' ? {} : {
      '--font-ui': FONT_STACKS[cfg.app.fontFamily],
      '--font-display': FONT_STACKS[cfg.app.fontFamily],
    }),
    ...(cfg.app.radius === null ? {} : {
      '--mora-radius': cfg.app.radius + 'px',
      '--radius-card': cfg.app.radius + 'px',
      '--radius-panel': cfg.app.radius + 'px',
      '--radius-art': cfg.app.radius + 'px',
    }),
    ...(cfg.app.glassBlur == null ? {} : {
      '--mora-glass-blur': cfg.app.glassBlur + 'px',
    }),
    ...(cfg.app.ambientIntensity == null ? {} : {
      '--mora-ambient-strength': (cfg.app.ambientIntensity / 100).toFixed(2),
    }),
    ...accentVars(cfg.customVars),
  };
  document.documentElement.setAttribute('data-mora-personalized', '');
  document.documentElement.toggleAttribute('data-app-radius', cfg.app.radius !== null);
  let el = document.getElementById(STYLE_EL_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_EL_ID;
    document.head.appendChild(el);
  }
  // The editor is portalled outside #root so a theme can always be repaired.
  const { scoped, rootTokens } = localCss(cfg.customCss);
  const home = {
    ...(cfg.home.accent ? scopedAccentVars(cfg.home.accent) : {}),
    ...(cfg.home.fontFamily && cfg.home.fontFamily !== 'inherit' ? {
      '--font-ui': FONT_STACKS[cfg.home.fontFamily],
      '--font-display': FONT_STACKS[cfg.home.fontFamily],
      'font-family': 'var(--font-ui)',
    } : {}),
  };
  const lightHome = cfg.home.accent
    ? '.home-page { --accent-soft: color-mix(in srgb, var(--accent) 45%, black); }'
    : '';
  const combined = ':root[data-mora-personalized] {\n' + declarations(vars) + '\n}\n'
    + (Object.keys(home).length ? '.home-page {\n' + declarations(home) + '\n}\n' : '')
    + (lightHome ? ':root[data-theme="light"] ' + lightHome + '\n' : '')
    + (cfg.layout.accent ? '.full-player {\n' + declarations(scopedAccentVars(cfg.layout.accent)) + '\n}\n' : '')
    + rootTokens
    + (scoped ? '\n@scope (#root, [data-mora-app-overlay]) {\n' + scoped + '\n}' : '');
  if (el.textContent !== combined) el.textContent = combined;
}

export function savePlayerCustom(next: PlayerCustomConfig): PlayerCustomConfig {
  const clean = sanitizePlayerCustom(next);
  appearanceRevision++;
  setPlayerCustom(clean);
  saveDesktopAppearance(clean);
  return clean;
}

function setPlayerCustom(clean: PlayerCustomConfig): void {
  currentConfig = clean;
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
    } catch { /* ignore quota */ }
  }
  applyPlayerCustomCss(clean);
  for (const fn of listeners) fn();
}

export function applyPlayerPreset(presetId: Exclude<PlayerPresetId, 'custom'>): PlayerCustomConfig {
  const p = PLAYER_PRESETS[presetId];
  return savePlayerCustom({
    ...currentConfig,
    preset: presetId,
    scrubberStyle: p.scrubberStyle,
    layout: {
      ...p.layout,
      showRoomOverlay: currentConfig.layout.showRoomOverlay,
      accent: currentConfig.layout.accent,
      controlsOrder: [...p.layout.controlsOrder, ...currentConfig.layout.controlsOrder.filter((id) => id.startsWith('custom-'))],
      hiddenBlocks: currentConfig.layout.hiddenBlocks.filter((id) => id.startsWith('custom-')),
    },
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('Expected a theme object');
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
