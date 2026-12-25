import type {
  CatalogAlbum, CatalogAlbumPage, CatalogArtist, CatalogArtistPage, CatalogArtistRef,
  CatalogPlaylist, CatalogPlaylistPage, CatalogSearchResult, CatalogSearchType, CatalogTrack,
  ReactionValue,
} from '@automix/core';
import type { Library } from '../library.ts';
import { SharedPreparation } from '../public/shared-preparation.ts';
import { isYandexTrackId, validateYandexMediaUrl } from './yandex-audio.ts';

type ObjectValue = Record<string, unknown>;
type CatalogApi = <T>(method: 'GET' | 'POST', path: string, body?: unknown, form?: boolean, signal?: AbortSignal) => Promise<T>;
const object = (value: unknown): ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const list = (value: unknown, limit = 50): unknown[] => Array.isArray(value) ? value.slice(0, limit) : [];
const text = (value: unknown, max = 300): string => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
const count = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const numericId = (value: unknown): string | null => (typeof value === 'string' || typeof value === 'number') && /^\d{1,24}$/.test(String(value)) ? String(value) : null;
const compact = <T>(items: (T | null)[]): T[] => items.filter((item): item is T => item !== null);
const unique = <T>(items: T[], key: (item: T) => string, max = 50): T[] => [...new Map(items.map((item) => [key(item), item])).values()].slice(0, max);

export class CatalogError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409 | 502, message: string) { super(message); }
}

/** Metadata endpoints documented by MarshalX/yandex-music-api's search/artists/albums mixins.
 * Cache entries contain only our DTOs, never OAuth credentials or signed audio URLs. */
export class YandexCatalog {
  private cache = new Map<string, { expires: number; value: unknown }>();
  private pending = new SharedPreparation<unknown>();
  private inFlight = 0;
  private connection = new AbortController();
  private generation = 0;
  private readonly cacheLimit = 40;
  private readonly ttl = 120000;
  reactionReader?: () => Promise<unknown>;
  cachedReactionFor?: (externalId: string) => ReactionValue | undefined;
  localReactionFor?: (externalId: string) => ReactionValue | undefined;
  private reactionReadFailedAt = 0;

  constructor(private api: CatalogApi, private connected: () => boolean, private lib: Library, private apiBase: string) {}

  clear(): void {
    this.generation++;
    this.connection.abort();
    this.connection = new AbortController();
    this.invalidate();
  }
  invalidate(): void { this.cache.clear(); this.reactionReadFailedAt = 0; }

  private async cached<T>(key: string, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (!this.connected()) throw new CatalogError(409, 'Подключите аккаунт Яндекс Музыки');
    const hit = this.cache.get(key);
    if (hit && hit.expires > Date.now()) {
      this.cache.delete(key); this.cache.set(key, hit);
      return hit.value as T;
    }
    if (hit) this.cache.delete(key);
    const generation = this.generation;
    const connection = this.connection.signal;
    return this.pending.run(`${generation}:${key}`, { signal }, async (worker) => {
      if (this.inFlight >= 24) throw new CatalogError(502, 'Каталог занят. Повторите запрос немного позже');
      this.inFlight++;
      const upstream = AbortSignal.any([worker, connection]);
      try {
        const value = await work(upstream);
        if (generation !== this.generation || !this.connected()) throw new CatalogError(409, 'Подключение Яндекс Музыки изменилось. Повторите запрос');
        upstream.throwIfAborted();
        this.cache.set(key, { value, expires: Date.now() + this.ttl });
        while (this.cache.size > this.cacheLimit) this.cache.delete(this.cache.keys().next().value!);
        return value;
      } catch (error) {
        if (error instanceof CatalogError) throw error;
        if (connection.aborted) throw new CatalogError(409, 'Подключение Яндекс Музыки изменилось. Повторите запрос');
        worker.throwIfAborted();
        throw new CatalogError(502, 'Не удалось загрузить каталог Яндекс Музыки. Повторите запрос');
      } finally {
        this.inFlight--;
      }
    }) as Promise<T>;
  }

  private image(value: unknown): string | null {
    let raw = text(value, 2048).replaceAll('%%', '400x400');
    if (!raw) return null;
    if (raw.startsWith('//')) raw = `https:${raw}`;
    else if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    try {
      const url = validateYandexMediaUrl(raw, this.apiBase);
      // Catalog art is a public image, not an expiring audio/download transport.
      if (url.search || url.hash || /\/get-mp3\/|\.(mp3|flac|wav|m3u8|aac|ogg)(?:$|\/)/i.test(url.pathname)) return null;
      return url.href;
    } catch { return null; }
  }

