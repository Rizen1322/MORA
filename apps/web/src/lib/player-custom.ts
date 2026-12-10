import { useSyncExternalStore } from 'react';
import { desktop } from './desktop.ts';
import { deriveDynamicAccent, relativeLuminance } from './color.ts';

import { normaliseBlockFrame, type BlockFrames } from './responsive-layout.ts';

export type PlayerPresetId = 'studio' | 'yandex-clean' | 'vinyl-club' | 'minimal' | 'neon-studio' | 'warm-analog' | 'custom';
export type ScrubberStyle = 'bar' | 'waveform' | 'minimal';
export type CoverPosition = 'left' | 'right' | 'center' | 'ambient';
const PATTERN_BACKDROPS = ['gradient-ascii', 'neon-glyphs', 'pattern-waves', 'micro-slats'] as const;
export type PatternBackdropStyle = (typeof PATTERN_BACKDROPS)[number];
export type BackdropStyle = 'shader' | 'cover' | 'amoled' | 'spectrum' | 'aurora' | PatternBackdropStyle;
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
  featured: 'Продолжить прослушивание',
  waveShortcut: 'Карточка Моей волны',
  recent: 'Недавнее прослушивание',
  forYou: 'Для тебя',
  shortcuts: 'Быстрые ссылки',
  liked: 'Любимое',
  playlists: 'Плейлисты',
  albums: 'Альбомы',
  forgotten: 'Давно не звучали',
  import: 'Добавление музыки',
} as const;

export const WAVE_BLOCKS = { source: 'Источник', tuning: 'Настроить звучание', onAir: 'В эфире', upNext: 'На подходе', about: 'Как собирается подборка' } as const;
export const SIDEBAR_BLOCKS = { primary: 'Главная, поиск и Волна', library: 'Медиатека, любимое и статистика', playlists: 'Список плейлистов' } as const;
export const DOCK_BLOCKS = { track: 'Обложка и текущий трек', playback: 'Воспроизведение и прогресс', tools: 'Очередь и действия' } as const;
export const AREA_BLOCKS = { player: PLAYER_BLOCKS, home: HOME_BLOCKS, wave: WAVE_BLOCKS, sidebar: SIDEBAR_BLOCKS, dock: DOCK_BLOCKS };
export type LayoutArea = keyof typeof AREA_BLOCKS;
export type BlockId = keyof typeof PLAYER_BLOCKS | keyof typeof HOME_BLOCKS | WaveBlockId | keyof typeof SIDEBAR_BLOCKS | keyof typeof DOCK_BLOCKS | CustomBlockId;
type BlockPlacement<T extends BlockId = BlockId> = { order: T[]; hidden: T[] };

export const SIDEBAR_OPTIONAL_ITEMS = ['wave', 'liked', 'stats'] as const;
export type SidebarOptionalItemId = typeof SIDEBAR_OPTIONAL_ITEMS[number];
export type PlayerBlockId = keyof typeof PLAYER_BLOCKS;
export type HomeBlockId = keyof typeof HOME_BLOCKS;
export type WaveBlockId = keyof typeof WAVE_BLOCKS;
export type CustomBlockId = `custom-${string}`;

export interface CustomBlock {
  id: CustomBlockId;
  area: Exclude<LayoutArea, 'dock'>;
  title: string;
  text: string;
  href?: string;
}

export interface PlayerCustomLayout {
  coverPosition: CoverPosition;
  coverRadius: number;
  controlsOrder: (PlayerBlockId | CustomBlockId)[];
  hiddenBlocks: (PlayerBlockId | CustomBlockId)[];
  showCover?: boolean;
  showVinyl: boolean;
  showAutomixPill: boolean;
  showBackdrop: boolean;
  backdropStyle?: BackdropStyle;
  backdropReaction?: number;
  showVolume: boolean;
  showControlPanel: boolean;
  showRoomOverlay?: boolean;
  fontFamily: PlayerFontFamily;
  accent?: string | null;
}

