import { describe, expect, it } from 'vitest';
import { buildBookletPages, catalogBookletKey, localBookletKey, type BookletTrack } from '../src/lib/album-booklet.ts';

function track(index: number, disc?: number): BookletTrack {
  return { id: String(index), title: `Track ${index}`, artist: 'Artist', duration: 120, disc, playable: true };
}

describe('album booklets', () => {
  it('creates a cover without inventing descriptions or empty pages', () => {
    expect(buildBookletPages([], '   ')).toEqual([{ kind: 'cover' }]);
  });

  it('paginates by disc and retains the original playback indices', () => {
    const tracks = [...Array.from({ length: 7 }, (_, index) => track(index, 1)), track(7, 2), track(8)];
    const pages = buildBookletPages(tracks).filter(page => page.kind === 'tracks');
    expect(pages.map(page => [page.disc, page.tracks.map(item => item.index)])).toEqual([
      [1, [0, 1, 2, 3, 4, 5]], [1, [6]], [2, [7]], [null, [8]],
    ]);
  });

  it('presents the source description before scans and preserves their saved order', () => {
    const image = new Blob(['scan'], { type: 'image/png' });
    const scans = [{ id: 'back', name: 'Back.png', image }, { id: 'front', name: 'Front.png', image }];
    expect(buildBookletPages([track(0)], '  From the label.  ', scans).slice(2)).toEqual([
      { kind: 'description', text: 'From the label.' },
      { kind: 'scan', scan: scans[0] },
      { kind: 'scan', scan: scans[1] },
    ]);
  });

  it('keeps scan keys scoped to the album route and isolated across sources', () => {
    expect(localBookletKey('a', 'b')).not.toBe(localBookletKey('b', 'a'));
    expect(localBookletKey('a', 'b')).not.toBe(localBookletKey('a', 'c'));
    expect(catalogBookletKey('yandex', 'a')).not.toBe(catalogBookletKey('ytmusic', 'a'));
    expect(catalogBookletKey('yandex', 'a')).not.toBe(localBookletKey('a', 'b'));
  });
});