  private description(value: unknown): string | null {
    const raw = typeof value === 'string' ? value : object(value).text;
    return text(raw, 8000).replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim().slice(0, 4000) || null;
  }

  private title(value: ObjectValue): string {
    const title = text(value.title), version = text(value.version, 160);
    return version ? `${title} (${version})` : title;
  }

  private bestArtistImage(raw: ObjectValue): string | null {
    const covers = list(raw.allCovers, 12).map(object);
    const customPhoto = covers.find((c) => c.type === 'from-artist-photos' && c.custom === true);
    if (customPhoto) {
      const img = this.image(customPhoto.uri);
      if (img) return img;
    }
    const customCover = covers.find((c) => c.custom === true);
    if (customCover) {
      const img = this.image(customCover.uri);
      if (img) return img;
    }
    const artistPhoto = covers.find((c) => c.type === 'from-artist-photos');
    if (artistPhoto) {
      const img = this.image(artistPhoto.uri);
      if (img) return img;
    }
    const mainCover = object(raw.cover);
    if (mainCover.type === 'from-artist-photos' || mainCover.custom === true) {
      const img = this.image(mainCover.uri);
      if (img) return img;
    }
    const og = this.image(raw.ogImage ?? raw.opImage);
    if (og) return og;
    const fallback = this.image(mainCover.uri);
    if (fallback) return fallback;
    for (const c of covers) {
      const img = this.image(c.uri);
      if (img) return img;
    }
    return null;
  }

  private artistRef(value: unknown): CatalogArtistRef | null {
    const raw = object(value), id = numericId(raw.id), name = text(raw.name, 200);
    if (!id || !name) return null;
    return { id, name, imageUrl: this.bestArtistImage(raw) };
  }

  private artist(value: unknown, stats?: unknown): CatalogArtist | null {
    const raw = object(value), ref = this.artistRef(raw);
    if (!ref) return null;
    const counts = object(raw.counts), statistics = object(stats ?? raw.stats);
    return {
      ...ref, genres: list(raw.genres, 12).map((genre) => text(genre, 60)).filter(Boolean),
      description: this.description(raw.description ?? raw.handMadeDescription),
      ...(Object.keys(counts).length ? { counts: { tracks: count(counts.tracks) ?? 0, albums: count(counts.directAlbums ?? counts.albums) ?? 0 } } : {}),
      listeners: count(statistics.lastMonthListeners ?? raw.listeners),
    };
  }

  private album(value: unknown): CatalogAlbum | null {
    const raw = object(value), id = numericId(raw.id), title = this.title(raw);
    if (!id || !title || raw.error) return null;
    return { id, title, imageUrl: this.image(raw.coverUri ?? raw.ogImage),
      artists: compact(list(raw.artists, 20).map((artist) => this.artistRef(artist))),
      year: count(raw.year ?? raw.originalReleaseYear), type: text(raw.type, 40) || 'album', trackCount: count(raw.trackCount),
      available: raw.available !== false || raw.availableForPremiumUsers === true };
  }

  private playlist(value: unknown): CatalogPlaylist | null {
    const raw = object(value), owner = object(raw.owner);
    const kind = numericId(raw.kind), uid = numericId(owner.uid ?? raw.uid);
    const title = text(raw.title);
    if (!kind || !uid || !title || raw.error) return null;
    const coverObj = object(raw.cover);
    const coverCandidate = coverObj.uri ?? list(coverObj.itemsUri, 1)[0] ?? raw.ogImage ?? raw.coverUri;
    const ownerName = text(owner.name || owner.login, 120) || null;
    return {
      id: `${uid}:${kind}`,
      uid,
      kind,
      title,
      ownerName,
      imageUrl: this.image(coverCandidate),
      trackCount: count(raw.trackCount),
      likesCount: count(raw.likesCount),
    };
  }

  private sortByLikes<T>(rawItems: unknown[], parse: (item: unknown) => T | null): T[] {
    const paired = rawItems.flatMap((raw, offset) => {
      const parsed = parse(raw);
      return parsed ? [{ parsed, likes: count(object(raw).likesCount) ?? 0, offset }] : [];
    });
    paired.sort((a, b) => (b.likes - a.likes) || (a.offset - b.offset));
    return paired.map((entry) => entry.parsed);
  }

