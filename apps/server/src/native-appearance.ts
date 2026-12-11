const HOME_BLOCKS = ['greeting', 'wave', 'yearReview', 'stations', 'quickLinks', 'history', 'importHint', 'recent', 'artists', 'liked', 'playlists'] as const;
const PLAYER_BLOCKS = ['artwork', 'track', 'seek', 'transport', 'volume'] as const;
const ACCENTS = ['theme', 'mint', 'rose', 'amber', 'blue', 'violet'] as const;
const FONTS = ['system', 'rounded', 'serif', 'monospaced'] as const;

interface ScreenAppearance<Block extends string> {
  order: Block[];
  hidden: Block[];
  accent: typeof ACCENTS[number];
  font: typeof FONTS[number];
}

export interface NativeAppearance {
  home: ScreenAppearance<typeof HOME_BLOCKS[number]>;
  player: ScreenAppearance<typeof PLAYER_BLOCKS[number]>;
}

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

function choice<T extends string>(input: unknown, values: readonly T[], fallback: T): T {
  return values.find(value => value === input) ?? fallback;
}

function list<T extends string>(input: unknown, values: readonly T[], fallback: readonly T[]): T[] {
  if (!Array.isArray(input)) return [...fallback];
  return [...new Set(input.filter((id): id is T => values.some(value => value === id)))];
}

function screen<T extends string>(
  input: unknown,
  order: readonly T[],
  hideable: readonly T[],
  fallback?: ScreenAppearance<T>,
): ScreenAppearance<T> {
  const raw = record(input);
  return {
    order: [...new Set([...list(raw.order, order, fallback?.order ?? order), ...order])],
    hidden: list(raw.hidden, hideable, fallback?.hidden ?? []),
    accent: choice(raw.accent, ACCENTS, fallback?.accent ?? 'theme'),
    font: choice(raw.font, FONTS, fallback?.font ?? 'system'),
  };
}

export function sanitizeNativeAppearance(input: unknown, fallback?: NativeAppearance): NativeAppearance {
  const raw = record(input);
  return {
    home: screen(raw.home, HOME_BLOCKS, HOME_BLOCKS, fallback?.home),
    player: screen(raw.player, PLAYER_BLOCKS, ['artwork', 'volume'], fallback?.player),
  };
}
