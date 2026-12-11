import { api, type AppSettings, type ExternalTrack, type PublicTrack, type Track } from './api.ts';
import { artistsOf, radioIdentity, rankRadio, tasteSeeds } from './radio-taste.ts';
import type { MoraWaveSource } from './wave-source.ts';

const LIMIT = 5;

export type HomeRecommendations =
  | { kind: 'own'; tracks: Track[] }
  | { kind: 'yandex'; tracks: ExternalTrack[] }
  | { kind: 'online'; tracks: PublicTrack[] };

async function youtubeRecommendations(seeds: Track[], signal: AbortSignal): Promise<PublicTrack[]> {
  const found = await Promise.allSettled(seeds.map(async (seed) => {
    const query = `${seed.artist} ${seed.title}`.trim().slice(0, 200);
    const { items } = await api.publicSearch('ytmusic', query, signal);
    return items.find((track) => track.playable && radioIdentity(track) === radioIdentity(seed))
      ?? items.find((track) => track.playable);
  }));
  const resolved = found.flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : []);
  if (!resolved.length && found.every((result) => result.status === 'rejected')) throw new Error('YouTube Music unavailable');
  const related = await Promise.allSettled([...new Set(resolved.map((track) => track.externalId))].map((id) => api.publicRadio(id, signal)));
  if (related.length && related.every((result) => result.status === 'rejected')) throw new Error('YouTube Music radio unavailable');
  return related.flatMap((result) => result.status === 'fulfilled' ? result.value.items : []);
}

async function soundCloudRecommendations(seeds: Track[], signal: AbortSignal): Promise<PublicTrack[]> {
  const found = await Promise.allSettled(seeds.map(async (seed) => {
    const artists = artistsOf(seed.artist);
    const { items } = await api.publicSearch('soundcloud', seed.artist.trim().slice(0, 200), signal);
    return items.filter((track) => artistsOf(track.artist || track.uploader).some((artist) => artists.includes(artist)));
  }));
  if (found.every((result) => result.status === 'rejected')) throw new Error('SoundCloud unavailable');
  return found.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
}

export async function fetchHomeRecommendations(source: MoraWaveSource, tracks: Map<string, Track>, tuning: AppSettings['wave'] | undefined, signal: AbortSignal): Promise<HomeRecommendations> {
  if (source === 'own') {
    if (![...tracks.values()].some((track) => track.saved !== false && track.status === 'ok' && track.reaction >= 0)) return { kind: source, tracks: [] };
    const { picks } = await api.waveNext({ currentId: null, session: [], count: LIMIT, preview: true }, signal);
    return { kind: source, tracks: [...new Set(picks.map(({ id }) => id))].flatMap(id => {
      const track = tracks.get(id);
      return track && track.saved !== false && track.status === 'ok' && track.reaction >= 0 ? [track] : [];
    }) };
  }

  if (source === 'yandex') {
    const { items } = await api.yandexWavePreview(AbortSignal.any([signal, AbortSignal.timeout(15000)]));
    return { kind: source, tracks: items };
  }

  const library = [...tracks.values()];
  const seeds = tasteSeeds(library).filter((track) => track.artist.trim()).slice(0, 3);
  if (!seeds.length) return { kind: source, tracks: [] };
  const responses = await Promise.allSettled([
    youtubeRecommendations(seeds.slice(0, 2), AbortSignal.any([signal, AbortSignal.timeout(14000)])),
    soundCloudRecommendations(seeds, AbortSignal.any([signal, AbortSignal.timeout(7000)])),
  ]);
  signal.throwIfAborted();
  const candidates = responses.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
  if (!candidates.length && responses.every((result) => result.status === 'rejected')) throw new Error('Online sources unavailable');
  const seen = new Set(seeds.map(radioIdentity));
  const settings = tuning ?? { mood: 'normal', diversity: 'balanced' };
  const picks = rankRadio(candidates, library, seen, [], settings, seeds[0]).slice(0, LIMIT);
  const first = picks[0];
  if (first && picks.every((track) => track.audioProvider === first.audioProvider)) {
    // Rank the other catalog on its own so artist spacing and cross-catalog duplicates don't hide it.
    const other = rankRadio(candidates.filter((track) => track.audioProvider !== first.audioProvider), library, seen, [], settings, seeds[0])[0];
    if (other) {
      const duplicate = picks.findIndex((track) => radioIdentity(track) === radioIdentity(other));
      if (duplicate >= 0 && picks.length > 1) picks[duplicate] = other;
      else if (duplicate < 0) picks[Math.min(picks.length, LIMIT - 1)] = other;
    }
  }
  return { kind: source, tracks: picks };
}