  private track(value: unknown, albumContext?: ObjectValue, disc?: number, position?: number): CatalogTrack | null {
    const raw = object(value), rawId = raw.id;
    if ((typeof rawId !== 'string' && typeof rawId !== 'number') || !isYandexTrackId(String(rawId)) || raw.error) return null;
    const title = this.title(raw);
    if (!title) return null;
    const sourceAlbums = list(raw.albums, 50).map(object);
    const sourceAlbum = albumContext ? sourceAlbums.find((album) => numericId(album.id) === numericId(albumContext.id)) : sourceAlbums[0];
    const selected = albumContext ?? sourceAlbum ?? {};
    const albumId = numericId(selected.id), baseId = String(rawId).split(':')[0];
    const externalId = albumId ? `${baseId}:${albumId}` : String(rawId);
    const artists = compact(list(raw.artists, 20).map((artist) => this.artistRef(artist)));
    const trackPosition = object(raw.trackPosition ?? sourceAlbum?.trackPosition ?? selected.trackPosition);
    const trackNumber = count(trackPosition.index) || position;
    const discNumber = count(trackPosition.volume) || disc;
    return {
      externalId, title, artist: artists.map((artist) => artist.name).join(', '), album: this.title(selected),
      duration: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? Math.max(0, raw.durationMs / 1000) : 0,
      coverUrl: this.image(raw.coverUri ?? selected.coverUri ?? raw.ogImage ?? selected.ogImage), pageUrl: `https://music.yandex.ru/track/${baseId}`,
      license: null, playable: raw.available !== false || raw.availableForPremiumUsers === true, libraryTrackId: null,
      artists, albumId, explicit: raw.contentWarning === 'explicit' || raw.explicit === true,
      ...(trackNumber ? { position: trackNumber } : {}), ...(discNumber ? { disc: discNumber } : {}),
    };
  }

  /** Only `home` (which already reads account likes) refreshes the account reaction snapshot;
   * search and pages stay metadata-only and use whatever snapshot is cached. */
  private async markKnown(tracks: CatalogTrack[], refreshReactions = false): Promise<CatalogTrack[]> {
    const known = new Map<string, string>();
    for (const track of this.lib.all()) {
      if (track.provider !== 'yandex' || track.status !== 'ok') continue;
      for (const source of this.lib.sources(track.id)) if (source.provider === 'yandex' && source.kind === 'remote' && source.external_id) known.set(source.external_id, track.id);
    }
    if (refreshReactions && this.reactionReader && Date.now() - this.reactionReadFailedAt > 15000) {
      try { await this.reactionReader(); }
      catch { this.reactionReadFailedAt = Date.now(); }
    }
    return tracks.map((track) => {
      const reaction = this.localReactionFor?.(track.externalId) ?? this.cachedReactionFor?.(track.externalId);
      return { ...track, libraryTrackId: known.get(track.externalId) ?? null, ...(reaction !== undefined ? { reaction } : {}) };
    });
  }

  private more(sectionValue: unknown, page: number): boolean {
    const section = object(sectionValue), pager = object(section.pager);
    const total = count(section.total ?? pager.total), perPage = count(section.perPage ?? pager.perPage);
    return total !== null && perPage !== null && perPage > 0 ? (page + 1) * perPage < total : false;
  }

