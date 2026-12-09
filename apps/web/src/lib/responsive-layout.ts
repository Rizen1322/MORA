import type { CSSProperties } from 'react';
import type { BlockId, LayoutArea, PlayerCustomConfig } from './player-custom.ts';

export const GRID_COLUMNS = 12;
export const MIN_BLOCK_SPAN = 6;
export const MAX_BLOCK_HEIGHT = 480;
export type BlockFrame = { span?: number; column?: number; height?: number };
export type BlockFrames = Partial<Record<LayoutArea, Partial<Record<BlockId, BlockFrame>>>>;
export const usesBlockGrid = (area: LayoutArea) => area === 'home' || area === 'player';

export function normaliseBlockFrame(area: LayoutArea, raw?: BlockFrame): BlockFrame | undefined {
  const number = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.round(value))) : undefined;
  const grid = usesBlockGrid(area);
  const span = grid ? number(raw?.span, MIN_BLOCK_SPAN, GRID_COLUMNS) : area === 'dock' ? number(raw?.span, 6, 18) : undefined;
  const column = grid ? number(raw?.column, 1, GRID_COLUMNS - (span ?? GRID_COLUMNS) + 1) : undefined;
  const height = area === 'dock' ? undefined : number(raw?.height, 0, MAX_BLOCK_HEIGHT);
  const result = { ...(span && (!grid || span !== GRID_COLUMNS) ? { span } : {}), ...(column && column > 1 ? { column } : {}), ...(height ? { height } : {}) };
  return Object.keys(result).length ? result : undefined;
}

export function blockFrameStyle(frame?: BlockFrame): CSSProperties | undefined {
  return frame && {
    ...(frame.span ? { '--layout-span': frame.span } : {}),
    ...(frame.column ? { '--layout-column': frame.column } : {}),
    ...(frame.height ? { '--layout-height': `${frame.height}px` } : {}),
  } as CSSProperties | undefined;
}

export function setBlockFrame(cfg: PlayerCustomConfig, area: LayoutArea, id: BlockId, frame?: BlockFrame): PlayerCustomConfig {
  const entries = { ...cfg.frames?.[area] };
  const value = normaliseBlockFrame(area, frame);
  if (value) entries[id] = value;
  else delete entries[id];
  return { ...cfg, frames: { ...cfg.frames, [area]: entries } };
}
