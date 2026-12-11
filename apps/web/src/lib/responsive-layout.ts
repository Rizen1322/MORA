import type { CSSProperties } from 'react';
import type { BlockId, LayoutArea, PlayerCustomConfig } from './player-custom.ts';

export const GRID_COLUMNS = 12;
export const MIN_BLOCK_SPAN = 2;
export const MAX_BLOCK_HEIGHT = 1200;
export const MAX_BLOCK_ROW = 48;
export type BlockFrame = { span?: number; column?: number; row?: number; height?: number; fixedHeight?: boolean };
export type BlockFrames = Partial<Record<LayoutArea, Partial<Record<BlockId, BlockFrame>>>>;
export const usesBlockGrid = (area: LayoutArea) => area === 'home' || area === 'wave' || area === 'player';

export function normaliseBlockFrame(area: LayoutArea, raw?: BlockFrame): BlockFrame | undefined {
  const number = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.round(value))) : undefined;
  const grid = usesBlockGrid(area);
  const span = grid ? number(raw?.span, MIN_BLOCK_SPAN, GRID_COLUMNS) : area === 'dock' ? number(raw?.span, 6, 18) : undefined;
  const column = grid ? number(raw?.column, 1, GRID_COLUMNS - (span ?? GRID_COLUMNS) + 1) : undefined;
  const row = grid ? number(raw?.row, 1, MAX_BLOCK_ROW) : undefined;
  const height = area === 'dock' ? undefined : number(raw?.height, 0, MAX_BLOCK_HEIGHT);
  const result = { ...(span && (!grid || span !== GRID_COLUMNS || area !== 'player') ? { span } : {}), ...(column ? { column } : {}), ...(row ? { row } : {}), ...(height ? { height, ...(raw?.fixedHeight === true ? { fixedHeight: true } : {}) } : {}) };
  return Object.keys(result).length ? result : undefined;
}

export function defaultBlockSpan(area: LayoutArea, id: BlockId): number {
  if (area === 'home' && id === 'featured') return 8;
  if (area === 'home' && id === 'waveShortcut') return 4;
  if (area === 'wave' && (id === 'source' || id === 'tuning')) return 5;
  if (area === 'wave' && (id === 'onAir' || id === 'upNext')) return 7;
  return GRID_COLUMNS;
}

export function resolveBlockGrid(area: LayoutArea, ids: BlockId[], frames?: BlockFrames[LayoutArea]): Partial<Record<BlockId, BlockFrame>> {
  const result: Partial<Record<BlockId, BlockFrame>> = {};
  const occupied = new Map<number, number>();
  const position = (id: BlockId, earliestRow: number) => {
    const frame = frames?.[id];
    const span = frame?.span ?? defaultBlockSpan(area, id);
    const lastColumn = GRID_COLUMNS - span + 1;
    const preferred = Math.min(lastColumn, frame?.column ?? 1);
    const columns = frame?.column ? [preferred] : Array.from({ length: lastColumn }, (_, index) => index + 1);
    const widthMask = (1 << span) - 1;
    for (let row = earliestRow; ; row++) {
      const taken = occupied.get(row) ?? 0;
      for (const column of columns) {
        const mask = widthMask << (column - 1);
        if (taken & mask) continue;
        occupied.set(row, taken | mask);
        result[id] = { ...frame, span, row, column };
        return row;
      }
    }
  };
  // Reserve explicit cells first. The most recently dragged block goes before
  // its destination in the order, so the displaced block takes the next row.
  for (const id of ids) {
    const row = frames?.[id]?.row;
    if (row) position(id, row);
  }
  let row = 1;
  for (const id of ids) {
    if (!result[id]) row = position(id, row);
  }
  return result;
}

export function blockFrameStyle(frame?: BlockFrame): CSSProperties | undefined {
  return frame && {
    ...(frame.span ? { '--layout-span': frame.span } : {}),
    ...(frame.column ? { '--layout-column': frame.column } : {}),
    ...(frame.row ? { '--layout-row': frame.row } : {}),
    ...(frame.height ? { [frame.fixedHeight ? '--layout-height' : '--layout-min-height']: `${frame.height}px` } : {}),
  } as CSSProperties | undefined;
}

export function setBlockFrame(cfg: PlayerCustomConfig, area: LayoutArea, id: BlockId, frame?: BlockFrame): PlayerCustomConfig {
  const entries = { ...cfg.frames?.[area] };
  const value = normaliseBlockFrame(area, frame);
  if (value) entries[id] = value;
  else delete entries[id];
  return { ...cfg, frames: { ...cfg.frames, [area]: entries } };
}
