import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ArrowClockwise, ArrowCounterClockwise, ArrowDown, ArrowUp, Check, Code, Copy, DotsSixVertical, Download, Eye, PaintBrush, Plus, PuzzlePiece, Sliders, Sparkle, Trash, Upload, X } from '@phosphor-icons/react';
import {
  ACCENT_PRESETS,
  AI_STYLE_PROMPT_TEMPLATE,
  applyPlayerPreset,
  DEFAULT_PLAYER_CUSTOM,
  exportPlayerCustomJson,
  HOME_BLOCKS,
  importPlayerCustomJson,
  inspectPlayerCss,
  flushDesktopAppearance,
  OPEN_APPEARANCE_EDITOR,
  openAppearanceEditor,
  PLAYER_BLOCKS,
  PLAYER_PRESETS,
  resetPlayerCustom,
  savePlayerCustom,
  SIDEBAR_OPTIONAL_ITEMS,
  usePlayerCustom,
  type BackdropStyle,
  type CoverPosition,
  type CustomBlock,
  type PlayerFontFamily,
  type PlayerCustomConfig,
  type PlayerPresetId,
  type ScrubberStyle,
  type SidebarGroupId,
  type SidebarOptionalItemId,
} from '../lib/player-custom.ts';
import {
  AI_PLUGIN_PROMPT_TEMPLATE,
  exportPluginJson,
  importPluginJson,
  installPlugin,
  removePlugin,
  setPluginUnsafeScripts,
  STARTER_PLUGINS,
  togglePlugin,
  usePluginRuntime,
  usePlugins,
  usePluginUnsafeScripts,
  type MoraPlugin,
} from '../lib/plugins.ts';
import { useApp } from '../store/app.ts';
import { Switch, useDialogFocus } from './common.tsx';
import { useT } from '../i18n/index.ts';

export { OPEN_APPEARANCE_EDITOR, openAppearanceEditor };

type Tab = 'style' | 'layout' | 'code' | 'plugins';
type LayoutArea = CustomBlock['area'] | 'sidebar' | 'dock';
const FONTS: Record<PlayerFontFamily, [string, string]> = {
  inherit: ['Стандартный MORA', 'Default MORA'],
  system: ['Системный', 'System UI'],
  grotesk: ['Геометрический гротеск', 'Geometric grotesk'],
  mono: ['Моноширинный', 'Monospace'],
  serif: ['Антиква', 'Serif'],
};
const PRESET_EN: Record<Exclude<PlayerPresetId, 'custom'>, [string, string]> = {
  studio: ['MORA Studio', 'Bar, vinyl, and live backdrop'],
  'yandex-clean': ['Clean Bar', 'Simple progress bar without visual noise'],
  'vinyl-club': ['Vinyl Club', 'Large vinyl, large cover, and waveform'],
  minimal: ['Minimal', 'Maximum air, thin line, and quiet UI'],
  'neon-studio': ['Neon Studio', 'Centered artwork, waveform, geometric grotesk'],
  'warm-analog': ['Warm Analog', 'Classic vinyl, serif titles, warm backdrop'],
};
const PLAYER_BLOCK_EN: Record<string, string> = {
  meta: 'Title, artist, and album',
  automix: 'AutoMix',
  scrubber: 'Progress bar',
  transport: 'Playback controls',
  extras: 'Track actions and volume',
  next: 'Up next track',
};
const HOME_BLOCK_EN: Record<string, string> = {
  greeting: 'Greeting and search',
  featured: 'My Wave and now playing',
  shortcuts: 'Quick shortcuts',
  recent: 'Recently added',
  liked: 'Liked',
  playlists: 'Playlists',
  albums: 'Albums',
  forgotten: 'Long unplayed',
  import: 'Add music',
};
const SIDEBAR_GROUP_LABELS: Record<SidebarGroupId, [string, string]> = {
  listen: ['Главная, поиск и волна', 'Home, search, and wave'],
  collection: ['Медиатека', 'Your music'],
  playlists: ['Плейлисты', 'Playlists'],
};
const SIDEBAR_ITEM_LABELS: Record<SidebarOptionalItemId, [string, string]> = {
  wave: ['Моя волна', 'My Wave'],
  liked: ['Любимое', 'Liked'],
  stats: ['Статистика', 'Stats'],
  playlists: ['Плейлисты', 'Playlists'],
};

