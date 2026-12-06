import { useSyncExternalStore } from 'react';

export type PluginWidgetSlot = 'player' | 'home' | 'player-bar';

export interface MoraPluginWidget {
  slot: PluginWidgetSlot;
  title: string;
  template: string;
  href?: string;
}

export interface MoraPlugin {
  id: string;
  name: string;
  version: string;
  author?: string;
  description: string;
  enabled: boolean;
  createdAt: number;
  css?: string;
  widget?: MoraPluginWidget;
  script?: string;
}

export interface PluginRuntimeState {
  widgetText?: string;
  error?: string | null;
}

const STORAGE_KEY = 'mora.plugins.v1';
const UNSAFE_MODE_KEY = 'mora.plugins.unsafeScripts.v1';
const VALID_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
const VALID_SLOTS: ReadonlySet<PluginWidgetSlot> = new Set(['player', 'home', 'player-bar']);

export const STARTER_PLUGINS: ReadonlyArray<Omit<MoraPlugin, 'enabled' | 'createdAt'>> = [
  {
    id: 'bpm-studio-badge',
    name: 'Живой BPM и прогресс',
    version: '1.0.0',
    author: 'MORA',
    description: 'Компактная плашка в полноэкранном плеере с темпом трека, тональностью и таймером.',
    widget: {
      slot: 'player',
      title: 'Студийный статус',
      template: '{{bpm}} BPM · {{key}} · {{time}} / {{duration}}',
    },
    css: '[data-plugin-id="bpm-studio-badge"] { border-color: color-mix(in srgb, var(--accent) 32%, transparent); }',
  },
  {
    id: 'sleep-timer-30',
    name: 'Таймер сна (30 минут)',
    version: '1.0.0',
    author: 'MORA',
    description: 'Обратный отсчёт на 30 минут с автоматической паузой воспроизведения и уведомлением.',
    widget: {
      slot: 'player-bar',
      title: 'Сон',
      template: '30:00',
    },
    script: `let left = 30 * 60;
const render = () => {
  const m = String(Math.floor(left / 60)).padStart(2, '0');
  const s = String(left % 60).padStart(2, '0');
  api.setWidgetText(m + ':' + s);
};
render();
api.setInterval(() => {
  if (api.getPlayer().status !== 'playing') return;
  left = Math.max(0, left - 1);
  render();
  if (left === 0) {
    api.pause();
    api.toast('Таймер сна сработал — музыка поставлена на паузу');
    left = 30 * 60;
  }
}, 1000);`,
  },
  {
    id: 'session-milestone',
    name: 'Счётчик треков сессии',
    version: '1.0.0',
    author: 'MORA',
    description: 'Считает прослушанные за сессию треки на Главной и поздравляет каждые 10 треков.',
    widget: {
      slot: 'home',
      title: 'Сессия прослушивания',
      template: 'Загружаем счётчик…',
      href: '#/stats',
    },
    script: `let count = Number(api.storage.get('count') || 0);
const show = () => api.setWidgetText('Прослушано треков: ' + count);
show();
api.onTrackChange((track) => {
  if (!track) return;
  count += 1;
  api.storage.set('count', String(count));
  show();
  if (count % 10 === 0) {
    api.toast('Юбилей сессии: ' + count + ' треков!');
  }
});`,
  },
];

