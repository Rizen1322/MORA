import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ArrowClockwise, ArrowCounterClockwise, ArrowDown, ArrowUp, Check, Code, Copy, DotsSixVertical, Download, Eye, PaintBrush, Plus, Sliders, Trash, Upload, X } from '@phosphor-icons/react';
import {
  AI_STYLE_PROMPT_TEMPLATE,
  applyPlayerPreset,
  exportPlayerCustomJson,
  HOME_BLOCKS,
  importPlayerCustomJson,
  inspectPlayerCss,
  PLAYER_BLOCKS,
  PLAYER_PRESETS,
  resetPlayerCustom,
  savePlayerCustom,
  usePlayerCustom,
  type CoverPosition,
  type CustomBlock,
  type PlayerFontFamily,
  type PlayerCustomConfig,
  type PlayerPresetId,
  type ScrubberStyle,
} from '../lib/player-custom.ts';
import { useApp } from '../store/app.ts';
import { useDialogFocus } from './common.tsx';

type Tab = 'style' | 'layout' | 'code';
const FONTS: Record<PlayerFontFamily, string> = {
  inherit: 'Стандартный MORA',
  system: 'Системный',
  grotesk: 'Геометрический гротеск',
  mono: 'Моноширинный',
  serif: 'Антиква',
};
const fill = (value: number, min: number, max: number) => ({ '--fill': `${(value - min) / (max - min) * 100}%` } as CSSProperties);

export const OPEN_APPEARANCE_EDITOR = 'mora:open-appearance-editor';

export function openAppearanceEditor() {
  window.dispatchEvent(new Event(OPEN_APPEARANCE_EDITOR));
}