export interface PlayerCustomConfig {
  version: 2;
  preset: PlayerPresetId;
  scrubberStyle: ScrubberStyle;
  layout: PlayerCustomLayout;
  home: BlockPlacement<HomeBlockId | CustomBlockId> & { fontFamily?: PlayerFontFamily; accent?: string | null };
  wave: BlockPlacement<WaveBlockId | CustomBlockId>;
  sidebar: BlockPlacement<keyof typeof SIDEBAR_BLOCKS | CustomBlockId> & { hiddenItems: SidebarOptionalItemId[] };
  dock: BlockPlacement<keyof typeof DOCK_BLOCKS> & { showMixControls: boolean; showNextPreview: boolean; showVolume: boolean };
  app: {
    fontFamily: PlayerFontFamily;
    radius: number | null;
    glassBlur?: number | null;
    ambientIntensity?: number | null;
    showRoomReactions?: boolean;
  };
  blocks: CustomBlock[];
  frames?: BlockFrames;
  customCss: string;
  cssEnabled: boolean;
  customVars: Record<string, string>;
}

const STORAGE_KEY = 'mora.playerCustom.v1';
const PENDING_KEY = STORAGE_KEY + '.pending';
const STYLE_EL_ID = 'mora-custom-player-css';
const ALL_BLOCKS = Object.keys(PLAYER_BLOCKS) as PlayerBlockId[];
const ALL_HOME_BLOCKS = Object.keys(HOME_BLOCKS) as HomeBlockId[];
const ALL_WAVE_BLOCKS = Object.keys(WAVE_BLOCKS) as WaveBlockId[];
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
  version: 2,
  preset: 'studio',
  scrubberStyle: PLAYER_PRESETS.studio.scrubberStyle,
  layout: { ...PLAYER_PRESETS.studio.layout, controlsOrder: [...PLAYER_PRESETS.studio.layout.controlsOrder] },
  home: { order: ALL_HOME_BLOCKS, hidden: [] },
  wave: { order: ALL_WAVE_BLOCKS, hidden: [] },
  sidebar: { order: Object.keys(SIDEBAR_BLOCKS) as (keyof typeof SIDEBAR_BLOCKS)[], hidden: [], hiddenItems: [] },
  dock: { order: Object.keys(DOCK_BLOCKS) as (keyof typeof DOCK_BLOCKS)[], hidden: [], showMixControls: true, showNextPreview: false, showVolume: true },
  app: { fontFamily: 'inherit', radius: null, glassBlur: null, ambientIntensity: null, showRoomReactions: true },
  blocks: [],
  customCss: '',
  cssEnabled: true,
  customVars: {},
};

