import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ArrowCounterClockwise, ArrowDown, ArrowUp, Check, Code, Copy, Download, PaintBrush, Plus, Sliders, Trash, Upload, X } from '@phosphor-icons/react';
import {
  AI_STYLE_PROMPT_TEMPLATE,
  applyPlayerPreset,
  exportPlayerCustomJson,
  HOME_BLOCKS,
  importPlayerCustomJson,
  PLAYER_BLOCKS,
  PLAYER_PRESETS,
  resetPlayerCustom,
  savePlayerCustom,
  usePlayerCustom,
  type CoverPosition,
  type CustomBlock,
  type PlayerFontFamily,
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
    savePlayerCustom({
      ...cfg,
      preset: 'custom',
      layout: { ...cfg.layout, ...patch },
    });
  };

  const order = area === 'player' ? cfg.layout.controlsOrder : cfg.home.order;
  const hidden = new Set<string>(area === 'player' ? cfg.layout.hiddenBlocks : cfg.home.hidden);
  const moveBlock = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (area === 'player') {
      const next = [...cfg.layout.controlsOrder];
      [next[index], next[target]] = [next[target], next[index]];
      patchLayout({ controlsOrder: next });
    } else {
      const next = [...cfg.home.order];
      [next[index], next[target]] = [next[target], next[index]];
      savePlayerCustom({ ...cfg, home: { ...cfg.home, order: next } });
    }
  };

  const toggleBlock = (index: number) => {
    if (area === 'player') {
      const id = cfg.layout.controlsOrder[index];
      const next = cfg.layout.hiddenBlocks;
      patchLayout({ hiddenBlocks: next.includes(id) ? next.filter((item) => item !== id) : [...next, id] });
    } else {
      const id = cfg.home.order[index];
      const next = cfg.home.hidden;
      savePlayerCustom({ ...cfg, home: { ...cfg.home, hidden: next.includes(id) ? next.filter((item) => item !== id) : [...next, id] } });
    }
  };

  const addBlock = () => {
    const id = `custom-${crypto.randomUUID()}` as const;
    savePlayerCustom({ ...cfg, blocks: [...cfg.blocks, { id, area, title: 'Новый блок', text: '' }] });
    setEditing(id);
  };

  const patchBlock = (id: CustomBlock['id'], patch: Partial<CustomBlock>) => {
    savePlayerCustom({ ...cfg, blocks: cfg.blocks.map((block) => block.id === id ? { ...block, ...patch } : block) });
  };

  const acceptConfig = (text: string) => {
    const imported = savePlayerCustom(importPlayerCustomJson(text));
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
    savePlayerCustom({
      ...cfg,
      preset: 'custom',
      customCss: source,
      customVars: vars,
      layout: { ...cfg.layout, showControlPanel: source && !cfg.customCss ? false : cfg.layout.showControlPanel },
    });
    setCssDraft(source);
    toast('Оформление применено');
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
      className="pc-backdrop"
      aria-label="Оформление приложения"
      ref={backdropRef}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="pc-modal" ref={dialogRef}>
        <header className="pc-head">
          <div>
            <h2>Оформление приложения</h2>
            <p className="caption muted">Открыть редактор в любой момент · Ctrl+Shift+,</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Закрыть" onClick={onClose} autoFocus>
            <X size={20} />
          </button>
        </header>

        <div className="pc-tabs" role="tablist">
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

        <div className="pc-body">
          {tab === 'style' && (
            <div className="pc-section">
              <label className="pc-row">
                <span>Шрифт приложения</span>
                <select className="select" value={cfg.app.fontFamily}
                  onChange={(event) => savePlayerCustom({ ...cfg, app: { ...cfg.app, fontFamily: event.target.value as PlayerFontFamily } })}>
                  {Object.entries(FONTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              <div className="pc-row pc-slider-row">
                <label htmlFor="app-radius"><span className="pc-row-title">Скругление карточек и панелей</span><span className="caption muted">Влияет на карточки, панели и док</span></label>
                <div className="pc-slider-control">
                  <input id="app-radius" className="range" type="range" min={0} max={36} step={1}
                    value={cfg.app.radius ?? 14} style={fill(cfg.app.radius ?? 14, 0, 36)}
                    aria-valuetext={cfg.app.radius === null ? 'По теме' : `${cfg.app.radius} пикселей`}
                    onChange={(event) => savePlayerCustom({ ...cfg, app: { ...cfg.app, radius: Number(event.target.value) } })} />
                  <span className="pc-slider-value">{cfg.app.radius === null ? 'По теме' : `${cfg.app.radius} px`}</span>
                  <button type="button" className="icon-btn" aria-label="Сбросить скругление приложения" title="По теме" disabled={cfg.app.radius === null}
                    onClick={() => savePlayerCustom({ ...cfg, app: { ...cfg.app, radius: null } })}>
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
                      onClick={() => applyPlayerPreset(id)}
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
                    onClick={() => savePlayerCustom({ ...cfg, preset: 'custom', scrubberStyle: id })}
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
                  return <div key={id} className="pc-block-row">
                    <div className="pc-order-item">
                      <label className="pc-block-visibility">
                        <input type="checkbox" checked={!hidden.has(id)} onChange={() => toggleBlock(idx)} aria-label={`Показывать «${label}»`} />
                        {label}
                      </label>
                      <div className="pc-order-btns">
                        {block && <button type="button" className="btn btn-ghost btn-sm" aria-expanded={editing === id} onClick={() => setEditing(editing === id ? null : block.id)}>Изменить</button>}
                        <button type="button" className="icon-btn" disabled={idx === 0} onClick={() => moveBlock(idx, -1)} aria-label={`Выше «${label}»`}>
                          <ArrowUp size={16} />
                        </button>
                        <button type="button" className="icon-btn" disabled={idx === order.length - 1} onClick={() => moveBlock(idx, 1)} aria-label={`Ниже «${label}»`}>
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
                        savePlayerCustom({ ...cfg, blocks: cfg.blocks.filter((entry) => entry.id !== id) });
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
                placeholder={':root { --accent: #ff6b8b; --radius-card: 4px; }\n.fp-info { background: transparent; }\n.home-shortcuts { display: none; }'}
                value={cssDraft}
                onChange={(e) => setCssDraft(e.target.value)}
              />
              <div className="pc-code-footer">
                <button type="button" className="btn btn-primary btn-sm" onClick={applyCustomCss}>
                  Применить
                </button>
              </div>
            </div>
          )}
        </div>

        <footer className="pc-foot">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              const def = resetPlayerCustom();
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
