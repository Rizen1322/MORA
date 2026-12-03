import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ArrowCounterClockwise, ArrowDown, ArrowUp, Check, Code, Copy, Download, PaintBrush, Sliders, Upload, X } from '@phosphor-icons/react';
import {
  AI_STYLE_PROMPT_TEMPLATE,
  applyPlayerPreset,
  exportPlayerCustomJson,
  importPlayerCustomJson,
  PLAYER_PRESETS,
  resetPlayerCustom,
  savePlayerCustom,
  usePlayerCustom,
  type CoverPosition,
  type PlayerBlockId,
  type PlayerFontFamily,
  type PlayerPresetId,
  type ScrubberStyle,
} from '../lib/player-custom.ts';
import { useApp } from '../store/app.ts';
import { useDialogFocus } from './common.tsx';

type Tab = 'style' | 'layout' | 'code';

const BLOCK_LABELS: Record<PlayerBlockId, string> = {
  meta: 'Название, артист и альбом',
  automix: 'Плашка AutoMix и выбор стиля',
  scrubber: 'Полоса прогресса / волна',
  transport: 'Кнопки Play / Назад / Вперёд',
  extras: 'Реакции, текст, громкость',
};

export function PlayerCustomizerModal({ onClose }: { onClose: () => void }) {
  const cfg = usePlayerCustom();
  const toast = useApp((s) => s.toast);
  const dialogRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useDialogFocus(dialogRef, onClose);

  const [tab, setTab] = useState<Tab>('style');
  const [cssDraft, setCssDraft] = useState(cfg.customCss);
  const [accentVar, setAccentVar] = useState(cfg.customVars['--accent'] ?? '');
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  // The modal is portalled out of the full player: keep the page from scrolling
  // behind it and carry the player's accent overrides so the UI never falls back
  // to the default emerald accent.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);
  const modalStyle: Record<string, string> = {};
  for (const [key, value] of Object.entries(cfg.customVars)) {
    if (key.startsWith('--')) modalStyle[key] = value;
  }
  if (modalStyle['--accent']) {
    if (!modalStyle['--accent-soft']) modalStyle['--accent-soft'] = `color-mix(in srgb, ${modalStyle['--accent']} 72%, white)`;
    if (!modalStyle['--accent-wash']) modalStyle['--accent-wash'] = `color-mix(in srgb, ${modalStyle['--accent']} 18%, transparent)`;
  }
  useLayoutEffect(() => {
    const modal = dialogRef.current;
    if (!modal) return;
    const player = document.querySelector<HTMLElement>('.full-player');
    const style = getComputedStyle(player ?? document.documentElement);
    for (const name of ['--accent', '--accent-soft', '--accent-wash', '--on-accent']) {
      if (modalStyle[name]) continue;
      const value = style.getPropertyValue(name).trim();
      if (value) modal.style.setProperty(name, value);
    }
  }, []);

  const patchLayout = (patch: Partial<typeof cfg.layout>) => {
    savePlayerCustom({
      ...cfg,
      preset: 'custom',
      layout: { ...cfg.layout, ...patch },
    });
  };

  const moveBlock = (index: number, delta: -1 | 1) => {
    const next = [...cfg.layout.controlsOrder];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    patchLayout({ controlsOrder: next });
  };

  const applyCustomCss = () => {
    const vars = { ...cfg.customVars };
    if (accentVar.trim()) vars['--accent'] = accentVar.trim();
    else delete vars['--accent'];
    savePlayerCustom({
      ...cfg,
      preset: 'custom',
      customCss: cssDraft,
      customVars: vars,
    });
    toast('Стиль плеера применён');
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
    a.download = 'mora-player-style.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      const imported = savePlayerCustom(importPlayerCustomJson(text));
      setCssDraft(imported.customCss);
      setAccentVar(imported.customVars['--accent'] ?? '');
      toast('Стиль импортирован');
    } catch {
      toast('Некорректный JSON-файл стиля');
    }
  };

  const content = (
    <div className="pc-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="pc-modal" style={modalStyle as CSSProperties} ref={dialogRef} role="dialog" aria-modal="true" aria-label="Кастомизация плеера">
        <header className="pc-head">
          <div>
            <h2>Кастомизация плеера</h2>
            <p className="caption muted">Полоса прогресса, расположение блоков и клиентский CSS/JSON</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Закрыть" onClick={onClose}>
            <X size={20} />
          </button>
        </header>

        <div className="pc-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'style'} className={`pc-tab ${tab === 'style' ? 'active' : ''}`} onClick={() => setTab('style')}>
            <PaintBrush size={16} /> Стиль и полоса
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
              <div className="pc-label">Готовые пресеты</div>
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
                  <option value="inherit">Стандартный MORA</option>
                  <option value="system">Системный (SF / Segoe)</option>
                  <option value="grotesk">Геометрический гротеск</option>
                  <option value="mono">Моноширинный</option>
                  <option value="serif">Антиква (Editorial)</option>
                </select>
              </div>

              <div className="pc-row">
                <div>
                  <div className="pc-row-title">Скругление обложки</div>
                  <div className="caption muted">{cfg.layout.coverRadius} px</div>
                </div>
                <input
                  className="range"
                  style={{ width: 160 }}
                  type="range"
                  min={0}
                  max={36}
                  step={2}
                  value={cfg.layout.coverRadius}
                  onChange={(e) => patchLayout({ coverRadius: Number(e.target.value) })}
                />
              </div>
            </div>
          )}

          {tab === 'layout' && (
            <div className="pc-section">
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
              </div>

              <div className="pc-label">Порядок блоков управления</div>
              <div className="pc-order-list">
                {cfg.layout.controlsOrder.map((block, idx) => (
                  <div key={block} className="pc-order-item">
                    <span>{BLOCK_LABELS[block]}</span>
                    <div className="pc-order-btns">
                      <button type="button" className="icon-btn" disabled={idx === 0} onClick={() => moveBlock(idx, -1)} aria-label="Выше">
                        <ArrowUp size={16} />
                      </button>
                      <button type="button" className="icon-btn" disabled={idx === cfg.layout.controlsOrder.length - 1} onClick={() => moveBlock(idx, 1)} aria-label="Ниже">
                        <ArrowDown size={16} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'code' && (
            <div className="pc-section">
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
                  <div className="pc-row-title">Переопределить акцент (--accent)</div>
                  <div className="caption muted">Например #ff6b8b или пусто</div>
                </div>
                <input
                  className="input"
                  style={{ width: 160 }}
                  placeholder="#5eead4"
                  value={accentVar}
                  onChange={(e) => setAccentVar(e.target.value)}
                />
              </div>

              <label className="pc-label" htmlFor="pc-css-editor">Пользовательский CSS (применяется локально)</label>
              <textarea
                id="pc-css-editor"
                className="pc-textarea"
                spellCheck={false}
                placeholder={'.full-player {\n  background: radial-gradient(circle at top, #182c25, #050807);\n}\n.fp-title {\n  letter-spacing: -0.05em;\n}'}
                value={cssDraft}
                onChange={(e) => setCssDraft(e.target.value)}
              />
              <div className="pc-code-footer">
                <button type="button" className="btn btn-primary btn-sm" onClick={applyCustomCss}>
                  Применить CSS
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
              toast('Оформление плеера сброшено');
            }}
          >
            <ArrowCounterClockwise size={15} /> Сбросить всё
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
            Готово
          </button>
        </footer>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}
