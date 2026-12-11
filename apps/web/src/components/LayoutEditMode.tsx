import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowClockwise, ArrowCounterClockwise, ArrowDown, ArrowUp, ArrowsOutSimple, Crosshair, DotsSixVertical, EyeSlash, Sliders, Trash } from '@phosphor-icons/react';
import { AREA_BLOCKS, getBlockPlacement, getPlayerCustom, openAppearanceEditor, savePlayerCustom, setBlockPlacement, usePlayerCustom, type BlockId, type LayoutArea, type PlayerCustomConfig } from '../lib/player-custom.ts';
import { useT } from '../i18n/index.ts';
import { useRoute } from '../lib/router.ts';

import { defaultBlockSpan, GRID_COLUMNS, MAX_BLOCK_HEIGHT, MAX_BLOCK_ROW, MIN_BLOCK_SPAN, normaliseBlockFrame, setBlockFrame, usesBlockGrid, type BlockFrame } from '../lib/responsive-layout.ts';

const selector = '[data-player-block], [data-home-block], [data-wave-block], [data-sidebar-block], [data-dock-block], [data-custom-block]';
const identify = (el: HTMLElement, cfg: PlayerCustomConfig): { area: LayoutArea; id: BlockId } | undefined => {
  const { playerBlock, homeBlock, waveBlock, sidebarBlock, dockBlock, customBlock } = el.dataset;
  const block = cfg.blocks.find(entry => entry.id === (customBlock ?? homeBlock ?? waveBlock));
  if (block) return { area: block.area, id: block.id };
  const pair = playerBlock ? ['player', playerBlock] : homeBlock ? ['home', homeBlock] : waveBlock ? ['wave', waveBlock] : sidebarBlock ? ['sidebar', sidebarBlock] : ['dock', dockBlock];
  const [area, id] = pair as [LayoutArea, BlockId | undefined];
  if (id && Object.hasOwn(AREA_BLOCKS[area], id)) return { area, id };
};