  async search(query: string, page = 0, type: CatalogSearchType = 'all', signal?: AbortSignal): Promise<CatalogSearchResult> {
    const result = await this.cached(`search:${type}:${page}:${query}`, signal, async (upstream) => {
      const raw = object(await this.api('GET', `/search?${new URLSearchParams({ text: query, type, page: String(page), 'playlist-in-best': 'true' })}`, undefined, false, upstream));
      const tracks = compact(list(object(raw.tracks).results).map((track) => this.track(track)));
      const artists = compact(list(object(raw.artists).results).map((artist) => this.artist(artist)));
      const albums = this.sortByLikes(list(object(raw.albums).results), (album) => this.album(album));
      const playlists = this.sortByLikes(list(object(raw.playlists).results), (pl) => this.playlist(pl));
      let best: CatalogSearchResult['best'] = null;
      const rawBest = object(raw.best), bestType = rawBest.type, bestResult = object(rawBest.result);
      if (bestType === 'track') {
        const track = this.track(bestResult);
        if (track) {
          best = { type: 'track', id: track.externalId };
          const dup = tracks.findIndex((item) => item.externalId === track.externalId);
          if (dup >= 0) tracks.splice(dup, 1);
          tracks.unshift(track);
        }
      } else if (bestType === 'artist') {
        const artist = this.artist(bestResult);
        if (artist) {
          best = { type: 'artist', id: artist.id };
          const dup = artists.findIndex((item) => item.id === artist.id);
          if (dup >= 0) artists.splice(dup, 1);
          artists.unshift(artist);
        }
      } else if (bestType === 'album') {
        const album = this.album(bestResult);
        if (album) {
          best = { type: 'album', id: album.id };
          const dup = albums.findIndex((item) => item.id === album.id);
          if (dup >= 0) albums.splice(dup, 1);
          albums.unshift(album);
        }
      } else if (bestType === 'playlist') {
        const playlist = this.playlist(bestResult);
        if (playlist) {
          best = { type: 'playlist', id: playlist.id };
          const dup = playlists.findIndex((item) => item.id === playlist.id);
          if (dup >= 0) playlists.splice(dup, 1);
          playlists.unshift(playlist);
        }
      }
      return { query, best, tracks, artists, albums, playlists, page,
        hasMore: { tracks: this.more(raw.tracks, page), artists: this.more(raw.artists, page), albums: this.more(raw.albums, page), playlists: this.more(raw.playlists, page) } };
    });
    return { ...result, tracks: await this.markKnown(result.tracks) };
  }

  async discovery(signal?: AbortSignal) {
    const result = await this.cached('discovery', signal, async upstream => {
      const releases = async () => {
        const raw = object(await this.api('GET', '/landing3/new-releases', undefined, false, upstream));
        const ids = [...new Set(compact(list(raw.newReleases, 30).map(numericId)))].slice(0, 16);
        if (!ids.length) return [];
        const albums = await this.api('POST', '/albums', { 'album-ids': ids.join(',') }, true, upstream);
        const byId = new Map(compact(list(albums, 30).map(value => this.album(value))).map(album => [album.id, album]));
        return ids.flatMap(id => byId.get(id) ?? []);
      };
      const [albums, chart] = await Promise.all([
        releases().catch(() => []),
        this.api('GET', '/landing3/chart', undefined, false, upstream).catch(() => null),
      ]);
      const rows = list(object(object(chart).chart).tracks, 50);
      const tracks = unique(compact(rows.map(row => this.track(object(row).track ?? row))), track => track.externalId, 20);
      if (!tracks.length && !albums.length) throw new CatalogError(502, 'Яндекс Музыка не вернула новинки и чарт');
      return { albums, tracks };
    });
    return { ...result, tracks: await this.markKnown(result.tracks) };
  }

  async home(signal?: AbortSignal): Promise<CatalogSearchResult> {
    const result = await this.cached('home', signal, async (upstream) => {
      const account = object(await this.api('GET', '/account/status', undefined, false, upstream));
      const uid = numericId(object(account.account).uid);
      if (!uid) throw new CatalogError(502, 'Не удалось загрузить медиатеку Яндекс Музыки');
      const [likesRaw, landingRaw] = await Promise.all([
        this.api('GET', `/users/${uid}/likes/tracks`, undefined, false, upstream),
        this.api('GET', '/landing3?blocks=personalplaylists,new-releases,chart', undefined, false, upstream).catch(() => null),
      ]);
      const likes = object(likesRaw);
      const ids = list(object(likes.library).tracks, 60).map((value) => {
        const item = object(value), id = String(item.id ?? ''), albumId = numericId(item.albumId);
        return albumId ? `${id}:${albumId}` : id;
      }).filter((id) => isYandexTrackId(id)).slice(0, 20);
      const rawTracks = ids.length ? list(await this.api('POST', '/tracks', { 'track-ids': ids.join(',') }, true, upstream), 20) : [];
      const tracks = compact(rawTracks.map((track) => this.track(track)));
      const artists = unique(compact(rawTracks.flatMap((track) => list(object(track).artists, 20)).map((artist) => this.artist(artist))), (artist) => artist.id, 8);
      const albums = unique(compact(rawTracks.flatMap((track) => list(object(track).albums, 10)).map((album) => this.album(album))), (album) => album.id, 8);
      const playlists: CatalogPlaylist[] = [];
      for (const block of list(object(landingRaw).blocks, 12).map(object)) {
        for (const entity of list(block.entities, 20).map(object)) {
          const data = object(entity.data);
          const pl = this.playlist(data.data ?? data);
          if (pl) playlists.push(pl);
        }
      }
      const uniquePlaylists = unique(playlists, (p) => p.id, 12);
      return {
        query: '', best: null, tracks, artists, albums,
        ...(uniquePlaylists.length ? { playlists: uniquePlaylists } : {}),
        page: 0, hasMore: { tracks: false, artists: false, albums: false },
      } satisfies CatalogSearchResult;
    });
    return { ...result, tracks: await this.markKnown(result.tracks, true) };
  }