export function PlayerCustomizerModal({ onClose }: { onClose: () => void }) {
  const cfg = usePlayerCustom();
  const toast = useApp((s) => s.toast);
  const backdropRef = useRef<HTMLDialogElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useDialogFocus(dialogRef, onClose);

  const [tab, setTab] = useState<Tab>('style');
  const [area, setArea] = useState<CustomBlock['area']>('player');
  const [editing, setEditing] = useState<CustomBlock['id'] | null>(null);
  const [cssDraft, setCssDraft] = useState(cfg.customCss);
  const [accentVar, setAccentVar] = useState(cfg.customVars['--accent'] ?? '');
  const [copiedPrompt, setCopiedPrompt] = useState(false);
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
    setStatus(direction === 'undo' ? 'Изменение отменено' : 'Изменение возвращено');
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
    setStatus(`Блок перемещён на позицию ${target + 1} из ${order.length}`);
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
    const id = `custom-${crypto.randomUUID()}` as const;
    commit({ ...cfg, blocks: [...cfg.blocks, { id, area, title: 'Новый блок', text: '' }] });
    setEditing(id);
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
        toast('Оформление импортировано');
      } catch {
        toast('Некорректный JSON оформления');
      }
      return;
    }
    const vars = { ...cfg.customVars };
    const accent = accentVar.trim();
    if (accent && !CSS.supports('color', accent)) {
      toast('Проверьте значение цвета акцента');
      return;
    }
    if (accent) vars['--accent'] = accent;
    else delete vars['--accent'];
    const report = inspectPlayerCss(source);
    setSkipped(report.skipped);
    if (source && !report.applied) {
      setStatus('CSS не применён. Проверьте синтаксис и список пропущенных правил.');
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
    setStatus(report.skipped.length ? `Оформление применено частично. Пропущено: ${report.skipped.length}.` : 'Оформление применено');
  };

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(AI_STYLE_PROMPT_TEMPLATE);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1800);
      toast('Промпт для нейросети скопирован');
    } catch {
      toast('Не удалось скопировать в буфер обмена');
    }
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
      toast('Оформление импортировано');
    } catch {
      toast('Некорректный JSON-файл стиля');
    }
  };

  const content = (
    <dialog
      className={`pc-backdrop${peek ? ' pc-peek' : ''}`}
      aria-label="Оформление приложения"
      ref={backdropRef}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onMouseDown={(e) => !peek && e.target === e.currentTarget && onClose()}
    >
      <div className="pc-modal" ref={dialogRef}>
        <header className="pc-head">
          <div>
            <h2>Оформление приложения</h2>
            <p className="caption muted">Открыть редактор в любой момент · Ctrl+Shift+,</p>
          </div>
          <div className="pc-head-actions">
          <button type="button" className="icon-btn" aria-label="Посмотреть изменения в приложении" aria-pressed={peek} title="Посмотреть изменения в приложении" onClick={() => setPeek(!peek)}><Eye size={20} /></button>
          <button type="button" className="icon-btn" aria-label="Закрыть" onClick={onClose} autoFocus>
            <X size={20} />
          </button>
          </div>
        </header>
        {peek && <button className="btn btn-primary pc-return" type="button" onClick={() => setPeek(false)}>Вернуться в редактор</button>}

        <div className="pc-tabs" role="tablist" hidden={peek}>
          <button type="button" role="tab" aria-selected={tab === 'style'} className={`pc-tab ${tab === 'style' ? 'active' : ''}`} onClick={() => setTab('style')}>
            <PaintBrush size={16} /> Стиль
          </button>
          <button type="button" role="tab" aria-selected={tab === 'layout'} className={`pc-tab ${tab === 'layout' ? 'active' : ''}`} onClick={() => setTab('layout')}>
            <Sliders size={16} /> Редактор макета
          </button>
          <button type="button" role="tab" aria-selected={tab === 'code'} className={`pc-tab ${tab === 'code' ? 'active' : ''}`} onClick={() => setTab('code')}>
            <Code size={16} /> Свой CSS / JSON
          </button>
        </div>

        <div className="pc-body" hidden={peek}>
          {tab === 'style' && (
            <div className="pc-section">
              <label className="pc-row">
                <span>Шрифт приложения</span>
                <select className="select" value={cfg.app.fontFamily}
                  onChange={(event) => commit({ ...cfg, app: { ...cfg.app, fontFamily: event.target.value as PlayerFontFamily } })}>
                  {Object.entries(FONTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              <div className="pc-row pc-slider-row">
                <label htmlFor="app-radius"><span className="pc-row-title">Скругление карточек и панелей</span><span className="caption muted">Влияет на карточки, панели и док</span></label>
                <div className="pc-slider-control">
                  <input id="app-radius" className="range" type="range" min={0} max={36} step={1}
                    value={cfg.app.radius ?? 14} style={fill(cfg.app.radius ?? 14, 0, 36)}
                    aria-valuetext={cfg.app.radius === null ? 'По теме' : `${cfg.app.radius} пикселей`}
                    onChange={(event) => commit({ ...cfg, app: { ...cfg.app, radius: Number(event.target.value) } }, 'app-radius')} />
                  <span className="pc-slider-value">{cfg.app.radius === null ? 'По теме' : `${cfg.app.radius} px`}</span>
                  <button type="button" className="icon-btn" aria-label="Сбросить скругление приложения" title="По теме" disabled={cfg.app.radius === null}
                    onClick={() => commit({ ...cfg, app: { ...cfg.app, radius: null } })}>
                    <ArrowCounterClockwise size={16} />
                  </button>
                </div>
              </div>
              <div className="pc-label">Пресеты плеера</div>
              <div className="pc-preset-grid">
                {(Object.keys(PLAYER_PRESETS) as Exclude<PlayerPresetId, 'custom'>[]).map((id) => {
                  const p = PLAYER_PRESETS[id];
                  const active = cfg.preset === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`pc-preset-card ${active ? 'active' : ''}`}
                      onClick={() => remember(() => applyPlayerPreset(id))}
                    >
                      <strong>{p.label}</strong>
                      <span className="caption muted">{p.desc}</span>
                    </button>
                  );
                })}
              </div>

              <div className="pc-label">Полоса трека</div>
              <div className="pc-segmented">
                {([
                  ['bar', 'Обычная полоса'],
                  ['waveform', 'Волна (Waveform)'],
                  ['minimal', 'Тонкая линия'],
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

              <div className="pc-row">
                <div>
                  <div className="pc-row-title">Шрифт плеера</div>
                  <div className="caption muted">Меняет типографику заголовка и исполнителя</div>
                </div>
                <select
                  className="select"
                  value={cfg.layout.fontFamily}
                  onChange={(e) => patchLayout({ fontFamily: e.target.value as PlayerFontFamily })}
                >
                  {Object.entries(FONTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </div>

              <div className="pc-row pc-slider-row">
                <div>
                  <div className="pc-row-title">Скругление обложки</div>
                  <div className="caption muted">Обложка в полном плеере</div>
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
                    aria-valuetext={`${cfg.layout.coverRadius} пикселей`}
                    onChange={(e) => patchLayout({ coverRadius: Number(e.target.value) })}
                  />
                  <span className="pc-slider-value">{cfg.layout.coverRadius} px</span>
                </div>
              </div>
            </div>
          )}

          {tab === 'layout' && (
            <div className="pc-section">
              <div className="pc-segmented pc-areas" role="group" aria-label="Раздел приложения">
                <button type="button" className={`pc-seg-btn ${area === 'player' ? 'active' : ''}`} aria-pressed={area === 'player'} onClick={() => setArea('player')}>Полный плеер</button>
                <button type="button" className={`pc-seg-btn ${area === 'home' ? 'active' : ''}`} aria-pressed={area === 'home'} onClick={() => setArea('home')}>Главная</button>
              </div>
              {area === 'player' && <>
              <div className="pc-label">Расположение обложки</div>
              <div className="pc-segmented">
                {([
                  ['left', 'Слева (классика)'],
                  ['center', 'По центру'],
                  ['ambient', 'Фон + компактно'],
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

              <div className="pc-label">Элементы интерфейса</div>
              <div className="pc-toggles">
                <label className="pc-toggle">
                  <span>Виниловая пластинка за обложкой</span>
                  <input type="checkbox" checked={cfg.layout.showVinyl} onChange={(e) => patchLayout({ showVinyl: e.target.checked })} />
                </label>
                <label className="pc-toggle">
                  <span>Живой шейдер-фон (PlayerBackdrop)</span>
                  <input type="checkbox" checked={cfg.layout.showBackdrop} onChange={(e) => patchLayout({ showBackdrop: e.target.checked })} />
                </label>
                <label className="pc-toggle">
                  <span>Статус-пилюля AutoMix</span>
                  <input type="checkbox" checked={cfg.layout.showAutomixPill} onChange={(e) => patchLayout({ showAutomixPill: e.target.checked })} />
                </label>
                <label className="pc-toggle">
                  <span>Регулятор громкости в полноэкранном плеере</span>
                  <input type="checkbox" checked={cfg.layout.showVolume} onChange={(e) => patchLayout({ showVolume: e.target.checked })} />
                </label>
                <label className="pc-toggle">
                  <span>Панель за кнопками управления</span>
                  <input type="checkbox" checked={cfg.layout.showControlPanel} onChange={(e) => patchLayout({ showControlPanel: e.target.checked })} />
                </label>
              </div>
              </>}
              <div className="pc-label">Блоки и порядок</div>
              <div className="pc-order-list">
                {order.map((id, idx) => {
                  const block = cfg.blocks.find((entry) => entry.id === id);
                  const names: Record<string, string> = area === 'player' ? PLAYER_BLOCKS : HOME_BLOCKS;
                  const label = names[id] ?? (block?.title || 'Свой блок');
                  return <div key={id} className="pc-block-row" data-drop-target={dropTarget === id || undefined}
                    onDragOver={event => { if (dragged && dragged !== id) { event.preventDefault(); setDropTarget(id); } }}
                    onDrop={event => {
                      event.preventDefault();
                      if (dragged) moveBlock(order.findIndex(blockId => blockId === dragged), idx);
                      setDragged(undefined); setDropTarget(undefined);
                    }}>
                    <div className="pc-order-item">
                      <span className="pc-drag" draggable title="Перетащить блок" aria-hidden="true"
                        onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', id); setDragged(id); }}
                        onDragEnd={() => { setDragged(undefined); setDropTarget(undefined); }}><DotsSixVertical size={17} /></span>
                      <label className="pc-block-visibility">
                        <input type="checkbox" checked={!hidden.has(id)} onChange={() => toggleBlock(idx)} aria-label={`Показывать «${label}»`} />
                        {label}
                      </label>
                      <div className="pc-order-btns">
                        {block && <button type="button" className="btn btn-ghost btn-sm" aria-expanded={editing === id} onClick={() => setEditing(editing === id ? null : block.id)}>Изменить</button>}
                        <button type="button" className="icon-btn" disabled={idx === 0} onClick={() => moveBlock(idx, idx - 1)} aria-label={`Выше «${label}»`}>
                          <ArrowUp size={16} />
                        </button>
                        <button type="button" className="icon-btn" disabled={idx === order.length - 1} onClick={() => moveBlock(idx, idx + 1)} aria-label={`Ниже «${label}»`}>
                          <ArrowDown size={16} />
                        </button>
                      </div>
                    </div>
                    {block && editing === id && <div className="pc-block-editor">
                      <label>Заголовок<input className="input" value={block.title} maxLength={80} onChange={(event) => patchBlock(block.id, { title: event.target.value })} /></label>
                      <label>Текст<textarea className="pc-textarea" value={block.text} maxLength={1200} onChange={(event) => patchBlock(block.id, { text: event.target.value })} /></label>
                      <label>Ссылка на раздел<input className="input" defaultValue={block.href ?? ''} placeholder="#/library" maxLength={302}
                        onBlur={(event) => patchBlock(block.id, { href: event.target.value.trim() })} /></label>
                      <code>[data-custom-block="{block.id}"]</code>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                        commit({ ...cfg, blocks: cfg.blocks.filter((entry) => entry.id !== id) });
                        setEditing(null);
                      }}><Trash size={16} /> Удалить блок</button>
                    </div>}
                  </div>;
                })}
              </div>
              <button type="button" className="btn btn-secondary btn-sm pc-add-block" disabled={cfg.blocks.length >= 24} onClick={addBlock}><Plus size={16} /> Добавить свой блок</button>
            </div>
          )}

          {tab === 'code' && (
            <div className="pc-section">
              <div className="pc-ai-help">
                <strong>Как оформить приложение через нейросеть</strong>
                <ol>
                  <li>Скопируйте промпт кнопкой ниже.</li>
                  <li>Вставьте его в нейросеть и допишите, что хотите изменить.</li>
                  <li>Вставьте ответ в поле ниже — CSS или JSON определяется сам — и нажмите «Применить».</li>
                </ol>
                <p className="caption muted">Промпт уже объясняет нейросети, какие цвета, селекторы и формат ответа использовать. Можно вставить и свой готовый CSS.</p>
                <p className="caption muted">Безопасно менять только цвета, фон, рамки, радиусы, тени и шрифты. Размеры, отступы, позиционирование и display приложение не применяет — иначе кнопки и сетка ломаются.</p>
              </div>
              <div className="pc-code-actions">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyPrompt()}>
                  {copiedPrompt ? <Check size={15} /> : <Copy size={15} />}
                  Скопировать промпт для нейросети
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleExport}>
                  <Download size={15} /> Экспорт JSON
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => fileRef.current?.click()}>
                  <Upload size={15} /> Импорт JSON
                </button>
                <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void handleImportFile(e.target.files?.[0])} />
              </div>

              <div className="pc-row">
                <div>
                  <div className="pc-row-title">Акцент приложения</div>
                  <div className="caption muted">Например #ff6b8b или пусто</div>
                </div>
                <input
                  className="input"
                  aria-label="Цвет акцента"
                  style={{ width: 160 }}
                  placeholder="#5eead4"
                  value={accentVar}
                  onChange={(e) => setAccentVar(e.target.value)}
                />
              </div>

              <label className="pc-label" htmlFor="pc-css-editor">Вставьте CSS или JSON для всего приложения</label>
              <textarea
                id="pc-css-editor"
                className="pc-textarea"
                spellCheck={false}
                placeholder={':root { --accent: #ff6b8b; --radius-card: 4px; }\n.fp-info { background: transparent; }'}
                value={cssDraft}
                onChange={(e) => setCssDraft(e.target.value)}
              />
              {skipped.length > 0 && <p className="caption">Пропущенные свойства и правила ({skipped.length}) · {[...new Set(skipped)].join(', ')}</p>}
              <div className="pc-code-footer">
                <button type="button" className="btn btn-primary btn-sm" onClick={applyCustomCss}>
                  Применить
                </button>
              </div>
            </div>
          )}
        </div>

        <p className="caption pc-status" role="status" hidden={peek || !status}>{status}</p>
        <footer className="pc-foot" hidden={peek}>
          <div className="pc-head-actions">
            <button type="button" className="icon-btn" disabled={!undo.length} aria-label="Отменить изменение" title="Отменить изменение" onClick={() => jump('undo')}><ArrowCounterClockwise size={16} /></button>
            <button type="button" className="icon-btn" disabled={!redo.length} aria-label="Вернуть изменение" title="Вернуть изменение" onClick={() => jump('redo')}><ArrowClockwise size={16} /></button>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              const def = remember(resetPlayerCustom);
              setCssDraft(def.customCss);
              setAccentVar('');
              toast('Оформление сброшено');
            }}
          >
            <ArrowCounterClockwise size={15} /> Сбросить всё
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
            Готово
          </button>
        </footer>
      </div>
    </dialog>
  );
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}
