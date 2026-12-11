import { api, type Track } from '../../lib/api.ts';
import { normalizeMusic } from '../../lib/radio-taste.ts';

export interface RecordPick { id: string; artist: string; aliases?: string[]; title: string; cover: string | null; trackId?: string }
const art = (path: string) => `https://is1-ssl.mzstatic.com/image/thumb/Music${path}/400x400bb.jpg`;
// Verified iTunes artwork for the named releases. Audio is always resolved in MORA, never via iTunes.
export const crate: RecordPick[] = [
  { id: 'lucky', artist: 'Daft Punk', title: 'Get Lucky', cover: art('115/v4/e8/43/5f/e8435ffa-b6b9-b171-40ab-4ff3959ab661/886443919266.jpg') },
  { id: 'love', artist: 'Miyagi & Эндшпиль', aliases: ['Miyagi', 'Miyagi & Endspiel'], title: 'I Got Love', cover: art('126/v4/98/f3/dd/98f3dd8f-b5b4-d6a1-849c-795130748b81/cover.jpg') },
  { id: 'blinding', artist: 'The Weeknd', title: 'Blinding Lights', cover: art('125/v4/6f/bc/e6/6fbce6c4-c38c-72d8-4fd0-66cfff32f679/20UMGIM12176.rgb.jpg') },
  { id: 'sansara', artist: 'Баста', aliases: ['Basta'], title: 'Сансара', cover: art('211/v4/22/c2/4c/22c24c22-5e2f-cbe6-8d6a-bc17941f5db1/cover.jpg') },
  { id: 'flashing', artist: 'Kanye West', title: 'Flashing Lights', cover: art('128/v4/39/25/2d/39252d65-2d50-b991-0962-f7a98a761271/00602517483507.rgb.jpg') },
  { id: 'petersburg', artist: 'M’Dee & Скриптонит', aliases: ['Skryptonite', 'Скриптонит'], title: 'Петербург', cover: art('126/v4/47/14/05/471405de-eaac-2aec-7572-bd2dc493ad69/cover.jpg') },
  { id: 'currents', artist: 'Tame Impala', title: 'New Person, Same Old Mistakes', cover: art('115/v4/a8/2e/b4/a82eb490-f30a-a321-461a-0383c88fec95/15UMGIM23316.rgb.jpg') },
  { id: 'chains', artist: 'Скриптонит & Ёлка', aliases: ['Skryptonite', 'Скриптонит'], title: 'Цепи - ленты', cover: art('211/v4/9c/db/3e/9cdb3e26-0251-7fd0-87d5-59036d8bc8b8/3617382019741.png') },
];

export function matchesPick(pick: RecordPick, item: { title: string; artist: string }) {
  const title = normalizeMusic(item.title.replace(/\s*[([]\s*(?:feat\.?|ft\.?)\s+.*$/i, ''));
  const artist = ` ${normalizeMusic(item.artist)} `;
  return title === normalizeMusic(pick.title) && [pick.artist, ...(pick.aliases ?? [])]
    .some(name => artist.includes(` ${normalizeMusic(name)} `));
}

export async function saveRecord(pick: RecordPick, library: Track[], yandex: boolean) {
  const query = `${pick.artist} ${pick.title}`;
  let trackId = pick.trackId ?? library.find(t => t.status === 'ok' && matchesPick(pick, t))?.id;
  if (!trackId && yandex) {
    try {
      const { items } = await api.providerSearch('yandex', query, AbortSignal.timeout(6000));
      const item = items.find(t => t.playable && matchesPick(pick, t));
      if (item) trackId = item.libraryTrackId ?? (await api.providerImport('yandex', item, true)).trackId;
    } catch { /* fall back to another source */ }
  }
  if (!trackId) {
    for (const source of ['ytmusic', 'soundcloud'] as const) {
      try {
        const { items } = await api.publicSearch(source, query, AbortSignal.timeout(6500));
        const item = items.find(t => t.playable && matchesPick(pick, t));
        if (item) {
          trackId = item.libraryTrackId ?? (await api.publicPrepare(item.audioProvider, item.externalId)).trackId;
          break;
        }
      } catch { /* try the next source */ }
    }
  }
  if (!trackId) throw new Error('No matching playable track');
  await api.react(trackId, 1, true);
}
