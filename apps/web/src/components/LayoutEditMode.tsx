import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowCounterClockwise, ArrowDown, ArrowUp, Crosshair, DotsSixVertical, EyeSlash, Sliders, Trash } from '@phosphor-icons/react';
import { AREA_BLOCKS, getBlockPlacement, getPlayerCustom, openAppearanceEditor, savePlayerCustom, setBlockPlacement, usePlayerCustom, type BlockId, type LayoutArea, type PlayerCustomConfig } from '../lib/player-custom.ts';
import { useT } from '../i18n/index.ts';
import { useRoute } from '../lib/router.ts';

const blockDrag = 'application/x-mora-layout-block';
const selector = '[data-player-block], [data-home-block], [data-sidebar-block], [data-dock-block], [data-custom-block]';
const identify = (el: HTMLElement, cfg: PlayerCustomConfig): { area: LayoutArea; id: BlockId } | undefined => {
  const { playerBlock, homeBlock, sidebarBlock, dockBlock, customBlock } = el.dataset;
  const block = cfg.blocks.find(entry => entry.id === customBlock);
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
  const [dragging, setDragging] = useState(false);
  const [armed, setArmed] = useState(false);
  const [selected, setSelected] = useState<HTMLElement>();
  const [undo, setUndo] = useState<PlayerCustomConfig[]>([]);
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
    setStatus(message);
  }
  function move(delta: number) {
    if (!selection || !place || index < 0 || !place.order[index + delta]) return;
    const order = [...place.order];
    [order[index], order[index + delta]] = [order[index + delta], order[index]];
    update(setBlockPlacement(cfg, selection.area, { ...place, order }), tr('Блок перемещён', 'Block moved'));
  }

  const drop = (target: HTMLElement) => {
    if (!selection || !place) return;
    const item = identify(target, cfg);
    if (item?.area !== selection.area) return;
    const targetIndex = place.order.indexOf(item.id);
    if (targetIndex < 0 || targetIndex === index) return;
    const order = [...place.order];
    order.splice(targetIndex, 0, ...order.splice(index, 1));
    update(setBlockPlacement(cfg, selection.area, { ...place, order }), tr('Блок перемещён', 'Block moved'));
  };
  const dropRef = useRef(drop);
  dropRef.current = drop;

  useEffect(() => { toolbar.current?.querySelector('button')?.focus(); }, []);
  useEffect(() => { setSelected(undefined); setCatalog([]); }, [path]);
  useEffect(() => {
    const art = overlay.current, box = frame.current, size = dimensions.current;
    if (!art || !box || !size) return;
    let last: { x: number; y: number } | undefined;
    let raf = 0;
    const find = (el: Element | null) => el?.closest<HTMLElement>(selector);
    const measure = () => {
      raf = 0;
      const target = last && document.elementFromPoint(last.x, last.y);
      const hovering = target && find(target);
      const modal = document.querySelector('dialog[open], .modal-back');
      const rect = !modal && (hovering || selected)?.getBoundingClientRect();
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
        if (armed) setArmed(false); else onClose();
      }
    };
    const acceptsDrop = (e: DragEvent) => {
      if (!dragging || !e.dataTransfer?.types.includes(blockDrag)) return;
      last = { x: e.clientX, y: e.clientY };
      wake();
      const target = choose(e.target);
      if (!target || identify(target, cfg)?.area !== (selected && identify(selected, cfg)?.area)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      return target;
    };
    const onDrop = (e: DragEvent) => {
      const target = acceptsDrop(e);
      if (target) { e.stopPropagation(); dropRef.current(target); }
      setDragging(false);
    };
    window.addEventListener('dragover', acceptsDrop);
    window.addEventListener('drop', onDrop, true);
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
      window.removeEventListener('dragover', acceptsDrop);
      window.removeEventListener('drop', onDrop, true);
      window.removeEventListener('pointermove', point);
      window.removeEventListener('pointerout', leave);
      window.removeEventListener('scroll', wake, true);
      window.removeEventListener('resize', wake);
      window.removeEventListener('click', select, true);
      window.removeEventListener('keydown', keys, true);
    };
  }, [armed, cfg, dragging, onClose, selected]);

  return createPortal(<>
    <div className="layout-crosshair" aria-hidden="true" ref={overlay}><i /><i /><div className="layout-crosshair-box" ref={frame} hidden><span ref={dimensions} /></div></div>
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
        <button type="button" className="icon-btn" disabled={!undo.length} aria-label={tr('Отменить правку', 'Undo edit')} onClick={() => {
          const previous = undo.at(-1);
          if (previous) { savePlayerCustom(previous); setUndo(undo.slice(0, -1)); setStatus(tr('Правка отменена', 'Edit undone')); }
        }}><ArrowCounterClockwise size={18} /></button>
        <button type="button" className="icon-btn" aria-label={tr('Настройки оформления', 'Appearance settings')} onClick={openAppearanceEditor}><Sliders size={18} /></button>
        <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>{tr('Готово', 'Done')}</button>
      </div>
      {selection && place && selected && <div className="layout-edit-actions layout-edit-selection">
        <span draggable className="layout-drag" aria-hidden="true" title={tr('Перетащите на соседний блок этой зоны', 'Drag onto a block in the same area')}
          onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData(blockDrag, selection.id); setDragging(true); }} onDragEnd={() => setDragging(false)}><DotsSixVertical size={18} /></span>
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
