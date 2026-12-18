import type { Track } from './api.ts';

type Metadata = Pick<Track, 'title' | 'artist' | 'duration'>;

export function compareTracks(sort: string, a: Metadata, b: Metadata) {
  if (sort === 'duration') return a.duration - b.duration;
  const field = sort === 'artist' ? 'artist' : 'title';
  return a[field].localeCompare(b[field], undefined, { numeric: true, sensitivity: 'base' });
}

// A repeated song can have different addition dates. Keep its entry and track together.
export function orderPlaylist<T extends { e: { addedAt: number }; t: Metadata }>(rows: T[], sort?: string): T[] {
  if (!sort) return rows;
  return [...rows].sort((a, b) => {
    if (sort === 'newest') return b.e.addedAt - a.e.addedAt;
    if (sort === 'oldest') return a.e.addedAt - b.e.addedAt;
    return compareTracks(sort, a.t, b.t);
  });
}
