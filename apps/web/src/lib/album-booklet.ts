export interface BookletTrack {
  id: string;
  title: string;
  artist: string;
  duration: number;
  disc?: number | null;
  number?: number | null;
  playable: boolean;
}

export interface BookletScan {
  id: string;
  name: string;
  image: Blob;
}

export type BookletPage =
  | { kind: 'cover' }
  | { kind: 'tracks'; disc: number | null; tracks: { index: number; track: BookletTrack }[] }
  | { kind: 'description'; text: string }
  | { kind: 'scan'; scan: BookletScan };

export function localBookletKey(artist: string, album: string) {
  // Match AlbumPage identity even as songs are imported or hidden.
  return JSON.stringify(['library', artist, album]);
}

export function catalogBookletKey(provider: string, releaseId: string) {
  return JSON.stringify(['catalog', provider, releaseId]);
}

export function buildBookletPages(tracks: BookletTrack[], description?: string | null, scans: BookletScan[] = []): BookletPage[] {
  const pages: BookletPage[] = [{ kind: 'cover' }];
  const showDiscs = new Set(tracks.map(track => track.disc).filter(disc => disc != null)).size > 1
    || tracks.some(track => (track.disc ?? 0) > 1);
  let page: Extract<BookletPage, { kind: 'tracks' }> | undefined;
  tracks.forEach((track, index) => {
    const disc = showDiscs ? track.disc ?? null : null;
    if (!page || page.disc !== disc || page.tracks.length === 6) {
      page = { kind: 'tracks', disc, tracks: [] };
      pages.push(page);
    }
    page.tracks.push({ index, track });
  });
  const text = description?.trim();
  if (text) pages.push({ kind: 'description', text });
  for (const scan of scans) pages.push({ kind: 'scan', scan });
  return pages;
}

export const bookletScanTypes = ['image/jpeg', 'image/png', 'image/webp'];
export const maxBookletScans = 32;
export const maxBookletScanBytes = 20 * 1024 * 1024;
const storeName = 'scans';

function openBookletDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('mora-album-booklets', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function albumBookletScans(key: string, update?: (scans: BookletScan[]) => BookletScan[]): Promise<BookletScan[]> {
  const db = await openBookletDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, update ? 'readwrite' : 'readonly');
      const store = transaction.objectStore(storeName);
      const request = store.get(key);
      let scans: BookletScan[] = [];
      let updateError: unknown;
      request.onsuccess = () => {
        scans = request.result ?? [];
        if (!update) return;
        try {
          scans = update(scans);
          if (scans.length > maxBookletScans) throw new RangeError();
          if (scans.length) store.put(scans, key);
          else store.delete(key);
        } catch (error) {
          updateError = error;
          transaction.abort();
        }
      };
      transaction.oncomplete = () => resolve(scans);
      transaction.onabort = () => reject(updateError ?? transaction.error);
    });
  } finally {
    db.close();
  }
}
