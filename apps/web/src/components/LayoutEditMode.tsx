import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowClockwise, ArrowCounterClockwise, ArrowDown, ArrowUp, ArrowsOutSimple, Crosshair, DotsSixVertical, EyeSlash, Sliders, Trash } from '@phosphor-icons/react';
import { AREA_BLOCKS, getBlockPlacement, getPlayerCustom, openAppearanceEditor, savePlayerCustom, setBlockPlacement, usePlayerCustom, type BlockId, type LayoutArea, type PlayerCustomConfig } from '../lib/player-custom.ts';
import { useT } from '../i18n/index.ts';
import { useRoute } from '../lib/router.ts';

import { GRID_COLUMNS, MAX_BLOCK_HEIGHT, MIN_BLOCK_SPAN, normaliseBlockFrame, setBlockFrame, usesBlockGrid, type BlockFrame } from '../lib/responsive-layout.ts';

const selector = '[data-player-block], [data-home-block], [data-sidebar-block], [data-dock-block], [data-custom-block]';
const identify = (el: HTMLElement, cfg: PlayerCustomConfig): { area: LayoutArea; id: BlockId } | undefined => {
  const { playerBlock, homeBlock, sidebarBlock, dockBlock, customBlock } = el.dataset;
  const block = cfg.blocks.find(entry => entry.id === (customBlock ?? homeBlock));
  if (block) return { area: block.area, id: block.id };
  const pair = playerBlock ? ['player', playerBlock] : homeBlock ? ['home', homeBlock] : sidebarBlock ? ['sidebar', sidebarBlock] : ['dock', dockBlock];
  const [area, id] = pair as [LayoutArea, BlockId | undefined];
  if (id && Object.hasOwn(AREA_BLOCKS[area], id)) return { area, id };
};