type Grip = 'move' | 'resize' | 'resize-left';

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
function columnMetrics(area: HTMLElement) {
  const gap = Number.parseFloat(getComputedStyle(area).columnGap) || 0;
  return { gap, step: (area.clientWidth + gap) / GRID_COLUMNS };
}
function blockElements(area: HTMLElement) {
  return Array.from(area.querySelectorAll<HTMLElement>(selector)).filter(el => !el.parentElement?.closest(selector) && el.getClientRects().length);
}
function rowAt(area: HTMLElement, y: number) {
  const rows = new Map<number, { top: number; bottom: number }>();
  const items = blockElements(area).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  for (const element of items) {
    const rect = element.getBoundingClientRect();
    const row = Number(element.dataset.layoutRow) || ([...rows].find(([, range]) => Math.abs(range.top - rect.top) < 10)?.[0] ?? rows.size + 1);
    const range = rows.get(row);
    rows.set(row, { top: Math.min(rect.top, range?.top ?? rect.top), bottom: Math.max(rect.bottom, range?.bottom ?? rect.bottom) });
  }
  const byPosition = [...rows].sort((a, b) => a[1].top - b[1].top);
  const match = byPosition.find(([, range]) => y <= range.bottom);
  return clamp(match?.[0] ?? ((byPosition.at(-1)?.[0] ?? 0) + 1), 1, MAX_BLOCK_ROW);
}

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
  const gesture = useRef<{ id: number; kind: Grip; x: number; y: number; rect: DOMRect; area: HTMLElement; resized?: BlockFrame; moved: boolean } | null>(null);
  const [armed, setArmed] = useState(false);
  const [selection, setSelection] = useState<{ area: LayoutArea; id: BlockId }>();
  const [selected, setSelectedElement] = useState<HTMLElement>();
  const setSelected = (element?: HTMLElement) => {
    setSelectedElement(element);
    setSelection(element ? identify(element, getPlayerCustom()) : undefined);
  };
  const [undo, setUndo] = useState<PlayerCustomConfig[]>([]);
  const [redo, setRedo] = useState<PlayerCustomConfig[]>([]);
  const [status, setStatus] = useState('');
  const [catalog, setCatalog] = useState<HTMLElement[]>([]);
  const place = selection && getBlockPlacement(cfg, selection.area);
  const index = selection && place ? place.order.indexOf(selection.id) : -1;
  const block = cfg.blocks.find(entry => entry.id === selection?.id);
  const activeAreas: LayoutArea[] = document.querySelector('.full-player:not([inert])') ? ['player']
    : [...(path === '/' ? ['home' as const] : path === '/wave' ? ['wave' as const] : []), 'sidebar', 'dock'];
  const hiddenBlocks = activeAreas.flatMap(area => getBlockPlacement(cfg, area).hidden.map(id => ({ area, id })));
  const blockLabel = (item: { area: LayoutArea; id: BlockId }) => {
    const custom = cfg.blocks.find(entry => entry.id === item.id);
    const names: Partial<Record<BlockId, string>> = AREA_BLOCKS[item.area];
    return custom?.title || (language === 'en' ? item.id : names[item.id]) || item.id;
  };
  const label = (el: HTMLElement) => {
    const item = identify(el, cfg);
    return item ? blockLabel(item) : '';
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
  const visibleSpan = selection ? Number(selected?.dataset.layoutSpan) || blockFrame?.span || defaultBlockSpan(selection.area, selection.id) : GRID_COLUMNS;
  const visibleColumn = Number(selected?.dataset.layoutColumn) || blockFrame?.column || 1;
  const visibleRow = Number(selected?.dataset.layoutRow) || blockFrame?.row || 1;
  const changeFrame = (next?: BlockFrame) => {
    if (!selection || JSON.stringify(blockFrame) === JSON.stringify(normaliseBlockFrame(selection.area, next))) return;
    update(setBlockFrame(cfg, selection.area, selection.id, next), tr('Размер или положение обновлены', 'Size or position updated'));
  };

  function startGesture(event: ReactPointerEvent<HTMLButtonElement>, kind: Grip) {
    if (event.button !== 0 || !selected || !selection) return;
    const area = selected.closest<HTMLElement>('[data-layout-area]');
    if (!area) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    if (kind === 'move') toolbar.current?.setAttribute('data-dragging', '');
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
    if (active.kind !== 'move') {
      const grid = usesBlockGrid(selection.area);
      const { gap, step: cell } = columnMetrics(area);
      const proposed = { ...blockFrame };
      const growLeft = active.kind === 'resize-left';
      const deltaWidth = growLeft ? -dx : dx;
      if (grid && area.clientWidth > 540 && Math.abs(dx) >= 4) {
        const start = clamp(Math.round((rect.left - area.getBoundingClientRect().left) / cell) + 1, 1, GRID_COLUMNS - visibleSpan + 1);
        const edge = start + visibleSpan;
        const maxSpan = growLeft ? edge - 1 : GRID_COLUMNS - start + 1;
        proposed.span = clamp(Math.round((rect.width + deltaWidth + gap) / cell), MIN_BLOCK_SPAN, maxSpan);
        proposed.column = growLeft ? edge - proposed.span : start;
        x = area.getBoundingClientRect().left + (proposed.column - 1) * cell;
        width = proposed.span * cell - gap;
      } else if (selection.area === 'dock' && Math.abs(dx) >= 4) {
        const defaultSpan = selection.id === 'playback' ? 14 : 12;
        const oldSpan = blockFrame?.span ?? defaultSpan;
        const target = Math.max(6, Math.min(18, Math.round(oldSpan * Math.max(1, rect.width + deltaWidth) / rect.width)));
        proposed.span = target;
        width = Math.min(area.clientWidth, rect.width * target / oldSpan);
        if (growLeft) x += rect.width - width;
      }
      if (selection.area !== 'dock' && Math.abs(dy) >= 4) {
        proposed.height = Math.min(MAX_BLOCK_HEIGHT, Math.max(32, Math.round((rect.height + dy) / 8) * 8));
        proposed.fixedHeight = true;
        height = proposed.height;
      }
      active.resized = proposed;
    } else {
      x += dx;
      y += dy;
    }
    ghost.current.hidden = false;
    Object.assign(ghost.current.style, { transform: `translate(${x}px, ${y}px)`, width: `${width}px`, height: `${height}px` });
    ghost.current.textContent = active.kind !== 'move' ? `${Math.round(width)} × ${Math.round(height)}` : label(selected!);
  }

  function endGesture(event: ReactPointerEvent<HTMLButtonElement>, commit: boolean) {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    gesture.current = null;
    toolbar.current?.removeAttribute('data-dragging');
    if (ghost.current) ghost.current.hidden = true;
    if (!commit || !active.moved || !selection || !place) return;
    if (active.kind !== 'move') { if (active.resized) changeFrame(active.resized); return; }
    const hit = document.elementsFromPoint(event.clientX, event.clientY).find(element => element.closest('[data-layout-area]'));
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
      const after = dest === 'dock' ? event.clientX > rect.left + rect.width / 2 : !usesBlockGrid(dest) || destArea.clientWidth <= 540 ? event.clientY > rect.top + rect.height / 2 : false;
      order.splice(targetIndex + Number(after), 0, selection.id);
    } else if (item?.id === selection.id) order.splice(index, 0, selection.id);
    else order.push(selection.id);
    let frame = blockFrame;
    if (usesBlockGrid(dest) && destArea.clientWidth > 540) {
      const bounds = destArea.getBoundingClientRect();
      const { step } = columnMetrics(destArea);
      const span = dest === selection.area ? visibleSpan : frame?.span ?? defaultBlockSpan(dest, selection.id);
      const x = active.rect.x + event.clientX - active.x;
      frame = { ...frame, span, column: clamp(Math.round((x - bounds.left) / step) + 1, 1, GRID_COLUMNS - span + 1), row: rowAt(destArea, event.clientY) };
    }
    let next = cfg;
    if (dest !== selection.area) {
      next = setBlockFrame(cfg, selection.area, selection.id);
      next = { ...next, blocks: next.blocks.map(entry => entry.id === selection.id ? { ...entry, area: dest as Exclude<LayoutArea, 'dock'> } : entry) };
    }
    update(setBlockPlacement(setBlockFrame(next, dest, selection.id, frame), dest, { ...destPlacement, order }), tr('Блок перемещён', 'Block moved'));
    if (dest !== selection.area) setSelected(undefined);
  }

  useEffect(() => {
    toolbar.current?.querySelector('button')?.focus();
    document.documentElement.dataset.layoutEditing = '';
    return () => { delete document.documentElement.dataset.layoutEditing; };
  }, []);
  useEffect(() => { setSelected(undefined); setCatalog([]); }, [path]);
  useEffect(() => {
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(selector))
      .filter(el => !el.parentElement?.closest(selector) && !el.closest('[inert]') && el.getClientRects().length);
    setCatalog(candidates);
    if (selection && !selected?.isConnected) {
      setSelectedElement(candidates.find(el => {
        const match = identify(el, cfg);
        return match?.area === selection.area && match.id === selection.id;
      }));
    }
  }, [cfg, path, selected, selection]);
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
        if (gesture.current) {
          gesture.current = null;
          toolbar.current?.removeAttribute('data-dragging');
          if (ghost.current) ghost.current.hidden = true;
        }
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
      {(['move', 'resize-left', 'resize'] as const).map(kind => <button key={kind} type="button" className={`layout-grip layout-grip-${kind}`}
        hidden={kind === 'resize-left' && (!selection || selection.area === 'sidebar')} tabIndex={-1} aria-label={kind === 'move' ? tr('Переместить блок', 'Drag block') : kind === 'resize-left' ? tr('Изменить размер с левого края', 'Resize from the left edge') : tr('Изменить размер с правого края', 'Resize from the right edge')}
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
        <select className="select" aria-label={tr('Видимые блоки', 'Visible blocks')} value={catalog.indexOf(selected!)} onChange={e => setSelected(catalog[Number(e.target.value)])}>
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
            <select className="select" aria-label={tr('Ширина блока', 'Block width')} value={visibleSpan} onChange={event => changeFrame({ ...blockFrame, span: Number(event.target.value) })}>
              {Array.from({ length: GRID_COLUMNS - MIN_BLOCK_SPAN + 1 }, (_, index) => MIN_BLOCK_SPAN + index).map(span => <option key={span} value={span}>{span}/12</option>)}
            </select>
          </label>
          <label>{tr('Колонка', 'Column')}
            <input className="input" type="number" aria-label={tr('Колонка блока', 'Block column')} min={1} max={GRID_COLUMNS - visibleSpan + 1} value={visibleColumn}
              onChange={event => changeFrame({ ...blockFrame, span: visibleSpan, column: Number(event.target.value) })} />
          </label>
          <label>{tr('Ряд', 'Row')}
            <input className="input" type="number" aria-label={tr('Ряд блока', 'Block row')} min={1} max={MAX_BLOCK_ROW} value={visibleRow}
              onChange={event => changeFrame({ ...blockFrame, span: visibleSpan, column: visibleColumn, row: Number(event.target.value) })} />
          </label>
        </>}
        {selection.area === 'dock' ? <label>{tr('Вес', 'Width weight')}
          <input className="input" type="number" aria-label={tr('Ширина блока', 'Block width')} min={6} max={18} value={blockFrame?.span ?? (selection.id === 'playback' ? 14 : 12)}
            onChange={event => changeFrame({ span: Number(event.target.value) })} />
        </label> : <label>{tr('Высота', 'Height')}
          <input className="input" type="number" aria-label={tr('Высота блока в пикселях, 0 — авто', 'Block height in pixels, 0 for automatic')} min={0} max={MAX_BLOCK_HEIGHT} step={8} value={blockFrame?.height ?? 0}
            onChange={event => changeFrame({ ...blockFrame, height: Number(event.target.value), fixedHeight: true })} />
        </label>}
        <button type="button" className="btn btn-ghost btn-sm" disabled={!blockFrame} onClick={() => changeFrame()}>{tr('Сбросить размер и позицию', 'Reset size and position')}</button>
      </div>}
      {hiddenBlocks.length > 0 && <div className="layout-edit-actions">
        <select className="select" aria-label={tr('Показать скрытый блок', 'Show a hidden block')} value="" onChange={event => {
          const item = hiddenBlocks[Number(event.target.value)];
          if (!item) return;
          const placement = getBlockPlacement(cfg, item.area);
          update(setBlockPlacement(cfg, item.area, { ...placement, hidden: placement.hidden.filter(id => id !== item.id) }), tr('Блок показан', 'Block shown'));
        }}>
          <option value="" disabled>{tr('Показать скрытый блок', 'Show a hidden block')}</option>
          {hiddenBlocks.map((item, index) => <option key={`${item.area}:${item.id}`} value={index}>{blockLabel(item)}</option>)}
        </select>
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