function AccentPalette({ color, label, inheritsApp = false, onChange }: {
  color?: string | null; label: string; inheritsApp?: boolean; onChange: (value: string | null) => void;
}) {
  const { tr } = useT();
  return (
    <div className="pc-accent-swatches" role="group" aria-label={label}>
      {ACCENT_PRESETS.map(swatch => {
        const selected = swatch.color === null ? !color : color?.toLowerCase() === swatch.color;
        const name = inheritsApp && swatch.color === null ? tr('Как в приложении', 'Follow app') : tr(swatch.label, swatch.enLabel);
        return (
          <button key={swatch.id} type="button" className={`pc-accent-swatch${selected ? ' active' : ''}`}
            onClick={() => onChange(swatch.color)} aria-pressed={selected}>
            <i style={swatch.color ? { background: swatch.color } : undefined} />
            <span>{name}</span>
          </button>
        );
      })}
      <label className="pc-accent-swatch pc-accent-picker">
        <input type="color" value={color && /^#[0-9a-f]{6}$/i.test(color) ? color : '#4ade9a'} onChange={event => onChange(event.target.value)} aria-label={tr('Выбрать свой цвет акцента', 'Pick custom accent color')} />
        <span>{tr('Свой цвет', 'Custom color')}</span>
      </label>
    </div>
  );
}

function FontPicker({ label, value = 'inherit', inheritsApp = false, onChange }: {
  label: string; value?: PlayerFontFamily; inheritsApp?: boolean; onChange: (value: PlayerFontFamily) => void;
}) {
  const { tr } = useT();
  return (
    <label className="pc-row">
      <span>{label}</span>
      <select className="select" value={value} onChange={event => onChange(event.target.value as PlayerFontFamily)}>
        {Object.entries(FONTS).map(([id, [ru, en]]) => (
          <option key={id} value={id}>{inheritsApp && id === 'inherit' ? tr('Как в приложении', 'Follow app') : tr(ru, en)}</option>
        ))}
      </select>
    </label>
  );
}
const fill = (value: number, min: number, max: number) => ({ '--fill': `${(value - min) / (max - min) * 100}%` } as CSSProperties);

export function PlayerCustomizerModal({ onClose }: { onClose: () => void }) {
  const { tr } = useT();
  const cfg = usePlayerCustom();
  const toast = useApp((s) => s.toast);
  const backdropRef = useRef<HTMLDialogElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const pluginFileRef = useRef<HTMLInputElement>(null);
  useDialogFocus(dialogRef, onClose);

  const plugins = usePlugins();
  const pluginRuntime = usePluginRuntime();
  const unsafePluginScripts = usePluginUnsafeScripts();
  const [unsafeBusy, setUnsafeBusy] = useState(false);
  const [tab, setTab] = useState<Tab>('style');
  const [area, setArea] = useState<LayoutArea>('player');
  const [editing, setEditing] = useState<CustomBlock['id'] | null>(null);
  const [cssDraft, setCssDraft] = useState(cfg.customCss);
  const [accentVar, setAccentVar] = useState(cfg.customVars['--accent'] ?? '');
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedPluginPrompt, setCopiedPluginPrompt] = useState(false);
  const [pluginDraft, setPluginDraft] = useState('');
  const [peek, setPeek] = useState(false);
  const [dragged, setDragged] = useState<string>();
  const [dropTarget, setDropTarget] = useState<string>();
  const [status, setStatus] = useState('');
  const [skipped, setSkipped] = useState<string[]>([]);
  const [undo, setUndo] = useState<PlayerCustomConfig[]>([]);
  const [redo, setRedo] = useState<PlayerCustomConfig[]>([]);
  const lastChange = useRef<{ group: string; at: number } | undefined>(undefined);

  const remember = (change: () => PlayerCustomConfig, group?: string) => {
    const saved = change();
    const now = performance.now();
    if (!group || group !== lastChange.current?.group || now - lastChange.current.at > 700) {
      setUndo(history => [...history.slice(-39), cfg]);
    }
    lastChange.current = group ? { group, at: now } : undefined;
    setRedo([]);
    return saved;
  };
  const commit = (next: PlayerCustomConfig, group?: string) => remember(() => savePlayerCustom(next), group);
  const jump = (direction: 'undo' | 'redo') => {
    const from = direction === 'undo' ? undo : redo;
    const value = from.at(-1);
    if (!value) return;
    (direction === 'undo' ? setUndo : setRedo)(from.slice(0, -1));
    (direction === 'undo' ? setRedo : setUndo)(history => [...history, cfg]);
    lastChange.current = undefined;
    const saved = savePlayerCustom(value);
    setCssDraft(saved.customCss);
    setAccentVar(saved.customVars['--accent'] ?? '');
    setSkipped([]);
    setStatus(direction === 'undo' ? tr('Изменение отменено', 'Change undone') : tr('Изменение возвращено', 'Change redone'));
  };

  useEffect(() => {
    const dialog = backdropRef.current;
    dialog?.showModal();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      dialog?.close();
      document.body.style.overflow = previous;
    };
  }, []);
  const patchLayout = (patch: Partial<typeof cfg.layout>) => {
    commit({
      ...cfg,
      preset: 'custom',
      layout: { ...cfg.layout, ...patch },
    }, patch.coverRadius === undefined ? undefined : 'cover-radius');
  };

  const applyAccentPreset = (color: string | null) => {
    const vars = { ...cfg.customVars };
    if (color) vars['--accent'] = color;
    else delete vars['--accent'];
    setAccentVar(color ?? '');
    commit({ ...cfg, preset: 'custom', customVars: vars }, 'accent-color');
  };

  const order = area === 'player' ? cfg.layout.controlsOrder : cfg.home.order;
  const hidden = new Set<string>(area === 'player' ? cfg.layout.hiddenBlocks : cfg.home.hidden);
  const moveBlock = (index: number, target: number) => {
    if (index === target || index < 0 || target < 0 || target >= order.length) return;
    if (area === 'player') {
      const next = [...cfg.layout.controlsOrder];
      next.splice(target, 0, ...next.splice(index, 1));
      patchLayout({ controlsOrder: next });
    } else {
      const next = [...cfg.home.order];
      next.splice(target, 0, ...next.splice(index, 1));
      commit({ ...cfg, home: { ...cfg.home, order: next } });
    }
    setStatus(tr(`Блок перемещён на позицию ${target + 1} из ${order.length}`, `Moved block to position ${target + 1} of ${order.length}`));
  };

  const toggleBlock = (index: number) => {
    if (area === 'player') {
      const id = cfg.layout.controlsOrder[index];
      const next = cfg.layout.hiddenBlocks;
      patchLayout({ hiddenBlocks: next.includes(id) ? next.filter((item) => item !== id) : [...next, id] });
    } else {
      const id = cfg.home.order[index];
      const next = cfg.home.hidden;
      commit({ ...cfg, home: { ...cfg.home, hidden: next.includes(id) ? next.filter((item) => item !== id) : [...next, id] } });
    }
  };

  const addBlock = () => {
    if (area !== 'player' && area !== 'home') return;
    const id = `custom-${crypto.randomUUID()}` as const;
    commit({ ...cfg, blocks: [...cfg.blocks, { id, area, title: tr('Новый блок', 'New block'), text: '' }] });
    setEditing(id);
  };

  const moveSidebarGroup = (index: number, target: number) => {
    const order = [...cfg.sidebar.order];
    order.splice(target, 0, ...order.splice(index, 1));
    commit({ ...cfg, sidebar: { ...cfg.sidebar, order } });
    setStatus(tr(`Раздел перемещён на позицию ${target + 1} из ${order.length}`, `Moved section to position ${target + 1} of ${order.length}`));
  };

  const patchBlock = (id: CustomBlock['id'], patch: Partial<CustomBlock>) => {
    commit({ ...cfg, blocks: cfg.blocks.map((block) => block.id === id ? { ...block, ...patch } : block) }, `${id}:${Object.keys(patch)[0]}`);
  };

  const acceptConfig = (text: string) => {
    const imported = commit(importPlayerCustomJson(text));
    const incoming = JSON.parse(text) as { customVars?: Record<string, unknown> };
    setSkipped([...inspectPlayerCss(imported.customCss).skipped, ...Object.keys(incoming.customVars ?? {}).filter(key => !(key in imported.customVars))]);
    setCssDraft(imported.customCss);
    setAccentVar(imported.customVars['--accent'] ?? '');
  };

  const applyCustomCss = () => {
    const source = cssDraft.trim().replace(/^\x60{3}(?:css|json)?\s*\n([\s\S]*?)\n\x60{3}$/i, '$1');
    if (source.startsWith('{')) {
      try {
        acceptConfig(source);
        toast(tr('Оформление импортировано', 'Appearance imported'));
      } catch {
        toast(tr('Некорректный JSON оформления', 'Invalid appearance JSON'));
      }
      return;
    }
    const vars = { ...cfg.customVars };
    const accent = accentVar.trim();
    if (accent && !CSS.supports('color', accent)) {
      toast(tr('Проверьте значение цвета акцента', 'Check the accent color value'));
      return;
    }
    if (accent) vars['--accent'] = accent;
    else delete vars['--accent'];
    const report = inspectPlayerCss(source);
    setSkipped(report.skipped);
    if (source && !report.applied) {
      setStatus(tr('CSS не применён. Проверьте синтаксис и список пропущенных правил.', 'CSS not applied. Check syntax and skipped rules.'));
      return;
    }
    commit({
      ...cfg,
      preset: 'custom',
      customCss: source,
      customVars: vars,
      layout: { ...cfg.layout, showControlPanel: source && !cfg.customCss ? false : cfg.layout.showControlPanel },
    });
    setCssDraft(source);
    setStatus(report.skipped.length ? tr(`Оформление применено частично. Пропущено: ${report.skipped.length}.`, `Partially applied. Skipped: ${report.skipped.length}.`) : tr('Оформление применено', 'Appearance applied'));
  };

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(AI_STYLE_PROMPT_TEMPLATE);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1800);
      toast(tr('Промпт для нейросети скопирован', 'AI prompt copied'));
    } catch {
      toast(tr('Не удалось скопировать в буфер обмена', 'Failed to copy to clipboard'));
    }
  };

  const copyPluginPrompt = async () => {
    try {
      await navigator.clipboard.writeText(AI_PLUGIN_PROMPT_TEMPLATE);
      setCopiedPluginPrompt(true);
      setTimeout(() => setCopiedPluginPrompt(false), 1800);
      toast(tr('Промпт для ИИ-плагинов скопирован', 'AI plugin prompt copied'), 'success');
    } catch {
      toast(tr('Не удалось скопировать в буфер обмена', 'Failed to copy to clipboard'), 'error');
    }
  };

  const installPluginFromText = (raw: string) => {
    if (!raw.trim()) return;
    try {
      const parsed = importPluginJson(raw);
      const saved = installPlugin(parsed);
      setPluginDraft('');
      setStatus(tr(`Плагин «${saved.name}» установлен`, `Plugin “${saved.name}” installed`));
      toast(tr(`Плагин «${saved.name}» установлен`, `Plugin “${saved.name}” installed`), 'success');
    } catch (err) {
      toast((err as Error).message || tr('Некорректный JSON плагина', 'Invalid plugin JSON'), 'error');
    }
  };

  const toggleUnsafeMode = async (next: boolean) => {
    setUnsafeBusy(true);
    setPluginUnsafeScripts(next);
    try {
      await flushDesktopAppearance();
      const res = await fetch('/api/desktop/plugin-unsafe-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      if (res.ok) {
        toast(
          next
            ? tr('Небезопасный режим включён — обновляем окно…', 'Unsafe mode enabled — reloading window…')
            : tr('Небезопасный режим выключен — возвращаем строгий CSP…', 'Unsafe mode disabled — restoring strict CSP…'),
          'success',
        );
        window.setTimeout(() => window.location.reload(), 260);
        return;
      }
      toast(
        next
          ? tr('Выполнение JS-скриптов разрешено', 'Plugin JS execution enabled')
          : tr('Выполнение JS-скриптов отключено', 'Plugin JS execution disabled'),
      );
    } catch {
      toast(
        next
          ? tr('Выполнение JS-скриптов разрешено', 'Plugin JS execution enabled')
          : tr('Выполнение JS-скриптов отключено', 'Plugin JS execution disabled'),
      );
    } finally {
      setUnsafeBusy(false);
    }
  };

  const handleImportPluginFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      installPluginFromText(await file.text());
    } catch {
      toast(tr('Не удалось прочитать файл плагина', 'Failed to read plugin file'), 'error');
    }
  };

  const handleExportPlugin = (plugin: MoraPlugin) => {
    const blob = new Blob([exportPluginJson(plugin)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${plugin.id}.mora-plugin.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExport = () => {
    const blob = new Blob([exportPlayerCustomJson(cfg)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mora-appearance.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      acceptConfig(await file.text());
      toast(tr('Оформление импортировано', 'Appearance imported'));
    } catch {
      toast(tr('Некорректный JSON-файл стиля', 'Invalid theme JSON file'));
    }
  };

  const activeAccent = cfg.customVars['--accent'] ?? null;

  const content = (
    <dialog
      className={`pc-backdrop${peek ? ' pc-peek' : ''}`}
      aria-label={tr('Оформление приложения', 'App appearance')}
      ref={backdropRef}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onMouseDown={(e) => !peek && e.target === e.currentTarget && onClose()}
    >
      <div className="pc-modal" ref={dialogRef}>
        <header className="pc-head">
          <div>
            <h2>{tr('Оформление приложения', 'App appearance')}</h2>
            <p className="caption muted">{tr('Открыть редактор в любой момент · Ctrl+Shift+,', 'Open editor anytime · Ctrl+Shift+,')}</p>
          </div>
          <div className="pc-head-actions">
            <button type="button" className="icon-btn" aria-label={tr('Посмотреть изменения в приложении', 'Preview changes in app')} aria-pressed={peek} title={tr('Посмотреть изменения в приложении', 'Preview changes in app')} onClick={() => setPeek(!peek)}><Eye size={20} /></button>
            <button type="button" className="icon-btn" aria-label={tr('Закрыть', 'Close')} onClick={onClose} autoFocus>
              <X size={20} />
            </button>
          </div>
        </header>
        {peek && <button className="btn btn-primary pc-return" type="button" onClick={() => setPeek(false)}>{tr('Вернуться в редактор', 'Return to editor')}</button>}

        <div className="pc-tabs" role="tablist" hidden={peek}>
          <button type="button" role="tab" aria-selected={tab === 'style'} className={`pc-tab ${tab === 'style' ? 'active' : ''}`} onClick={() => setTab('style')}>
            <PaintBrush size={16} /> {tr('Стиль', 'Style')}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'layout'} className={`pc-tab ${tab === 'layout' ? 'active' : ''}`} onClick={() => setTab('layout')}>
            <Sliders size={16} /> {tr('Редактор макета', 'Layout editor')}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'code'} className={`pc-tab ${tab === 'code' ? 'active' : ''}`} onClick={() => setTab('code')}>
            <Code size={16} /> {tr('CSS / JSON', 'CSS / JSON')}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'plugins'} className={`pc-tab ${tab === 'plugins' ? 'active' : ''}`} onClick={() => setTab('plugins')}>
            <PuzzlePiece size={16} /> {tr('Плагины', 'Plugins')}
            {plugins.filter((p) => p.enabled).length > 0 && (
              <span className="pc-tab-count">{plugins.filter((p) => p.enabled).length}</span>
            )}
          </button>
        </div>

        <div className="pc-body" hidden={peek}>
          {tab === 'style' && (
            <div className="pc-section">
              <div className="pc-label">{tr('Акцентный цвет', 'Accent color')}</div>
              <AccentPalette color={activeAccent} label={tr('Акцент приложения', 'App accent')} onChange={applyAccentPreset} />
              <FontPicker label={tr('Шрифт приложения', 'App font')} value={cfg.app.fontFamily}
                onChange={fontFamily => commit({ ...cfg, app: { ...cfg.app, fontFamily } })} />
              <div className="pc-row pc-slider-row">
                <label htmlFor="app-radius"><span className="pc-row-title">{tr('Скругление карточек и панелей', 'Card & panel rounding')}</span><span className="caption muted">{tr('Влияет на карточки, панели и док', 'Applies to cards, panels, and dock')}</span></label>
                <div className="pc-slider-control">
                  <input id="app-radius" className="range" type="range" min={0} max={36} step={1}
                    value={cfg.app.radius ?? 14} style={fill(cfg.app.radius ?? 14, 0, 36)}
                    aria-valuetext={cfg.app.radius === null ? tr('По теме', 'By theme') : `${cfg.app.radius} px`}
                    onChange={(event) => commit({ ...cfg, app: { ...cfg.app, radius: Number(event.target.value) } }, 'app-radius')} />
                  <span className="pc-slider-value">{cfg.app.radius === null ? tr('По теме', 'Theme') : `${cfg.app.radius} px`}</span>
                  <button type="button" className="icon-btn" aria-label={tr('Сбросить скругление приложения', 'Reset app rounding')} title={tr('По теме', 'Theme')} disabled={cfg.app.radius === null}
                    onClick={() => commit({ ...cfg, app: { ...cfg.app, radius: null } })}>
                    <ArrowCounterClockwise size={16} />
                  </button>
                </div>
              </div>
              <div className="pc-row pc-slider-row">
                <label htmlFor="app-blur">
                  <span className="pc-row-title">{tr('Глубина стекла (Blur)', 'Glass blur depth')}</span>
                  <span className="caption muted">{tr('Размытие док-панели, чата и всплывающих окон', 'Backdrop blur on live dock, chat, and overlays')}</span>
                </label>
                <div className="pc-slider-control">
                  <input id="app-blur" className="range" type="range" min={0} max={32} step={2}
                    value={cfg.app.glassBlur ?? 18} style={fill(cfg.app.glassBlur ?? 18, 0, 32)}
                    aria-valuetext={cfg.app.glassBlur == null ? tr('По теме', 'Theme') : `${cfg.app.glassBlur} px`}
                    onChange={(event) => commit({ ...cfg, app: { ...cfg.app, glassBlur: Number(event.target.value) } }, 'app-blur')} />
                  <span className="pc-slider-value">{cfg.app.glassBlur == null ? tr('По теме', 'Theme') : `${cfg.app.glassBlur} px`}</span>
                  <button type="button" className="icon-btn" aria-label={tr('Сбросить размытие', 'Reset blur')} title={tr('По теме', 'Theme')} disabled={cfg.app.glassBlur == null}
                    onClick={() => commit({ ...cfg, app: { ...cfg.app, glassBlur: null } })}>
                    <ArrowCounterClockwise size={16} />
                  </button>
                </div>
              </div>
              <div className="pc-row pc-slider-row">
                <label htmlFor="app-ambient">
                  <span className="pc-row-title">{tr('Интенсивность подсветки обложки', 'Ambient tint strength')}</span>
                  <span className="caption muted">{tr('Насыщенность фонового свечения от обложки трека', 'Strength of dynamic artwork tinting')}</span>
                </label>
                <div className="pc-slider-control">
                  <input id="app-ambient" className="range" type="range" min={0} max={100} step={5}
                    value={cfg.app.ambientIntensity ?? 100} style={fill(cfg.app.ambientIntensity ?? 100, 0, 100)}
                    aria-valuetext={cfg.app.ambientIntensity == null ? tr('По теме', 'Theme') : `${cfg.app.ambientIntensity}%`}
                    onChange={(event) => commit({ ...cfg, app: { ...cfg.app, ambientIntensity: Number(event.target.value) } }, 'app-ambient')} />
                  <span className="pc-slider-value">{cfg.app.ambientIntensity == null ? tr('100%', '100%') : `${cfg.app.ambientIntensity}%`}</span>
                  <button type="button" className="icon-btn" aria-label={tr('Сбросить подсветку', 'Reset tint strength')} title={tr('По умолчанию', 'Default')} disabled={cfg.app.ambientIntensity == null}
                    onClick={() => commit({ ...cfg, app: { ...cfg.app, ambientIntensity: null } })}>
                    <ArrowCounterClockwise size={16} />
                  </button>
                </div>
              </div>
              <div className="pc-label">{tr('Пресеты плеера', 'Player presets')}</div>
              <div className="pc-preset-grid">
                {(Object.keys(PLAYER_PRESETS) as Exclude<PlayerPresetId, 'custom'>[]).map((id) => {
                  const p = PLAYER_PRESETS[id];
                  const [enLabel, enDesc] = PRESET_EN[id];
                  const active = cfg.preset === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`pc-preset-card ${active ? 'active' : ''}`}
                      onClick={() => remember(() => applyPlayerPreset(id))}
                    >
                      <strong>{tr(p.label, enLabel)}</strong>
                      <span className="caption muted">{tr(p.desc, enDesc)}</span>
                    </button>
                  );
                })}
              </div>

              <div className="pc-label">{tr('Полоса трека', 'Seekbar style')}</div>
              <div className="pc-segmented">
                {([
                  ['bar', tr('Обычная полоса', 'Standard bar')],
                  ['waveform', tr('Волна (Waveform)', 'Waveform')],
                  ['minimal', tr('Тонкая линия', 'Thin line')],
                ] as [ScrubberStyle, string][]).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`pc-seg-btn ${cfg.scrubberStyle === id ? 'active' : ''}`}
                    onClick={() => commit({ ...cfg, preset: 'custom', scrubberStyle: id })}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="pc-row pc-slider-row">
                <div>
                  <div className="pc-row-title">{tr('Скругление обложки', 'Cover art rounding')}</div>
                  <div className="caption muted">{tr('Обложка в полном плеере', 'Cover art in fullscreen player')}</div>
                </div>
                <div className="pc-slider-control">
                  <input
                    className="range"
                    type="range"
                    min={0}
                    max={36}
                    step={2}
                    value={cfg.layout.coverRadius}
                    style={fill(cfg.layout.coverRadius, 0, 36)}
                    aria-valuetext={`${cfg.layout.coverRadius} px`}
                    onChange={(e) => patchLayout({ coverRadius: Number(e.target.value) })}
                  />
                  <span className="pc-slider-value">{cfg.layout.coverRadius} px</span>
                </div>
              </div>
            </div>
          )}

          {tab === 'layout' && (
            <div className="pc-section">
              <div className="pc-segmented pc-areas" role="group" aria-label={tr('Раздел приложения', 'App section')}>
                <button type="button" className={`pc-seg-btn ${area === 'player' ? 'active' : ''}`} aria-pressed={area === 'player'} onClick={() => setArea('player')}>{tr('Полный плеер', 'Full player')}</button>
                <button type="button" className={`pc-seg-btn ${area === 'home' ? 'active' : ''}`} aria-pressed={area === 'home'} onClick={() => setArea('home')}>{tr('Главная', 'Home')}</button>
                <button type="button" className={`pc-seg-btn ${area === 'sidebar' ? 'active' : ''}`} aria-pressed={area === 'sidebar'} onClick={() => setArea('sidebar')}>{tr('Боковое меню', 'Sidebar')}</button>
                <button type="button" className={`pc-seg-btn ${area === 'dock' ? 'active' : ''}`} aria-pressed={area === 'dock'} onClick={() => setArea('dock')}>{tr('Нижняя панель плеера', 'Player bar')}</button>
              </div>
              {area === 'home' && <>
                <div className="pc-label">{tr('Акцент главной', 'Home accent')}</div>
                <AccentPalette color={cfg.home.accent} label={tr('Акцент главной', 'Home accent')} inheritsApp
                  onChange={accent => commit({ ...cfg, home: { ...cfg.home, accent } }, 'home-accent')} />
                <FontPicker label={tr('Шрифт главной', 'Home font')} value={cfg.home.fontFamily} inheritsApp
                  onChange={fontFamily => commit({ ...cfg, home: { ...cfg.home, fontFamily } })} />
              </>}
              {area === 'player' && <>
                <div className="pc-label">{tr('Акцент полного плеера', 'Fullscreen player accent')}</div>
                <AccentPalette color={cfg.layout.accent} label={tr('Акцент полного плеера', 'Fullscreen player accent')} inheritsApp
                  onChange={accent => commit({ ...cfg, preset: 'custom', layout: { ...cfg.layout, accent } }, 'player-accent')} />
                <FontPicker label={tr('Шрифт плеера', 'Player font')} value={cfg.layout.fontFamily} inheritsApp
                  onChange={fontFamily => patchLayout({ fontFamily })} />
                <div className="pc-label">{tr('Расположение обложки', 'Cover placement')}</div>
                <div className="pc-segmented">
                  {([
                    ['left', tr('Слева (классика)', 'Left (classic)')],
                    ['center', tr('По центру', 'Centered')],
                    ['ambient', tr('Фон + компактно', 'Ambient compact')],
                  ] as [CoverPosition, string][]).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={`pc-seg-btn ${cfg.layout.coverPosition === id ? 'active' : ''}`}
                      onClick={() => patchLayout({ coverPosition: id })}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {cfg.layout.showBackdrop && (
                  <>
                    <div className="pc-label">{tr('Фон полноэкранного плеера', 'Player backdrop style')}</div>
                    <div className="pc-segmented">
                      {([
                        ['shader', tr('Живой градиент', 'Live shader')],
                        ['cover', tr('Размытая обложка', 'Blurred cover')],
                        ['amoled', tr('Чистый чёрный', 'Pure black')],
                        ['gradient-ascii', tr('ASCII-градиент', 'ASCII gradient')],
                        ['neon-glyphs', tr('Неоновые символы', 'Neon glyphs')],
                        ['pattern-waves', tr('Контурные волны', 'Contour waves')],
                        ['micro-slats', tr('Микрорешётка', 'Micro slats')],
                      ] as [BackdropStyle, string][]).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          className={`pc-seg-btn ${(cfg.layout.backdropStyle ?? 'shader') === id ? 'active' : ''}`}
                          aria-pressed={(cfg.layout.backdropStyle ?? 'shader') === id}
                          onClick={() => patchLayout({ backdropStyle: id })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                <div className="pc-label">{tr('Элементы интерфейса', 'Interface elements')}</div>
                <div className="pc-toggles">
                  <label className="pc-toggle">
                    <span>{tr('Виниловая пластинка за обложкой', 'Vinyl record behind cover')}</span>
                    <input type="checkbox" checked={cfg.layout.showVinyl} onChange={(e) => patchLayout({ showVinyl: e.target.checked })} />
                  </label>
                  <label className="pc-toggle">
                    <span>{tr('Фон плеера (PlayerBackdrop)', 'Player backdrop')}</span>
                    <input type="checkbox" checked={cfg.layout.showBackdrop} onChange={(e) => patchLayout({ showBackdrop: e.target.checked })} />
                  </label>
                  <label className="pc-toggle">
                    <span>{tr('Статус-пилюля AutoMix', 'AutoMix status pill')}</span>
                    <input type="checkbox" checked={cfg.layout.showAutomixPill} onChange={(e) => patchLayout({ showAutomixPill: e.target.checked })} />
                  </label>
                  <label className="pc-toggle">
                    <span>{tr('Регулятор громкости в полноэкранном плеере', 'Volume slider in fullscreen player')}</span>
                    <input type="checkbox" checked={cfg.layout.showVolume} onChange={(e) => patchLayout({ showVolume: e.target.checked })} />
                  </label>
                  <label className="pc-toggle">
                    <span>{tr('Панель за кнопками управления', 'Glass panel behind controls')}</span>
                    <input type="checkbox" checked={cfg.layout.showControlPanel} onChange={(e) => patchLayout({ showControlPanel: e.target.checked })} />
                  </label>
                  <label className="pc-toggle">
                    <span>{tr('Интерфейс комнаты в полном плеере', 'Room interface in fullscreen player')}</span>
                    <input type="checkbox" checked={cfg.layout.showRoomOverlay !== false} onChange={(e) => patchLayout({ showRoomOverlay: e.target.checked })} />
                  </label>
                  <label className="pc-toggle">
                    <span>{tr('Всплывающие реакции и эффекты комнаты (везде)', 'Floating room reactions & effects (everywhere)')}</span>
                    <input type="checkbox" checked={cfg.app.showRoomReactions !== false} onChange={(e) => commit({ ...cfg, app: { ...cfg.app, showRoomReactions: e.target.checked } })} />
                  </label>
                </div>
              </>}
              {area === 'sidebar' && <>
                <div className="pc-label">{tr('Порядок разделов', 'Section order')}</div>
                <div className="pc-order-list">
                  {cfg.sidebar.order.map((id, index) => {
                    const label = tr(...SIDEBAR_GROUP_LABELS[id]);
                    return (
                      <div className="pc-order-item" key={id}>
                        <span>{label}</span>
                        <div className="pc-order-btns">
                          <button type="button" className="icon-btn" disabled={index === 0} onClick={() => moveSidebarGroup(index, index - 1)} aria-label={tr(`Выше «${label}»`, `Move "${label}" up`)}><ArrowUp size={16} /></button>
                          <button type="button" className="icon-btn" disabled={index === cfg.sidebar.order.length - 1} onClick={() => moveSidebarGroup(index, index + 1)} aria-label={tr(`Ниже «${label}»`, `Move "${label}" down`)}><ArrowDown size={16} /></button>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="pc-label">{tr('Пункты меню', 'Menu items')}</div>
                <div className="pc-toggles">
                  {SIDEBAR_OPTIONAL_ITEMS.map(id => (
                    <label className="pc-toggle" key={id}>
                      <span>{tr(...SIDEBAR_ITEM_LABELS[id])}</span>
                      <input type="checkbox" checked={!cfg.sidebar.hidden.includes(id)} onChange={event => {
                        const hiddenItems = event.target.checked ? cfg.sidebar.hidden.filter(item => item !== id) : [...cfg.sidebar.hidden, id];
                        commit({ ...cfg, sidebar: { ...cfg.sidebar, hidden: hiddenItems } });
                      }} />
                    </label>
                  ))}
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => commit({ ...cfg, sidebar: DEFAULT_PLAYER_CUSTOM.sidebar })}>
                  {tr('Сбросить боковое меню', 'Reset sidebar')}
                </button>
              </>}
              {area === 'dock' && <>
                <div className="pc-toggles">
                  {([
                    ['showMixControls', tr('Действия AutoMix', 'AutoMix actions')],
                    ['showNextPreview', tr('«Дальше» справа над управлением', 'Up next above right controls')],
                    ['showVolume', tr('Регулятор громкости', 'Volume control')],
                  ] as const).map(([id, label]) => (
                    <label className="pc-toggle" key={id}>
                      <span>{label}</span>
                      <input type="checkbox" checked={cfg.dock[id]}
                        onChange={event => commit({ ...cfg, dock: { ...cfg.dock, [id]: event.target.checked } })} />
                    </label>
                  ))}
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => commit({ ...cfg, dock: DEFAULT_PLAYER_CUSTOM.dock })}>
                  {tr('Сбросить нижнюю панель', 'Reset player bar')}
                </button>
              </>}
              {(area === 'home' || area === 'player') && <>
              <div className="pc-row">
                <div className="pc-label">{tr('Порядок и видимость блоков', 'Block order and visibility')}</div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                  if (area === 'home') commit({ ...cfg, home: { ...cfg.home, order: DEFAULT_PLAYER_CUSTOM.home.order, hidden: [] } });
                  else patchLayout({ controlsOrder: DEFAULT_PLAYER_CUSTOM.layout.controlsOrder, hiddenBlocks: [] });
                }}>{tr('Сбросить раскладку', 'Reset layout')}</button>
              </div>
              <div className="pc-order-list">
                {order.map((id, idx) => {
                  const block = cfg.blocks.find((entry) => entry.id === id);
                  const names: Record<string, string> = area === 'player' ? PLAYER_BLOCKS : HOME_BLOCKS;
                  const enNames = area === 'player' ? PLAYER_BLOCK_EN : HOME_BLOCK_EN;
                  const ruLabel = names[id] ?? (block?.title || 'Свой блок');
                  const enLabel = enNames[id] ?? (block?.title || 'Custom block');
                  const label = tr(ruLabel, enLabel);
                  return <div key={id} className="pc-block-row" data-drop-target={dropTarget === id || undefined}
                    onDragOver={event => { if (dragged && dragged !== id) { event.preventDefault(); setDropTarget(id); } }}
                    onDrop={event => {
                      event.preventDefault();
                      if (dragged) moveBlock(order.findIndex(blockId => blockId === dragged), idx);
                      setDragged(undefined); setDropTarget(undefined);
                    }}>
                    <div className="pc-order-item">
                      <span className="pc-drag" draggable title={tr('Перетащить блок', 'Drag block')} aria-hidden="true"
                        onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', id); setDragged(id); }}
                        onDragEnd={() => { setDragged(undefined); setDropTarget(undefined); }}><DotsSixVertical size={17} /></span>
                      <label className="pc-block-visibility">
                        <input type="checkbox" checked={!hidden.has(id)} onChange={() => toggleBlock(idx)} aria-label={tr(`Показывать «${label}»`, `Show "${label}"`)} />
                        {label}
                      </label>
                      <div className="pc-order-btns">
                        {block && <button type="button" className="btn btn-ghost btn-sm" aria-expanded={editing === id} onClick={() => setEditing(editing === id ? null : block.id)}>{tr('Изменить', 'Edit')}</button>}
                        <button type="button" className="icon-btn" disabled={idx === 0} onClick={() => moveBlock(idx, idx - 1)} aria-label={tr(`Выше «${label}»`, `Move "${label}" up`)}>
                          <ArrowUp size={16} />
                        </button>
                        <button type="button" className="icon-btn" disabled={idx === order.length - 1} onClick={() => moveBlock(idx, idx + 1)} aria-label={tr(`Ниже «${label}»`, `Move "${label}" down`)}>
                          <ArrowDown size={16} />
                        </button>
                      </div>
                    </div>
                    {block && editing === id && <div className="pc-block-editor">
                      <label>{tr('Заголовок', 'Title')}<input className="input" value={block.title} maxLength={80} onChange={(event) => patchBlock(block.id, { title: event.target.value })} /></label>
                      <label>{tr('Текст', 'Text')}<textarea className="pc-textarea" value={block.text} maxLength={1200} onChange={(event) => patchBlock(block.id, { text: event.target.value })} /></label>
                      <label>{tr('Ссылка на раздел', 'Section link')}<input className="input" defaultValue={block.href ?? ''} placeholder="#/library" maxLength={302}
                        onBlur={(event) => patchBlock(block.id, { href: event.target.value.trim() })} /></label>
                      <code>[data-custom-block="{block.id}"]</code>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                        commit({ ...cfg, blocks: cfg.blocks.filter((entry) => entry.id !== id) });
                        setEditing(null);
                      }}><Trash size={16} /> {tr('Удалить блок', 'Delete block')}</button>
                    </div>}
                  </div>;
                })}
              </div>
              <button type="button" className="btn btn-secondary btn-sm pc-add-block" disabled={cfg.blocks.length >= 24} onClick={addBlock}><Plus size={16} /> {tr('Добавить свой блок', 'Add custom block')}</button>
              </>}
            </div>
          )}

          {tab === 'code' && (
            <div className="pc-section">
              <div className="pc-ai-help">
                <strong>{tr('Как оформить приложение через нейросеть', 'Style MORA using AI')}</strong>
                <ol>
                  <li>{tr('Скопируйте промпт кнопкой ниже.', 'Copy the prompt below.')}</li>
                  <li>{tr('Вставьте его в нейросеть и допишите, что хотите изменить.', 'Paste it into an AI assistant and describe what you want to change.')}</li>
                  <li>{tr('Вставьте ответ в поле ниже — CSS или JSON определяется сам — и нажмите «Применить».', 'Paste the response below (CSS or JSON is auto-detected) and click Apply.')}</li>
                </ol>
                <p className="caption muted">{tr('Промпт уже объясняет нейросети, какие цвета, селекторы и формат ответа использовать. Можно вставить и свой готовый CSS.', 'The prompt documents all safe tokens, selectors, and output formats. You can also write plain CSS directly.')}</p>
                <p className="caption muted">{tr('Безопасно менять только цвета, фон, рамки, радиусы, тени и шрифты. Размеры, отступы, позиционирование и display приложение не применяет — иначе кнопки и сетка ломаются.', 'Only colors, backgrounds, borders, radii, shadows, and fonts are allowed; layout and positioning rules are filtered out to keep controls intact.')}</p>
              </div>
              <div className="pc-code-actions">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyPrompt()}>
                  {copiedPrompt ? <Check size={15} /> : <Copy size={15} />}
                  {tr('Скопировать промпт для нейросети', 'Copy AI prompt')}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleExport}>
                  <Download size={15} /> {tr('Экспорт JSON', 'Export JSON')}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => fileRef.current?.click()}>
                  <Upload size={15} /> {tr('Импорт JSON', 'Import JSON')}
                </button>
                <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void handleImportFile(e.target.files?.[0])} />
              </div>

              <div className="pc-row">
                <div>
                  <div className="pc-row-title">{tr('Акцент приложения', 'App accent color')}</div>
                  <div className="caption muted">{tr('Например #ff6b8b или пусто', 'e.g. #ff6b8b or empty')}</div>
                </div>
                <input
                  className="input"
                  aria-label={tr('Цвет акцента', 'Accent color')}
                  style={{ width: 160 }}
                  placeholder="#4ade9a"
                  value={accentVar}
                  onChange={(e) => setAccentVar(e.target.value)}
                />
              </div>

              <label className="pc-label" htmlFor="pc-css-editor">{tr('Вставьте CSS или JSON для всего приложения', 'Paste CSS or JSON for the app')}</label>
              <textarea
                id="pc-css-editor"
                className="pc-textarea"
                spellCheck={false}
                placeholder={':root { --accent: #ff6b8b; --radius-card: 4px; }\n.fp-info { background: transparent; }'}
                value={cssDraft}
                onChange={(e) => setCssDraft(e.target.value)}
              />
              {skipped.length > 0 && <p className="caption">{tr('Пропущенные свойства и правила', 'Skipped properties & rules')} ({skipped.length}) · {[...new Set(skipped)].join(', ')}</p>}
              <div className="pc-code-footer">
                <button type="button" className="btn btn-primary btn-sm" onClick={applyCustomCss}>
                  {tr('Применить', 'Apply')}
                </button>
              </div>
            </div>
          )}

          {tab === 'plugins' && (
            <div className="pc-section">
              <div className={`pc-plugin-unsafe-card${unsafePluginScripts ? ' is-active' : ''}`}>
                <div className="pc-plugin-unsafe-text">
                  <strong>{tr('Небезопасный режим (JS-скрипты)', 'Unsafe mode (JS scripts)')}</strong>
                  <p className="caption muted">
                    {tr(
                      'Разрешает плагинам выполнять пользовательский JavaScript-код (включает \'unsafe-eval\' в CSP и перезагружает окно). Включайте только для плагинов, которым доверяете.',
                      'Allows plugins to execute custom JavaScript (enables \'unsafe-eval\' in CSP and reloads the window). Enable only for trusted plugins.',
                    )}
                  </p>
                </div>
                <Switch
                  checked={unsafePluginScripts}
                  disabled={unsafeBusy}
                  onChange={(val) => void toggleUnsafeMode(val)}
                  label={tr('Небезопасный режим для JS-плагинов', 'Unsafe mode for JS plugins')}
                />
              </div>

              <div className="pc-ai-help">
                <strong>
                  <Sparkle size={16} weight="duotone" style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
                  {tr('Создавайте свои плагины через ИИ', 'Create custom plugins with AI')}
                </strong>
                <ol>
                  <li>{tr('Скопируйте готовый системный промпт — в нём описаны API плеера, виджеты и правила безопасности.', 'Copy the AI plugin prompt — it documents player APIs, widget tokens, and sandbox rules.')}</li>
                  <li>{tr('Вставьте его в ChatGPT, Claude или Gemini и опишите свою идею (таймер, индикатор BPM, авто-громкость и т.д.).', 'Paste it into ChatGPT, Claude, or Gemini and describe what plugin you want.')}</li>
                  <li>{tr('Вставьте полученный JSON ниже и нажмите «Установить плагин».', 'Paste the returned JSON below and click Install plugin.')}</li>
                </ol>
                <div className="pc-code-actions">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyPluginPrompt()}>
                    {copiedPluginPrompt ? <Check size={15} /> : <Copy size={15} />}
                    {tr('Скопировать промпт для ИИ-плагина', 'Copy AI plugin prompt')}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => pluginFileRef.current?.click()}>
                    <Upload size={15} /> {tr('Импорт .json', 'Import .json')}
                  </button>
                  <input
                    ref={pluginFileRef}
                    type="file"
                    accept="application/json,.json"
                    hidden
                    onChange={(e) => void handleImportPluginFile(e.target.files?.[0])}
                  />
                </div>
              </div>

              <label className="pc-label" htmlFor="pc-plugin-json">
                {tr('Установить плагин из JSON (от ИИ или друга)', 'Install plugin from JSON')}
              </label>
              <textarea
                id="pc-plugin-json"
                className="pc-textarea pc-plugin-textarea"
                spellCheck={false}
                placeholder={'{\n  "id": "my-plugin",\n  "name": "Мой плагин",\n  "version": "1.0.0",\n  "widget": { "slot": "player", "title": "Статус", "template": "{{bpm}} BPM" }\n}'}
                value={pluginDraft}
                onChange={(e) => setPluginDraft(e.target.value)}
              />
              <div className="pc-code-footer">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!pluginDraft.trim()}
                  onClick={() => installPluginFromText(pluginDraft)}
                >
                  <Plus size={15} /> {tr('Установить плагин', 'Install plugin')}
                </button>
              </div>

              <div className="pc-label">{tr('Готовые примеры (в 1 клик)', 'Starter examples (1 click)')}</div>
              <div className="pc-plugin-starters">
                {STARTER_PLUGINS.map((starter) => {
                  const already = plugins.some((p) => p.id === starter.id);
                  return (
                    <div key={starter.id} className="pc-plugin-starter-card">
                      <div>
                        <strong>{starter.name}</strong>
                        <p className="caption muted">{starter.description}</p>
                      </div>
                      <button
                        type="button"
                        className={`btn btn-sm ${already ? 'btn-ghost' : 'btn-secondary'}`}
                        onClick={() => {
                          installPlugin({ ...starter, enabled: true, createdAt: Date.now() });
                          toast(tr(`Плагин «${starter.name}» установлен`, `Plugin “${starter.name}” installed`), 'success');
                        }}
                      >
                        {already ? tr('Обновить', 'Reinstall') : tr('Установить', 'Install')}
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="pc-label">{tr('Установленные плагины', 'Installed plugins')} ({plugins.length})</div>
              {plugins.length === 0 ? (
                <p className="caption muted">{tr('Пока ни одного плагина не установлено. Попробуйте готовый пример выше или сгенерируйте свой через ИИ.', 'No plugins installed yet. Try a starter example above or generate one with AI.')}</p>
              ) : (
                <div className="pc-plugin-list">
                  {plugins.map((p) => {
                    const err = pluginRuntime[p.id]?.error;
                    return (
                      <div key={p.id} className="pc-plugin-card">
                        <div className="pc-plugin-card-head">
                          <div className="pc-plugin-meta">
                            <div className="pc-plugin-title-row">
                              <strong>{p.name}</strong>
                              <span className="pc-plugin-ver">v{p.version}</span>
                              {p.widget && <span className="pc-plugin-badge">{tr('Виджет', 'Widget')}</span>}
                              {p.css && <span className="pc-plugin-badge">CSS</span>}
                              {p.script && <span className="pc-plugin-badge">JS</span>}
                            </div>
                            {p.description && <p className="caption muted">{p.description}</p>}
                            {err && <p className="pc-plugin-err">{tr('Ошибка:', 'Error:')} {err}</p>}
                          </div>
                          <div className="pc-plugin-actions">
                            <Switch
                              checked={p.enabled}
                              onChange={(val) => togglePlugin(p.id, val)}
                              label={tr(`Включить плагин ${p.name}`, `Enable plugin ${p.name}`)}
                            />
                            <button
                              type="button"
                              className="icon-btn"
                              title={tr('Экспорт .json', 'Export .json')}
                              aria-label={tr(`Экспортировать ${p.name}`, `Export ${p.name}`)}
                              onClick={() => handleExportPlugin(p)}
                            >
                              <Download size={15} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title={tr('Удалить плагин', 'Remove plugin')}
                              aria-label={tr(`Удалить ${p.name}`, `Remove ${p.name}`)}
                              onClick={() => removePlugin(p.id)}
                            >
                              <Trash size={15} />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <p className="caption pc-status" role="status" hidden={peek || !status}>{status}</p>
        <footer className="pc-foot" hidden={peek}>
          <div className="pc-head-actions">
            <button type="button" className="icon-btn" disabled={!undo.length} aria-label={tr('Отменить изменение', 'Undo')} title={tr('Отменить изменение', 'Undo')} onClick={() => jump('undo')}><ArrowCounterClockwise size={16} /></button>
            <button type="button" className="icon-btn" disabled={!redo.length} aria-label={tr('Вернуть изменение', 'Redo')} title={tr('Вернуть изменение', 'Redo')} onClick={() => jump('redo')}><ArrowClockwise size={16} /></button>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              const def = remember(resetPlayerCustom);
              setCssDraft(def.customCss);
              setAccentVar('');
              toast(tr('Оформление сброшено', 'Appearance reset'));
            }}
          >
            <ArrowCounterClockwise size={15} /> {tr('Сбросить всё', 'Reset all')}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
            {tr('Готово', 'Done')}
          </button>
        </footer>
      </div>
    </dialog>
  );
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}