  async artistPage(id: string, page = 0, signal?: AbortSignal, sort: 'year' | 'rating' = 'year'): Promise<CatalogArtistPage> {
    const result = await this.cached(`artist:${id}:${page}:${sort}`, signal, async (upstream) => {
      const [briefResult, albumsResult] = await Promise.allSettled([
        this.api('GET', `/artists/${id}/brief-info`, undefined, false, upstream),
        this.api('GET', `/artists/${id}/direct-albums?${new URLSearchParams({ page: String(page), 'page-size': '20', 'sort-by': sort })}`, undefined, false, upstream),
      ]);
      if (briefResult.status === 'rejected') throw briefResult.reason;
      const brief = object(briefResult.value), artist = this.artist(brief.artist, brief.stats);
      if (!artist) throw new CatalogError(404, 'Артист не найден');
      if (albumsResult.status === 'rejected' && page > 0) throw albumsResult.reason;
      const direct = albumsResult.status === 'fulfilled' ? object(albumsResult.value) : null;
      const rawAlbums = list(direct?.albums ?? brief.albums, 50);
      const albums = !direct && sort === 'rating'
        ? this.sortByLikes(rawAlbums, (album) => this.album(album))
        : compact(rawAlbums.map((album) => this.album(album)));
      return { artist, popularTracks: compact(list(brief.popularTracks ?? object(brief.artist).popularTracks, 30).map((track) => this.track(track))),
        albums, similarArtists: compact(list(brief.similarArtists, 12).map((artist) => this.artist(artist))), page,
        hasMoreAlbums: direct ? this.more(direct, page) : false };
    });
    return { ...result, popularTracks: await this.markKnown(result.popularTracks) };
  }

  async artistTracks(id: string, page = 0, pageSize = 50, signal?: AbortSignal): Promise<{ tracks: CatalogTrack[]; page: number; total: number; hasMore: boolean }> {
    const size = Math.max(1, Math.min(100, Math.trunc(pageSize) || 50));
    const result = await this.cached(`artist-tracks:${id}:${page}:${size}`, signal, async (upstream) => {
      const raw = object(await this.api('GET', `/artists/${id}/tracks?${new URLSearchParams({ page: String(page), 'page-size': String(size) })}`, undefined, false, upstream));
      const tracks = compact(list(raw.tracks, size).map((track) => this.track(track)));
      const pager = object(raw.pager);
      const rawTotal = Number(pager.total);
      const total = Number.isFinite(rawTotal) ? rawTotal : tracks.length;
      const rawPerPage = Number(pager.perPage);
      const perPage = Number.isFinite(rawPerPage) && rawPerPage > 0 ? rawPerPage : size;
      const hasMore = this.more(raw, page) || (Number.isFinite(rawTotal) && (page + 1) * perPage < rawTotal);
      return { tracks, page, total, hasMore };
    });
    return { ...result, tracks: await this.markKnown(result.tracks) };
  }

  async albumPage(id: string, signal?: AbortSignal): Promise<CatalogAlbumPage> {
    const result = await this.cached(`album:${id}`, signal, async (upstream) => {
      const raw = object(await this.api('GET', `/albums/${id}/with-tracks`, undefined, false, upstream)), album = this.album(raw);
      if (!album) throw new CatalogError(404, 'Альбом не найден');
      // The endpoint returns volumes, not a flat catalog ranking. Keep disc order.
      const tracks = compact(list(raw.volumes, 30).flatMap((volume, disc) => list(volume, 300).map((track, position) => this.track(track, raw, disc + 1, position + 1))));
      tracks.sort((a, b) => (a.disc ?? 1) - (b.disc ?? 1) || (a.position ?? 0) - (b.position ?? 0));
      return { album, tracks, description: this.description(raw.description ?? raw.shortDescription) };
    });
    return { ...result, tracks: await this.markKnown(result.tracks) };
  }