export function LayoutEditMode({ onClose }: { onClose: () => void }) {
  const { tr, language } = useT();
  const { path } = useRoute();
  const cfg = usePlayerCustom();
  const toolbar = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const dimensions = useRef<HTMLSpanElement>(null);
  const grips = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ id: number; kind: 'move' | 'resize'; x: number; y: number; rect: DOMRect; area: HTMLElement; resized?: BlockFrame; moved: boolean } | null>(null);
  const [armed, setArmed] = useState(false);
  const [selected, setSelected] = useState<HTMLElement>();
  const [undo, setUndo] = useState<PlayerCustomConfig[]>([]);
  const [redo, setRedo] = useState<PlayerCustomConfig[]>([]);
  const [status, setStatus] = useState('');
  const [catalog, setCatalog] = useState<HTMLElement[]>([]);
  const selection = selected?.isConnected ? identify(selected, cfg) : undefined;
  const place = selection && getBlockPlacement(cfg, selection.area);
  const index = selection && place ? place.order.indexOf(selection.id) : -1;
  const block = cfg.blocks.find(entry => entry.id === selection?.id);
  const label = (el: HTMLElement) => {
    const item = identify(el, cfg);
    if (!item) return '';
    const custom = cfg.blocks.find(entry => entry.id === item.id);
    const names: Partial<Record<BlockId, string>> = AREA_BLOCKS[item.area];
    return custom?.title || (language === 'en' ? item.id : names[item.id]) || item.id;
  };

  function update(next: PlayerCustomConfig, message: string) {
    const previous = getPlayerCustom();
    setUndo(history => [...history.slice(-39), previous]);
    savePlayerCustom(next);
    setRedo([]);
    setStatus(message);
  }
  function historyStep(direction: 'undo' | 'redo') {
    const [source, setSource, setOther] = direction === 'undo' ? [undo, setUndo, setRedo] : [redo, setRedo, setUndo];
    const previous = source.at(-1);
    if (!previous) return;
    const current = getPlayerCustom();
    setOther(history => [...history.slice(-39), current]);
    setSource(source.slice(0, -1));
    savePlayerCustom(previous);
    setStatus(direction === 'undo' ? tr('Правка отменена', 'Edit undone') : tr('Правка возвращена', 'Edit redone'));
  }
  function move(delta: number) {
    if (!selection || !place || index < 0 || !place.order[index + delta]) return;
    const order = [...place.order];
    [order[index], order[index + delta]] = [order[index + delta], order[index]];
    update(setBlockPlacement(cfg, selection.area, { ...place, order }), tr('Блок перемещён', 'Block moved'));
  }

  const blockFrame = selection && cfg.frames?.[selection.area]?.[selection.id];
  const changeFrame = (next?: BlockFrame) => {
    if (!selection || JSON.stringify(blockFrame) === JSON.stringify(normaliseBlockFrame(selection.area, next))) return;
    update(setBlockFrame(cfg, selection.area, selection.id, next), tr('Размер или положение обновлены', 'Size or position updated'));
  };

  function startGesture(event: ReactPointerEvent<HTMLButtonElement>, kind: 'resize' | 'move') {
    if (event.button !== 0 || !selected || !selection) return;
    const area = selected.closest<HTMLElement>('[data-layout-area]');
    if (!area) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { id: event.pointerId, kind, x: event.clientX, y: event.clientY, rect: selected.getBoundingClientRect(), area, moved: false };
  }

  function previewGesture(event: ReactPointerEvent<HTMLButtonElement>) {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId || !selection || !ghost.current) return;
    const dx = event.clientX - active.x, dy = event.clientY - active.y;
    if (!active.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    active.moved = true;
    const { rect, area } = active;
    let x = rect.x, y = rect.y, width = rect.width, height = rect.height;
    if (active.kind === 'resize') {
      const grid = usesBlockGrid(selection.area);
      const gap = 12;
      const cell = (area.clientWidth + gap) / GRID_COLUMNS;
      const proposed = { ...blockFrame };
      if (grid && area.clientWidth > 540 && Math.abs(dx) >= 4) {
        proposed.span = Math.max(MIN_BLOCK_SPAN, Math.min(GRID_COLUMNS, Math.round((rect.width + dx + gap) / cell)));
        proposed.column = Math.min(proposed.column ?? 1, GRID_COLUMNS - proposed.span + 1);
        x = area.getBoundingClientRect().left + (proposed.column - 1) * cell;
        width = proposed.span * cell - gap;
      } else if (selection.area === 'dock' && Math.abs(dx) >= 4) {
        const defaultSpan = selection.id === 'playback' ? 14 : 12;
        const oldSpan = blockFrame?.span ?? defaultSpan;
        const target = Math.max(6, Math.min(18, Math.round(oldSpan * Math.max(1, rect.width + dx) / rect.width)));
        proposed.span = target;
        width = Math.min(area.clientWidth, rect.width * target / oldSpan);
      }
      if (selection.area !== 'dock' && Math.abs(dy) >= 4) {
        proposed.height = Math.min(MAX_BLOCK_HEIGHT, Math.max(0, Math.round((rect.height + dy) / 8) * 8));
        height = Math.max(16, proposed.height);
      }
      active.resized = proposed;
    } else {
      x += dx;
      y += dy;
    }
    ghost.current.hidden = false;
    Object.assign(ghost.current.style, { transform: `translate(${x}px, ${y}px)`, width: `${width}px`, height: `${height}px` });
    ghost.current.textContent = active.kind === 'resize' ? `${Math.round(width)} × ${Math.round(height)}` : label(selected!);
  }

  function endGesture(event: ReactPointerEvent<HTMLButtonElement>, commit: boolean) {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    gesture.current = null;
    if (ghost.current) ghost.current.hidden = true;
    if (!commit || !active.moved || !selection || !place) return;
    if (active.kind === 'resize') { if (active.resized) changeFrame(active.resized); return; }
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    const destArea = hit?.closest<HTMLElement>('[data-layout-area]');
    const dest = destArea?.dataset.layoutArea as LayoutArea | undefined;
    if (!destArea || !dest || (dest !== selection.area && (!block || dest === 'dock'))) return;
    const target = hit?.closest<HTMLElement>(selector);
    const item = target && identify(target, cfg);
    const destPlacement = getBlockPlacement(cfg, dest);
    const order = destPlacement.order.filter(id => id !== selection.id);
    const targetIndex = item?.area === dest ? order.indexOf(item.id) : -1;
    if (targetIndex >= 0 && target) {
      const rect = target.getBoundingClientRect();
      const after = dest === 'dock' ? event.clientX > rect.left + rect.width / 2 : event.clientY > rect.top + rect.height / 2;
      order.splice(targetIndex + Number(after), 0, selection.id);
    } else if (item?.id === selection.id) order.splice(index, 0, selection.id);
    else order.push(selection.id);
    let frame = blockFrame;
    if (usesBlockGrid(dest) && destArea.clientWidth > 540 && frame?.span) {
      const bounds = destArea.getBoundingClientRect();
      const cell = (destArea.clientWidth + 12) / GRID_COLUMNS;
      frame = { ...frame, column: Math.round((event.clientX - bounds.left) / cell - frame.span / 2) + 1 };
    }
    const next = dest === selection.area ? cfg : {
      ...cfg, blocks: cfg.blocks.map(entry => entry.id === selection.id ? { ...entry, area: dest as Exclude<LayoutArea, 'dock'> } : entry),
    };
    update(setBlockPlacement(setBlockFrame(next, dest, selection.id, frame), dest, { ...destPlacement, order }), tr('Блок перемещён', 'Block moved'));
    if (dest !== selection.area) setSelected(undefined);
  }

  useEffect(() => { toolbar.current?.querySelector('button')?.focus(); }, []);
  useEffect(() => { setSelected(undefined); setCatalog([]); }, [path]);
  useEffect(() => {
    const art = overlay.current, box = frame.current, size = dimensions.current, handles = grips.current;
    if (!art || !box || !size || !handles) return;
    let last: { x: number; y: number } | undefined;
    let raf = 0;
    const find = (el: Element | null) => el?.closest<HTMLElement>(selector);
    const measure = () => {
      raf = 0;
      const target = last && document.elementFromPoint(last.x, last.y);
      const hovering = target && find(target);
      const modal = document.querySelector('dialog[open], .modal-back');
      const current = selected?.isConnected ? selected : undefined;
      const rect = !modal && ((armed ? hovering : current ?? hovering) || current)?.getBoundingClientRect();
      toolbar.current?.toggleAttribute('data-bottom', !!current && !!rect && rect.bottom < innerHeight * .58);
      handles.hidden = !current || !!modal || armed || !rect || rect.right <= 0 || rect.bottom <= 0 || rect.x >= innerWidth || rect.y >= innerHeight;
      if (!handles.hidden && rect) {
        handles.style.setProperty('--grip-left', `${Math.max(3, rect.left + 5)}px`);
        handles.style.setProperty('--grip-top', `${Math.min(innerHeight - 33, Math.max(3, rect.top + 5))}px`);
        handles.style.setProperty('--grip-right', `${Math.min(innerWidth - 32, Math.max(3, rect.right - 32))}px`);
        handles.style.setProperty('--grip-bottom', `${Math.min(innerHeight - 32, Math.max(3, rect.bottom - 32))}px`);
      }
      art.toggleAttribute('data-pointing', !!last && !modal && !!target && !target.closest('.layout-edit-toolbar'));
      box.hidden = !rect || !rect.width || !rect.height;
      if (!rect || box.hidden) return;
      box.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
      box.style.width = `${rect.width}px`;
      box.style.height = `${rect.height}px`;
      size.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
    };
    const wake = () => { if (!raf) raf = requestAnimationFrame(measure); };
    const point = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      last = { x: e.clientX, y: e.clientY };
      art.style.setProperty('--crosshair-x', `${e.clientX}px`);
      art.style.setProperty('--crosshair-y', `${e.clientY}px`);
      wake();
    };
    const leave = (e: PointerEvent) => { if (!e.relatedTarget) { last = undefined; wake(); } };
    const choose = (target: EventTarget | null) => target instanceof Element && find(target);
    const select = (e: MouseEvent) => {
      if ((!armed && !e.altKey) || e.button !== 0 || document.querySelector('dialog[open], .modal-back')) return;
      const el = choose(e.target);
      if (!el) return;
      e.preventDefault(); e.stopPropagation();
      setSelected(el); setArmed(false); setStatus('');
    };
    const keys = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open], .modal-back') || (e.target instanceof Element && e.target.closest('[role="menu"]'))) return;
      if (e.altKey && e.key === 'Enter') {
        const el = choose(e.target);
        if (el) { e.preventDefault(); e.stopPropagation(); setSelected(el); setArmed(false); }
      } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        if (gesture.current) { gesture.current = null; if (ghost.current) ghost.current.hidden = true; }
        else if (armed) setArmed(false); else onClose();
      }
    };
    const observer = new ResizeObserver(wake);
    if (selected) observer.observe(selected);
    window.addEventListener('pointermove', point, { passive: true });
    window.addEventListener('pointerout', leave);
    window.addEventListener('scroll', wake, true);
    window.addEventListener('resize', wake);
    window.addEventListener('click', select, true);
    window.addEventListener('keydown', keys, true);
    wake();
    return () => {
      cancelAnimationFrame(raf);
      art.removeAttribute('data-pointing');
      observer.disconnect();
      window.removeEventListener('pointermove', point);
      window.removeEventListener('pointerout', leave);
      window.removeEventListener('scroll', wake, true);
      window.removeEventListener('resize', wake);
      window.removeEventListener('click', select, true);
      window.removeEventListener('keydown', keys, true);
    };
  }, [armed, cfg, onClose, selected]);

  return createPortal(<>
    <div className="layout-crosshair" aria-hidden="true" ref={overlay}><i /><i /><div className="layout-crosshair-box" ref={frame} hidden><span ref={dimensions} /></div></div>
    <div className="layout-gesture-preview" ref={ghost} hidden aria-hidden="true" />
    <div className="layout-grips" ref={grips} hidden>
      {(['move', 'resize'] as const).map(kind => <button key={kind} type="button" className={`layout-grip layout-grip-${kind}`}
        tabIndex={-1} aria-label={kind === 'move' ? tr('Переместить блок', 'Drag block') : tr('Изменить размер блока', 'Resize block')}
        title={kind === 'move' ? tr('Потяните блок', 'Drag the block') : tr('Потяните за угол', 'Drag the corner')}
        onPointerDown={event => startGesture(event, kind)} onPointerMove={previewGesture}
        onPointerUp={event => endGesture(event, true)} onPointerCancel={event => endGesture(event, false)} onLostPointerCapture={event => endGesture(event, false)}>
        {kind === 'move' ? <DotsSixVertical size={17} /> : <ArrowsOutSimple size={15} />}
      </button>)}
    </div>
    <div className="layout-edit-toolbar" ref={toolbar} aria-label={tr('Правка на экране', 'On-screen editor')}>
      <div className="layout-edit-heading"><strong>{tr('Правка на экране', 'On-screen editor')}</strong><span>{tr('Alt + клик / Enter — выбрать блок', 'Alt + click / Enter to select a block')}</span></div>
      <div className="layout-edit-actions">
        <button type="button" className="btn btn-secondary btn-sm" aria-pressed={armed} onClick={() => setArmed(!armed)}><Crosshair size={16} />{armed ? tr('Кликните по блоку', 'Click a block') : tr('Выбрать блок', 'Pick block')}</button>
        <select className="select" aria-label={tr('Видимые блоки', 'Visible blocks')} value={catalog.indexOf(selected!)} onFocus={() => {
          const stage = document.querySelector('.full-player:not([inert])') ?? document.getElementById('root');
          setCatalog(Array.from(stage?.querySelectorAll<HTMLElement>(selector) ?? []).filter(el => el.getClientRects().length > 0));
        }} onChange={e => setSelected(catalog[Number(e.target.value)])}>
          <option value={-1}>{tr('Блоки страницы', 'Page blocks')}</option>
          {catalog.map((el, i) => <option key={i} value={i}>{label(el)}</option>)}
        </select>
        <button type="button" className="icon-btn" disabled={!undo.length} aria-label={tr('Отменить правку', 'Undo edit')} onClick={() => historyStep('undo')}><ArrowCounterClockwise size={18} /></button>
        <button type="button" className="icon-btn" disabled={!redo.length} aria-label={tr('Вернуть правку', 'Redo edit')} onClick={() => historyStep('redo')}><ArrowClockwise size={18} /></button>
        <button type="button" className="icon-btn" aria-label={tr('Настройки оформления', 'Appearance settings')} onClick={openAppearanceEditor}><Sliders size={18} /></button>
        <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>{tr('Готово', 'Done')}</button>
      </div>
      {selection && place && selected && <div className="layout-edit-actions layout-edit-selection">
        <strong>{label(selected)}</strong>
        <button type="button" className="icon-btn" disabled={index < 1} aria-label={tr('Раньше', 'Move earlier')} onClick={() => move(-1)}><ArrowUp size={18} /></button>
        <button type="button" className="icon-btn" disabled={index < 0 || index >= place.order.length - 1} aria-label={tr('Дальше', 'Move later')} onClick={() => move(1)}><ArrowDown size={18} /></button>
        <button type="button" className="icon-btn" aria-label={tr('Скрыть блок', 'Hide block')} onClick={() => {
          update(setBlockPlacement(cfg, selection.area, { ...place, hidden: [...place.hidden, selection.id] }), tr('Блок скрыт', 'Block hidden'));
          setSelected(undefined);
        }}><EyeSlash size={18} /></button>
        {block && <button type="button" className="icon-btn" aria-label={tr('Удалить свой блок', 'Delete custom block')} onClick={() => {
          update({ ...cfg, blocks: cfg.blocks.filter(entry => entry.id !== block.id) }, tr('Блок удалён', 'Block deleted')); setSelected(undefined);
        }}><Trash size={18} /></button>}
      </div>}
      {selection && <div className="layout-edit-actions layout-edit-dimensions">
        {usesBlockGrid(selection.area) && <>
          <label>{tr('Ширина', 'Width')}
            <select className="select" aria-label={tr('Ширина блока', 'Block width')} value={blockFrame?.span ?? 12} onChange={event => changeFrame({ ...blockFrame, span: Number(event.target.value) })}>
              {[6, 8, 10, 12].concat(blockFrame?.span && ![6, 8, 10, 12].includes(blockFrame.span) ? [blockFrame.span] : []).sort((a, b) => a - b).map(span => <option key={span} value={span}>{span}/12</option>)}
            </select>
          </label>
          <label>{tr('Колонка', 'Column')}
            <input className="input" type="number" aria-label={tr('Колонка блока', 'Block column')} min={1} max={13 - (blockFrame?.span ?? 12)} value={blockFrame?.column ?? 1}
              onChange={event => changeFrame({ ...blockFrame, column: Number(event.target.value) })} />
          </label>
        </>}
        {selection.area === 'dock' ? <label>{tr('Вес', 'Width weight')}
          <input className="input" type="number" aria-label={tr('Ширина блока', 'Block width')} min={6} max={18} value={blockFrame?.span ?? (selection.id === 'playback' ? 14 : 12)}
            onChange={event => changeFrame({ span: Number(event.target.value) })} />
        </label> : <label>{tr('Мин. высота', 'Min. height')}
          <input className="input" type="number" aria-label={tr('Минимальная высота блока', 'Minimum block height')} min={0} max={480} step={8} value={blockFrame?.height ?? 0}
            onChange={event => changeFrame({ ...blockFrame, height: Number(event.target.value) })} />
        </label>}
        <button type="button" className="btn btn-ghost btn-sm" disabled={!blockFrame} onClick={() => changeFrame()}>{tr('Размер по умолчанию', 'Reset size')}</button>
      </div>}
      {block && <details className="layout-edit-inline">
        <summary>{tr('Править текст блока', 'Edit block text')}</summary>
        <form key={block.id} onSubmit={event => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const title = String(fields.get('title') ?? ''), text = String(fields.get('text') ?? '');
          update({ ...cfg, blocks: cfg.blocks.map(entry => entry.id === block.id ? { ...entry, title, text } : entry) }, tr('Свой блок обновлён', 'Custom block updated'));
        }}>
          <input className="input" name="title" aria-label={tr('Заголовок', 'Title')} defaultValue={block.title} maxLength={80} />
          <textarea className="pc-textarea" name="text" aria-label={tr('Текст', 'Text')} defaultValue={block.text} maxLength={1200} />
          <button type="submit" className="btn btn-secondary btn-sm">{tr('Сохранить текст', 'Save text')}</button>
        </form>
      </details>}
      {status && <span className="caption" role="status">{status}</span>}
    </div>
  </>, document.body);
}