export const AI_PLUGIN_PROMPT_TEMPLATE = `Ты создаёшь плагин для музыкального приложения MORA.
Ниже — точный формат JSON и песочница API. Пользователь опишет идею плагина в конце, а ты должен вернуть ОДИН валидный JSON-объект плагина без лишнего текста вокруг (или в одном \`\`\`json блоке).

СХЕМА MORA PLUGIN (JSON)
{
  "id": "my-cool-plugin",           // строго латиница a-z, цифры 0-9 и дефис, 2..41 символ
  "name": "Название плагина",        // до 60 символов
  "version": "1.0.0",
  "author": "Автор",
  "description": "Что делает плагин (до 240 символов)",
  "widget": {                        // необязательно: встроенный виджет в UI
    "slot": "player",                // "player" (полный плеер) | "home" (главная) | "player-bar" (нижний бар)
    "title": "Заголовок",
    "template": "{{bpm}} BPM · {{artist}}", // плейсхолдеры обновляются в реальном времени
    "href": "#/room"                 // необязательная внутренняя ссылка вида "#/..."
  },
  "css": "[data-plugin-id=\\"my-cool-plugin\\"] { border-color: var(--accent); }",
  "script": "/* JS-код внутри песочницы с доступом к объекту api */"
}

ДОСТУПНЫЕ ПЛЕЙСХОЛДЕРЫ В widget.template
- {{title}}, {{artist}}, {{album}} — текущий трек
- {{bpm}}, {{key}} — темп и тональность трека (если определены)
- {{status}} — состояние (playing, paused, buffering, idle)
- {{time}}, {{duration}}, {{progress}} — текущее время (MM:SS), длительность, процент (42%)
- {{roomCode}}, {{roomMembers}}, {{queueCount}} — код комнаты Listen Together, число участников, длина очереди
- {{liked}} — "да" или "нет"

API ВНУТРИ script (доступен только объект \`api\`, без window/document/fetch/localStorage):
- api.getTrack() -> { id, title, artist, album, bpm, key, duration, reaction } | null
- api.getPlayer() -> { status, position, duration, volume, queueLength }
- api.getRoom() -> { code, membersCount, queueCount, isHost } | null
- api.onTrackChange(fn) -> подписывает callback(track) на смену трека (возвращает unsubscribe)
- api.onPlaybackTick(fn) -> подписывает callback(player) на обновления плеера
- api.toast(text, kind?) -> показывает уведомление ('info' | 'success' | 'error')
- api.play(), api.pause(), api.toggle(), api.next(), api.prev() -> управление воспроизведением
- api.seek(seconds), api.setVolume(0..1) -> перемотка и громкость
- api.setWidgetText(text) -> динамически обновляет текст виджета плагина (перекрывает template)
- api.setCssVar("--accent", "#ff6b8b") -> задаёт безопасную CSS-переменную (передавайте "" для сброса)
- api.storage.get(key) / api.storage.set(key, val) -> изолированное хранилище плагина
- api.setInterval(fn, ms) / api.setTimeout(fn, ms) -> таймеры с автоочисткой при выключении плагина

ПРАВИЛА БЕЗОПАСНОСТИ ДЛЯ CSS И SCRIPT
1. В css запрещены @import, url(), position/display/width/height/transform — только цвета, границы, тени, шрифты и переменные.
2. В script нельзя обращаться к window, document, fetch, WebSocket, eval, Function, localStorage — работай только через \`api\`.
3. Названия, тексты и описания пиши на русском языке, аккуратно и лаконично.

ПРИМЕР 1 (Виджет + скрипт)
{
  "id": "bpm-highlight",
  "name": "Энергия трека",
  "version": "1.0.0",
  "author": "Community",
  "description": "Меняет акцент интерфейса под темп текущего трека и показывает энергию.",
  "widget": {
    "slot": "player",
    "title": "Энергия",
    "template": "{{bpm}} BPM · {{progress}}"
  },
  "script": "const sync = (t) => { if (!t || !t.bpm) { api.setCssVar('--accent', ''); return; } api.setCssVar('--accent', t.bpm >= 128 ? '#ff6b8b' : t.bpm >= 100 ? '#f5c86e' : '#4ade9a'); api.setWidgetText((t.bpm >= 128 ? 'Высокий темп ' : 'Спокойный грув ') + Math.round(t.bpm) + ' BPM'); }; sync(api.getTrack()); api.onTrackChange(sync);"
}

МОЯ ИДЕЯ ПЛАГИНА (допиши здесь):
Сделай полезный мини-плагин для MORA: `;

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json|js|javascript)?\s*\n([\s\S]*?)\n```$/i);
  return match ? match[1].trim() : trimmed;
}

export function sanitizePlugin(raw: unknown, existingCreatedAt?: number): MoraPlugin {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Plugin must be a JSON object');
  }
  const obj = raw as Partial<MoraPlugin>;
  const id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
  if (!VALID_ID.test(id)) {
    throw new Error('Plugin "id" must contain 2–41 lowercase letters, digits, or hyphens (e.g. "my-plugin")');
  }
  const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 60) : '';
  if (!name) {
    throw new Error('Plugin "name" is required');
  }
  const version = typeof obj.version === 'string' && obj.version.trim()
    ? obj.version.trim().slice(0, 24)
    : '1.0.0';
  const author = typeof obj.author === 'string' && obj.author.trim()
    ? obj.author.trim().slice(0, 48)
    : undefined;
  const description = typeof obj.description === 'string'
    ? obj.description.trim().slice(0, 240)
    : '';
  const css = typeof obj.css === 'string' && obj.css.trim()
    ? obj.css.slice(0, 16000)
    : undefined;
  const script = typeof obj.script === 'string' && obj.script.trim()
    ? obj.script.slice(0, 16000)
    : undefined;

  let widget: MoraPluginWidget | undefined;
  if (obj.widget && typeof obj.widget === 'object' && !Array.isArray(obj.widget)) {
    const slot = VALID_SLOTS.has(obj.widget.slot as PluginWidgetSlot)
      ? obj.widget.slot as PluginWidgetSlot
      : 'player';
    const title = typeof obj.widget.title === 'string' ? obj.widget.title.trim().slice(0, 60) : name;
    const template = typeof obj.widget.template === 'string' ? obj.widget.template.slice(0, 600) : '';
    const href = typeof obj.widget.href === 'string' && /^#\/(?!\/)[^\s<>"\\]{0,300}$/.test(obj.widget.href)
      ? obj.widget.href
      : undefined;
    if (title || template) {
      widget = { slot, title, template, ...(href ? { href } : {}) };
    }
  }

  return {
    id,
    name,
    version,
    ...(author ? { author } : {}),
    description,
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    createdAt: typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt)
      ? obj.createdAt
      : (existingCreatedAt ?? Date.now()),
    ...(css ? { css } : {}),
    ...(widget ? { widget } : {}),
    ...(script ? { script } : {}),
  };
}

export function importPluginJson(raw: string): MoraPlugin {
  const cleaned = stripCodeFences(raw);
  const parsed = JSON.parse(cleaned);
  return sanitizePlugin(parsed);
}

export function exportPluginJson(plugin: MoraPlugin): string {
  const { enabled: _enabled, createdAt: _createdAt, ...rest } = plugin;
  return JSON.stringify(rest, null, 2);
}

export function renderPluginTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => (
    Object.hasOwn(vars, key) ? vars[key] : '—'
  ));
}

function loadStoredPlugins(): MoraPlugin[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const list: MoraPlugin[] = [];
    for (const item of parsed) {
      try {
        const plugin = sanitizePlugin(item);
        if (!seen.has(plugin.id)) {
          seen.add(plugin.id);
          list.push(plugin);
        }
      } catch { /* skip malformed stored entry */ }
    }
    return list;
  } catch {
    return [];
  }
}

let plugins: MoraPlugin[] = loadStoredPlugins();
let runtimeState: Record<string, PluginRuntimeState> = {};
let unsafeScripts: boolean = (() => {
  if (typeof localStorage === 'undefined') return false;
  try { return localStorage.getItem(UNSAFE_MODE_KEY) === '1'; } catch { return false; }
})();
const pluginListeners = new Set<() => void>();
const runtimeListeners = new Set<() => void>();
const unsafeListeners = new Set<() => void>();

export function getPluginUnsafeScripts(): boolean {
  return unsafeScripts;
}

export function setPluginUnsafeScripts(enabled: boolean): void {
  const next = Boolean(enabled);
  if (next === unsafeScripts) return;
  unsafeScripts = next;
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(UNSAFE_MODE_KEY, next ? '1' : '0');
    } catch { /* ignore quota */ }
  }
  for (const fn of unsafeListeners) fn();
}

export function usePluginUnsafeScripts(): boolean {
  return useSyncExternalStore(
    (cb) => {
      unsafeListeners.add(cb);
      return () => unsafeListeners.delete(cb);
    },
    getPluginUnsafeScripts,
    () => false,
  );
}

function persistAndNotify(): void {
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(plugins));
    } catch { /* ignore quota */ }
  }
  for (const fn of pluginListeners) fn();
}

export function getPlugins(): MoraPlugin[] {
  return plugins;
}

export function getPluginRuntime(): Record<string, PluginRuntimeState> {
  return runtimeState;
}

export function installPlugin(raw: MoraPlugin): MoraPlugin {
  const existing = plugins.find((p) => p.id === raw.id);
  const clean = sanitizePlugin(raw, existing?.createdAt);
  plugins = existing
    ? plugins.map((p) => (p.id === clean.id ? clean : p))
    : [clean, ...plugins];
  clearPluginRuntimeState(clean.id);
  persistAndNotify();
  return clean;
}

export function togglePlugin(id: string, enabled?: boolean): void {
  plugins = plugins.map((p) => (p.id === id ? { ...p, enabled: enabled ?? !p.enabled } : p));
  clearPluginRuntimeState(id);
  persistAndNotify();
}

export function removePlugin(id: string): void {
  plugins = plugins.filter((p) => p.id !== id);
  clearPluginRuntimeState(id);
  if (typeof localStorage !== 'undefined') {
    try {
      const prefix = `mora.plugin.${id}.`;
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key?.startsWith(prefix)) localStorage.removeItem(key);
      }
    } catch { /* ignore */ }
  }
  persistAndNotify();
}

export function setPluginRuntimeState(id: string, patch: Partial<PluginRuntimeState>): void {
  runtimeState = {
    ...runtimeState,
    [id]: { ...(runtimeState[id] ?? {}), ...patch },
  };
  for (const fn of runtimeListeners) fn();
}

export function clearPluginRuntimeState(id: string): void {
  if (!(id in runtimeState)) return;
  const next = { ...runtimeState };
  delete next[id];
  runtimeState = next;
  for (const fn of runtimeListeners) fn();
}

const EMPTY_PLUGINS: MoraPlugin[] = [];
const EMPTY_RUNTIME: Record<string, PluginRuntimeState> = {};

export function usePlugins(): MoraPlugin[] {
  return useSyncExternalStore(
    (cb) => {
      pluginListeners.add(cb);
      return () => pluginListeners.delete(cb);
    },
    getPlugins,
    () => EMPTY_PLUGINS,
  );
}

export function usePluginRuntime(): Record<string, PluginRuntimeState> {
  return useSyncExternalStore(
    (cb) => {
      runtimeListeners.add(cb);
      return () => runtimeListeners.delete(cb);
    },
    getPluginRuntime,
    () => EMPTY_RUNTIME,
  );
}
