import type { Track } from './api.ts';

type Metadata = Pick<Track, 'title' | 'artist' | 'duration'>;

// Visible rows may omit entries whose track metadata has not arrived yet.
export function movePlaylistEntry<T>(entries: T[], from: T, to: T): T[] {
  const i = entries.indexOf(from), j = entries.indexOf(to);
  if (i < 0 || j < 0 || i === j) return entries;
  const result = entries.slice();
  result.splice(i, 1);
  result.splice(j, 0, from);
  return result;
}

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