  async playlistPage(uid: string, kind: string, signal?: AbortSignal): Promise<CatalogPlaylistPage> {
    const result = await this.cached(`playlist:${uid}:${kind}`, signal, async (upstream) => {
      const raw = object(await this.api('GET', `/users/${uid}/playlists/${kind}`, undefined, false, upstream));
      const playlist = this.playlist(raw);
      if (!playlist) throw new CatalogError(404, 'Плейлист не найден');
      const entries = list(raw.tracks, 300).map(object);
      const tracksById = new Map<string, CatalogTrack>();
      const orderedIds: string[] = [];
      const missingIds: string[] = [];
      for (const entry of entries) {
        const embedded = object(entry.track);
        const parsed = Object.keys(embedded).length ? this.track(embedded) : null;
        if (parsed) {
          tracksById.set(parsed.externalId, parsed);
          orderedIds.push(parsed.externalId);
        } else {
          const baseId = numericId(entry.id) ?? (typeof entry.id === 'string' && isYandexTrackId(entry.id) ? entry.id : null);
          if (baseId) {
            const albumId = numericId(entry.albumId);
            const fullId = albumId ? `${baseId}:${albumId}` : baseId;
            if (isYandexTrackId(fullId)) {
              orderedIds.push(fullId);
              missingIds.push(fullId);
            }
          }
        }
      }
      for (let i = 0; i < missingIds.length; i += 100) {
        const chunk = missingIds.slice(i, i + 100);
        const batch = list(await this.api('POST', '/tracks', { 'track-ids': chunk.join(',') }, true, upstream), 100);
        for (const rawTrack of batch) {
          const parsed = this.track(rawTrack);
          if (!parsed) continue;
          tracksById.set(parsed.externalId, parsed);
          const base = parsed.externalId.split(':')[0];
          if (!tracksById.has(base)) tracksById.set(base, parsed);
        }
      }
      const seen = new Set<string>();
      const tracks: CatalogTrack[] = [];
      for (const id of orderedIds) {
        const base = id.split(':')[0];
        const parsed = tracksById.get(id) ?? tracksById.get(base);
        if (!parsed || seen.has(parsed.externalId)) continue;
        seen.add(parsed.externalId);
        tracks.push(parsed);
      }
      return {
        playlist: playlist.trackCount === null ? { ...playlist, trackCount: tracks.length } : playlist,
        tracks,
        description: this.description(raw.description),
      };
    });
    return { ...result, tracks: await this.markKnown(result.tracks) };
  }

  async similarTracks(id: string, signal?: AbortSignal): Promise<{ tracks: CatalogTrack[] }> {
    const baseId = id.split(':')[0];
    const result = await this.cached(`similar:${baseId}`, signal, async (upstream) => {
      const raw = object(await this.api('GET', `/tracks/${encodeURIComponent(baseId)}/similar`, undefined, false, upstream));
      return compact(list(raw.similarTracks, 50).map((item) => this.track(item)));
    });
    return { tracks: await this.markKnown(result) };
  }

  async stations(signal?: AbortSignal): Promise<{ stations: { id: string; tag: string; name: string; imageUrl: string | null }[] }> {
    return this.cached('stations', signal, async (upstream) => {
      let raw = object(await this.api('GET', '/rotor/stations/dashboard', undefined, false, upstream).catch(() => null));
      let items = list(raw.stations, 50);
      if (!items.length) {
        const fallback = await this.api('GET', '/rotor/stations/list', undefined, false, upstream);
        items = list(fallback, 50);
      }
      const stations = items.flatMap((entry) => {
        const obj = object(entry);
        const st = object(obj.station ?? obj);
        const idObj = object(st.id);
        const type = text(idObj.type, 40);
        const tag = text(idObj.tag, 80);
        const name = text(st.name, 120);
        if (!type || !tag || !name) return [];
        const icon = object(st.icon);
        return [{ id: `${type}:${tag}`, tag, name, imageUrl: this.image(icon.imageUrl ?? st.fullImageUrl) }];
      });
      return { stations };
    });
  }
}
