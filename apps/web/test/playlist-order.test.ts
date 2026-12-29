import { expect, it } from 'vitest';
import { movePlaylistEntry, orderPlaylist } from '../src/lib/playlist-order.ts';

it('moves occurrences without dropping rows that have no track metadata yet', () => {
  const entries = [1, 2, 1, 3].map((trackId, i) => ({ entryId: i + 1, trackId }));
  const [first, missing, repeat, last] = entries;
  expect(movePlaylistEntry(entries, last, first)).toEqual([last, first, missing, repeat]);
  expect(movePlaylistEntry(entries, first, last)).toEqual([missing, repeat, last, first]);
  expect(movePlaylistEntry(entries, repeat, first)).toEqual([repeat, first, missing, last]);
  expect(movePlaylistEntry(entries, first, first)).toBe(entries);
  expect(entries).toEqual([first, missing, repeat, last]);
});

it('orders occurrences by playlist date and keeps ties stable without editing the saved sequence', () => {
  const song = { title: 'Track 2', artist: 'B', duration: 12 };
  const rows = [
    { e: { addedAt: 20, id: 1 }, t: song },
    { e: { addedAt: 10, id: 2 }, t: { title: 'Track 10', artist: 'A', duration: 5 } },
    { e: { addedAt: 30, id: 3 }, t: song },
  ];
  const ids = (sort?: string) => orderPlaylist(rows, sort).map(row => row.e.id);
  expect(ids('newest')).toEqual([3, 1, 2]);
  expect(ids('oldest')).toEqual([2, 1, 3]);
  expect(ids('artist')).toEqual([2, 1, 3]);
  expect(ids('title')).toEqual([1, 3, 2]);
  expect(ids('duration')).toEqual([2, 1, 3]);
  expect(ids()).toEqual([1, 2, 3]);
});