export const AI_STYLE_PROMPT_TEMPLATE = `Ты дизайнер темы для десктопного музыкального приложения MORA, редактор оформления V2. Ниже пользователь опишет стиль. Верни один результат без Markdown и без объяснений.

ВЫБЕРИ ФОРМАТ
• Если меняется внешний вид — верни CSS. Если дан текущий CSS, сохрани правила, к которым запрос не относится: применение заменяет предыдущую таблицу стилей.
• Если меняются порядок, видимость или настройки фона — верни полный JSON V2 на основе приложенного снимка. Сохрани поля, существующие блоки и CSS, которых запрос не касается. Не придумывай компоненты и маршруты.

CSS: ИСПОЛЬЗУЙ РЕАЛЬНЫЕ ТОКЕНЫ И СОСТОЯНИЯ
• :root: --bg, --surface-1, --surface-2, --text, --text-2, --line, --accent, --accent-soft, --on-accent, --radius-card, --radius-panel, --font-ui, --font-display, --dock-bg и --menu-bg.
• Плеер: --fp-cover-radius, --fp-panel-radius, --fp-panel-bg, --fp-panel-border, --fp-panel-shadow, --fp-vinyl-label, --fp-vinyl-outer, --fp-vinyl-groove.
• Кнопки: --btn-primary-bg, --btn-primary-hover, --play-circle-bg. Если задаёшь свой цвет/градиент кнопки, проверь контраст --on-accent на всём фоне (4.5:1 для текста). Не трогай фокус и disabled; ограничивай hover через :hover:not(:disabled).
• Селекторы: .app, .titlebar, .sidebar, .home-page, .wave-hero, .track-row, .card, .btn, .icon-btn, .menu, .player-bar, .mini-player, .full-player, .fp-info, .fp-art .cover, .play-circle, .simple-seek-fill, .wf-seekbar. Для точных блоков: [data-player-block], [data-home-block], [data-wave-block], [data-sidebar-block], [data-dock-block], [data-custom-block="custom-note"].
• Используй обычные плоские правила. Допустимы цвет, фон, цвет и стиль рамки, радиус, тень, шрифт и декоративные свойства текста. Не меняй геометрию, display, opacity, position, transform, порядок и анимации. Никаких URL, внешних шрифтов, @import, JS, !important. Для select меняй background-color, не background: так сохранится стрелка.
Пример: :root { --accent: #ff6b8b; --radius-card: 14px; } .full-player .fp-info { background-color: #111820; }

JSON V2: ИЗМЕНЯЙ ТОЛЬКО НУЖНОЕ
• layout.controlsOrder / layout.hiddenBlocks: meta, automix, scrubber, transport, extras, next.
• home.order / home.hidden: greeting, featured, waveShortcut, recent, forYou, shortcuts, liked, playlists, albums, forgotten, import.
• sidebar.order / sidebar.hidden: primary, library, playlists. Ссылка на настройки закреплена.
• dock.order / dock.hidden: track, playback, tools. Встроенный блок скрывай через hidden, не удаляй из order.
• layout: coverPosition = left/right/center/ambient; showCover, showVinyl, showBackdrop — boolean; backdropStyle = shader/cover/amoled/spectrum/aurora/gradient-ascii/neon-glyphs/pattern-waves/micro-slats; backdropReaction = 0–100.
• wave.order / wave.hidden: source, tuning, onAir, upNext, about.
• frames — необязательные размеры по зонам и ID: {"home":{"featured":{"span":8,"column":3,"height":180}}}. span/column/row — ширина, колонка и ряд 12-колоночной сетки; height — минимальная высота, либо точная высота с fixedHeight: true. Узкие окна складывают блоки в колонку.
• blocks: {"id":"custom-note","area":"player","title":"Заголовок","text":"Текст","href":"#/library"}. area: player/home/wave/sidebar; href необязателен. Добавь id в порядок той же зоны. Чтобы удалить свой блок, убери его из blocks и из порядка/скрытых. Оставь version: 2.

МОИ ПОЖЕЛАНИЯ: [замени этот текст своим описанием]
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
    if (area !== 'player' && area !== 'home' && area !== 'wave' && area !== 'sidebar') continue;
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
  return !/\\|\/\*|(?:url|src|(?:-webkit-)?image-set|image|attr|paint)\s*\(/i.test(value);
}

/** Cosmetic-only allowlist: layout, positioning and hit-testing are owned by the app. */
const SAFE_CSS_PROPERTY = /^(?:color|background(?:-.+)?|border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?-(?:color|style)|border-(?:radius|(?:top|bottom)-(?:left|right)-radius|(?:start|end)-(?:start|end)-radius)|box-shadow|text-shadow|font-(?:family|weight|style)|text-decoration(?:-.+)?|accent-color|fill|stroke|outline-(?:color|style)|caret-color)$/i;
/** Shell geometry and runtime signals are owned by the app. */
const LAYOUT_VAR = /^--(?:sidebar-w|queue-w|player-h|tab-h|mini-h|gutter|titlebar-h|app-height|app-width|track-list-row-height|safe-|layout-(?:span|column|row|height|min-height)|fp-panel-padding|dock-custom-|beat$|band$|backdrop-pulse$|crosshair-)/i;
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
  const coverPosition = lay?.coverPosition === 'left' || lay?.coverPosition === 'right' || lay?.coverPosition === 'center' || lay?.coverPosition === 'ambient'
    ? lay.coverPosition
    : base.layout.coverPosition;
  const backdropStyle: BackdropStyle = lay?.backdropStyle === 'cover' || lay?.backdropStyle === 'spectrum' || lay?.backdropStyle === 'amoled' || lay?.backdropStyle === 'shader' || lay?.backdropStyle === 'aurora' || isPatternBackdropStyle(lay?.backdropStyle)
    ? lay.backdropStyle
    : base.layout.backdropStyle ?? 'shader';
  const blocks = sanitizeBlocks(r.blocks);
  const controlIds = [...base.layout.controlsOrder, ...blocks.filter((block) => block.area === 'player').map((block) => block.id)];
  const homeIds = [...ALL_HOME_BLOCKS, ...blocks.filter((block) => block.area === 'home').map((block) => block.id)];
  let homeOrder = sanitizeIds(r.home?.order, homeIds);
  // The greeting used to sit outside the editor, always above the other sections.
  if (!homeOrder.includes('greeting')) homeOrder.unshift('greeting');
  const hadWaveShortcut = homeOrder.includes('waveShortcut');
  const homeHidden = sanitizeIds(r.home?.hidden, homeIds);
  if (homeOrder.length === PREVIOUS_HOME_ORDER.length && PREVIOUS_HOME_ORDER.every((id, index) => id === homeOrder[index])) {
    homeOrder = ALL_HOME_BLOCKS;
  }
  if (!homeOrder.includes('waveShortcut')) homeOrder = homeOrder.includes('featured')
    ? homeOrder.flatMap(id => id === 'featured' ? [id, 'waveShortcut'] : [id])
    : [...homeOrder, 'waveShortcut'];
  const place = <T extends BlockId>(raw: BlockPlacement<T> | undefined, ids: T[]): BlockPlacement<T> => ({
    order: [...new Set([...sanitizeIds(raw?.order, ids), ...ids])],
    hidden: sanitizeIds(raw?.hidden, ids),
  });
  const frames: BlockFrames = {};
  for (const area of Object.keys(AREA_BLOCKS) as LayoutArea[]) {
    for (const id of [...Object.keys(AREA_BLOCKS[area]), ...blocks.filter(block => block.area === area).map(block => block.id)] as BlockId[]) {
      const frame = normaliseBlockFrame(area, r.frames?.[area]?.[id]);
      if (frame) (frames[area] ??= {})[id] = frame;
    }
  }
  const customVars: Record<string, string> = {};
  if (r.customVars && typeof r.customVars === 'object') {
    for (const [k, v] of Object.entries(r.customVars)) {
      if (/^--[a-zA-Z0-9_-]+$/.test(k) && isSafeVar(k) && typeof v === 'string' && v.length < 320 && isLocalCssValue(v) && !/[;{}<>]/.test(v) && (k !== '--accent' || typeof CSS === 'undefined' || CSS.supports('color', v))) {
        customVars[k] = v;
      }
    }
  }
  const customCss = typeof r.customCss === 'string' ? r.customCss.slice(0, 32000) : '';
  return {
    version: 2,
    preset,
    scrubberStyle,
    layout: {
      coverPosition,
      coverRadius: radiusChoice(lay?.coverRadius, 36) ?? base.layout.coverRadius,
      fontFamily: fontChoice(lay?.fontFamily ?? base.layout.fontFamily),
      accent: accentChoice(lay?.accent),
      controlsOrder: [...new Set([...sanitizeIds(lay?.controlsOrder, controlIds), ...controlIds])],
      hiddenBlocks: sanitizeIds(lay?.hiddenBlocks, controlIds),
      showCover: boolChoice(lay?.showCover, true),
      backdropReaction: radiusChoice(lay?.backdropReaction, 100) ?? 65,
      showVinyl: boolChoice(lay?.showVinyl, base.layout.showVinyl),
      showAutomixPill: boolChoice(lay?.showAutomixPill, base.layout.showAutomixPill),
      showBackdrop: boolChoice(lay?.showBackdrop, base.layout.showBackdrop),
      backdropStyle,
      showVolume: boolChoice(lay?.showVolume, base.layout.showVolume),
      showControlPanel: boolChoice(lay?.showControlPanel, base.layout.showControlPanel),
      showRoomOverlay: boolChoice(lay?.showRoomOverlay, true),
    },
    home: { ...place(r.home, homeIds), order: [...new Set([...homeOrder, ...homeIds])],
      hidden: !hadWaveShortcut && homeHidden.includes('featured') && !homeHidden.includes('waveShortcut') ? [...homeHidden, 'waveShortcut'] : homeHidden,
      fontFamily: fontChoice(r.home?.fontFamily), accent: accentChoice(r.home?.accent) },
    wave: place(r.wave, [...ALL_WAVE_BLOCKS, ...blocks.filter(block => block.area === 'wave').map(block => block.id)]),
    sidebar: {
      ...place({ order: Array.isArray(r.sidebar?.order) ? r.sidebar.order.map(id => String(id) === 'listen' ? 'primary' : String(id) === 'collection' ? 'library' : id) : [], hidden: r.sidebar?.hidden ?? [] },
        [...DEFAULT_PLAYER_CUSTOM.sidebar.order, ...blocks.filter(block => block.area === 'sidebar').map(block => block.id)]),
      hiddenItems: sanitizeIds(r.sidebar?.hiddenItems ?? r.sidebar?.hidden, [...SIDEBAR_OPTIONAL_ITEMS]),
    },
    dock: { ...place(r.dock, DEFAULT_PLAYER_CUSTOM.dock.order), showMixControls: boolChoice(r.dock?.showMixControls, true),
      showNextPreview: boolChoice(r.dock?.showNextPreview, false), showVolume: boolChoice(r.dock?.showVolume, true) },
    app: {
      fontFamily: fontChoice(r.app?.fontFamily),
      radius: radiusChoice(r.app?.radius, 36),
      glassBlur: radiusChoice(r.app?.glassBlur, 32),
      ambientIntensity: radiusChoice(r.app?.ambientIntensity, 100),
      showRoomReactions: boolChoice(r.app?.showRoomReactions, true),
    },
    blocks,
    ...(Object.keys(frames).length ? { frames } : {}),
    customCss,
    cssEnabled: boolChoice(r.cssEnabled, true),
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

const accentInkCache = new Map<string, string>();
function accentInk(value: string): string {
  const cached = accentInkCache.get(value);
  if (cached) return cached;
  const ctx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  if (!ctx) return '#090e0c';
  ctx.fillStyle = value.replace(/\s*!important$/i, '');
  const color = ctx.fillStyle;
  let rgb: number[];
  if (/^#[0-9a-f]{6}$/i.test(color)) rgb = color.slice(1).match(/../g)!.map(char => parseInt(char, 16));
  else {
    ctx.fillRect(0, 0, 1, 1);
    rgb = Array.from(ctx.getImageData(0, 0, 1, 1).data);
  }
  const ink = relativeLuminance([rgb[0], rgb[1], rgb[2]]) > .179 ? '#090e0c' : '#ffffff';
  if (accentInkCache.size >= 64) accentInkCache.clear();
  accentInkCache.set(value, ink);
  return ink;
}

function accentVars(vars: Record<string, string>): Record<string, string> {
  if (!vars['--accent']) return vars;
  return {
    '--mora-accent-override': 'var(--accent)',
    '--mora-accent-soft-override': 'var(--accent-soft)',
    '--mora-on-accent-override': 'var(--on-accent)',
    '--on-accent': accentInk(vars['--accent']),
    '--accent-soft': 'color-mix(in srgb, var(--accent) 72%, white)',
    '--accent-wash': 'color-mix(in srgb, var(--accent) 18%, transparent)',
    '--btn-primary-bg': 'var(--accent)',
    '--btn-primary-hover': 'color-mix(in srgb, var(--accent) 90%, var(--on-accent))',
    '--btn-primary-shadow': '0 10px 24px -10px var(--accent)',
    '--play-circle-bg': 'var(--accent)',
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

// Split only top-level commas; :is(), attributes and quoted strings may contain commas.
function splitSelectors(text: string): string[] {
  const selectors: string[] = [];
  let depth = 0, start = 0, quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && !depth) { selectors.push(text.slice(start, i).trim()); start = i + 1; }
  }
  return [...selectors, text.slice(start).trim()];
}

function localCss(raw: string): { scoped: string; rootTokens: string; skipped: string[] } {
  if (!raw.trim() || typeof CSSStyleSheet === 'undefined') return { scoped: '', rootTokens: '', skipped: [] };
  const sheet = new CSSStyleSheet();
  const skipped = new Set<string>();
  const source = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  if (/(?:^|[;{}])\s*@import\b/i.test(source)) skipped.add('@import');
  sheet.replaceSync(source);
  // CSSOM parses in a detached sheet; nothing is loaded or attached before filtering.
  const rootSelector = /^(?::root|html|body)((?:\[[^\]]+\]|\.[\w-]+)*)$/i;
  function clean(rules: CSSRuleList, tokensOnly: boolean): string {
    return Array.from(rules, rule => {
      if (rule instanceof CSSStyleRule) {
        const selectors = splitSelectors(rule.selectorText);
        const normal: Record<string, string> = {}, tokens: Record<string, string> = {};
        for (const name of Array.from(rule.style)) {
          const value = rule.style.getPropertyValue(name).trim();
          const custom = name.startsWith('--') && isSafeVar(name);
          if (!(custom || SAFE_CSS_PROPERTY.test(name)) || !isLocalCssValue(value)) { skipped.add(name); continue; }
          if (name === '--accent' && !CSS.supports('color', value)) { skipped.add(name); continue; }
          const cleanValue = value + (rule.style.getPropertyPriority(name) ? ' !important' : '');
          (custom ? tokens : normal)[name] = cleanValue;
        }
        if (rule.cssRules?.length) skipped.add('nested CSS');
        const declarationsFor = (selector: string) => {
          const root = rootSelector.exec(selector);
          if (tokensOnly) return root && Object.keys(tokens).length ? `:root[data-mora-personalized]${root[1]} { ${declarations(accentVars(tokens))} }` : '';
          const body = declarations(root ? normal : { ...normal, ...accentVars(tokens) });
          if (!body) return '';
          if (root) return root[1] ? `${selector.startsWith('body') ? 'body' : ':root'}${root[1]} .app { ${body} }` : `.app, [data-mora-app-overlay] { ${body} }`;
          return `${selector} { ${body} }`;
        };
        return selectors.map(declarationsFor).filter(Boolean).join('\n');
      }
      const header = rule.cssText.split('{', 1)[0].trim();
      if (rule instanceof CSSGroupingRule && /^@(media|supports|container)\b/i.test(header)) {
        const body = clean(rule.cssRules, tokensOnly);
        return body ? `${header} {\n${body}\n}` : '';
      }
      skipped.add(header.split(/\s/)[0] || 'rule');
      return '';
    }).filter(Boolean).join('\n');
  }
  const scoped = clean(sheet.cssRules, false), rootTokens = clean(sheet.cssRules, true);
  if (!scoped && !rootTokens && source.trim() && !skipped.size) skipped.add('syntax');
  return { scoped, rootTokens, skipped: [...skipped] };
}

export function sanitizeScopedCss(raw: string): { scoped: string; rootTokens: string; skipped: string[] } {
  try { return localCss(raw); }
  catch { return { scoped: '', rootTokens: '', skipped: ['syntax'] }; }
}

export function inspectPlayerCss(raw: string) {
  const { scoped, rootTokens, skipped } = sanitizeScopedCss(raw);
  return { applied: !!(scoped || rootTokens), skipped };
}

let compiledCss: { source: string; result: ReturnType<typeof sanitizeScopedCss> } | undefined;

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
  const source = cfg.cssEnabled ? cfg.customCss : '';
  if (compiledCss?.source !== source) compiledCss = { source, result: sanitizeScopedCss(source) };
  const { scoped, rootTokens } = compiledCss.result;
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.keys(parsed).some(key => key in DEFAULT_PLAYER_CUSTOM)) throw new TypeError('Expected a theme object');
  if (parsed.version !== undefined && parsed.version !== 1 && parsed.version !== 2) throw new TypeError('Unsupported theme version');
  return sanitizePlayerCustom({ ...parsed, preset: parsed.preset ?? 'custom' });
}

export function getBlockPlacement(cfg: PlayerCustomConfig, area: LayoutArea): BlockPlacement {
  return area === 'player' ? { order: cfg.layout.controlsOrder, hidden: cfg.layout.hiddenBlocks } : { order: cfg[area].order, hidden: cfg[area].hidden };
}

export function setBlockPlacement(cfg: PlayerCustomConfig, area: LayoutArea, placement: BlockPlacement): PlayerCustomConfig {
  return sanitizePlayerCustom(area === 'player'
    ? { ...cfg, preset: 'custom', layout: { ...cfg.layout, controlsOrder: placement.order, hiddenBlocks: placement.hidden } }
    : { ...cfg, [area]: { ...cfg[area], ...placement } });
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
