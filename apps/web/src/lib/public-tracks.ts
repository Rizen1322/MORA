import type { CatalogTrack } from '@automix/core';
import { api, type PublicSource, type PublicTrack, type Track } from './api.ts';
import { useApp } from '../store/app.ts';
import { publicPlayer } from '../store/catalog.ts';

export const SOURCE_LABEL: Record<PublicSource, string> = { ytmusic: 'YouTube Music', youtube: 'YouTube', soundcloud: 'SoundCloud' };

/** CatalogPlayer works on the Yandex catalog shape; public results map onto it one-to-one. */
export const asCatalog = (t: PublicTrack): CatalogTrack & { audioProvider: PublicTrack['audioProvider'] } => ({
  externalId: t.externalId, title: t.title, artist: t.artist, album: t.album, duration: t.duration, coverUrl: t.coverUrl, pageUrl: t.pageUrl,
  license: null, playable: t.playable, libraryTrackId: t.libraryTrackId, artists: [], albumId: t.albumId, explicit: t.explicit, audioProvider: t.audioProvider,
});

/** Prepares a public result and returns the library row (a technical one until saved). */
export async function ensurePublic(t: PublicTrack): Promise<Track> {
  const id = await publicPlayer.ensure(asCatalog(t));
  return useApp.getState().tracks.get(id) ?? (await api.track(id));
}
