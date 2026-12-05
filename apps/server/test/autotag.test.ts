import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.ts';
import { kvGet, openDb, q, type Db } from '../src/db.ts';
import { EventHub } from '../src/events.ts';
import type { FfmpegTools } from '../src/ffmpeg.ts';
import { Library } from '../src/library.ts';
import {
  AutoTagInputError,
  AutoTagger,
  buildMusicBrainzQuery,
  LOCAL_ONLY_WARNING,
  MUSICBRAINZ_USER_AGENT,
  parseMusicBrainzRecordings,
  rankCandidates,
  searchCandidates,
  validateCandidate,
  type AutoTagCandidate,
} from '../src/autotag.ts';
import { registerAutoTagRoutes } from '../src/routes/autotag.ts';
import type { Services } from '../src/app.ts';

afterEach(() => vi.unstubAllGlobals());

const RELEASE_ID = '2f1f3c4d-5e6a-4b7c-8d9e-0a1b2c3d4e5f';
const RECORDING_ID = '11111111-1111-4111-8111-111111111111';
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

/** Trimmed MusicBrainz `recording` search response: good match, feat. credit, low score, other song. */
const mbFixture = {
  count: 4,
  recordings: [
    {
      id: RECORDING_ID,
      score: 100,
      title: 'Северный свет',
      'artist-credit': [{ name: 'Ночная Смена', joinphrase: '', artist: { id: 'a1', name: 'Ночная Смена' } }],
      releases: [
        {
          id: RELEASE_ID,
          title: 'Огни трассы',
          date: '2007-09-01',
          country: 'RU',
          'artist-credit': [{ name: 'Ночная Смена', joinphrase: '' }],
          media: [{ position: 1, format: 'CD', track: [{ id: 't1', number: '3', position: 3, title: 'Северный свет' }] }],
        },
      ],
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      score: 95,
      title: 'Тёплый асфальт (feat. Гость)',
      'artist-credit': [
        { name: 'Ночная Смена', joinphrase: ' feat. ' },
        { name: 'Гость', joinphrase: '' },
      ],
      releases: [
        {
          id: 'not-a-release-uuid',
          title: '',
          date: '1998',
          media: [{ position: 2, track: [{ number: '12' }] }],
        },
      ],
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      score: 55,
      title: 'Северный свет (live)',
      'artist-credit': [{ name: 'Кто-то', joinphrase: '' }],
      releases: [],
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      score: 80,
      title: 'Совсем другая песня',
      'artist-credit': [{ name: 'Другой', joinphrase: '' }],
      releases: [],
    },
  ],
};

describe('MusicBrainz parsing', () => {
  it('reads artist credit, first release, media numbers, score and the safe cover URL', () => {
    const parsed = parseMusicBrainzRecordings(mbFixture);
    expect(parsed).toHaveLength(4);
    expect(parsed[0]).toMatchObject({
      id: RECORDING_ID,
      title: 'Северный свет',
      artist: 'Ночная Смена',
      album: 'Огни трассы',
      albumArtist: 'Ночная Смена',
      year: 2007,
      trackNo: 3,
      discNo: 1,
      score: 100,
      releaseId: RELEASE_ID,
      coverUrl: `https://coverartarchive.org/release/${RELEASE_ID}/front-250`,
    });
    expect(parsed[0].country).toBe('RU');
    // feat. joins the artist credit
    expect(parsed[1].artist).toBe('Ночная Смена feat. Гость');
    // an invalid release id must never produce a Cover Art Archive URL
    expect(parsed[1].releaseId).toBeUndefined();
    expect(parsed[1].coverUrl).toBeUndefined();
    expect(parsed[1].year).toBe(1998);
    expect(parsed[1].trackNo).toBe(12);
    expect(parsed[1].discNo).toBe(2);
    expect(parsed[2].score).toBe(55);
  });

  it('ignores malformed responses instead of throwing', () => {
    expect(parseMusicBrainzRecordings(null)).toEqual([]);
    expect(parseMusicBrainzRecordings({})).toEqual([]);
    expect(parseMusicBrainzRecordings({ recordings: 'nope' })).toEqual([]);
    expect(parseMusicBrainzRecordings({ recordings: [null, { id: '', title: 'x' }, { id: 'rec-1' }] })).toEqual([]);
  });
});

describe('candidate ranking', () => {
  it('rejects MusicBrainz scores below 60 and puts the closest title/artist first', () => {
    const ranked = rankCandidates({ title: 'северный свет', artist: 'ночная смена' }, parseMusicBrainzRecordings(mbFixture));
    expect(ranked.map((c) => c.id)).not.toContain('33333333-3333-4333-8333-333333333333');
    expect(ranked[0].id).toBe(RECORDING_ID);
    expect(ranked.every((c) => c.score >= 60)).toBe(true);
  });

  it('folds ё/е, case, punctuation and feat. before comparing', () => {
    const candidates: AutoTagCandidate[] = [
      { id: 'other', title: 'Совсем другая песня', artist: 'Ночная Смена', album: '', score: 95 },
      { id: 'exact', title: 'ТЕПЛЫЙ АСФАЛЬТ!!!', artist: 'ночная смена', album: '', score: 80 },
    ];
    expect(rankCandidates({ title: 'Тёплый асфальт', artist: 'Ночная Смена' }, candidates)[0].id).toBe('exact');
    const feat: AutoTagCandidate[] = [
      { id: 'with-guest', title: 'Song (feat. Guest)', artist: 'Artist feat. Guest', album: '', score: 90 },
      { id: 'plain', title: 'Song', artist: 'Artist', album: '', score: 90 },
    ];
    expect(rankCandidates({ title: 'Song', artist: 'Artist' }, feat)[0].id).toBe('plain');
  });

  it('never returns more than eight candidates', () => {
    const many: AutoTagCandidate[] = Array.from({ length: 12 }, (_, i) => ({
      id: `rec-${i}`,
      title: `Song ${i}`,
      artist: 'Artist',
      album: '',
      score: 90,
    }));
    expect(rankCandidates({ title: 'Song', artist: 'Artist' }, many, 50)).toHaveLength(8);
  });

  it('builds a Lucene query from the track and sanitises the override', () => {
    const track = { title: 'Северный свет', artist: 'Ночная Смена' };
    expect(buildMusicBrainzQuery(track)).toBe('recording:"Северный свет" AND artist:"Ночная Смена"');
    expect(buildMusicBrainzQuery(track, '  custom   query ')).toBe('custom query');
    expect(buildMusicBrainzQuery({ title: '', artist: '' })).toBe('');
  });
});

describe('MusicBrainz search', () => {
  it('requests MusicBrainz with a proper User-Agent and caches the ranked answer', async () => {
    const fetcher = vi.fn(async (input: string | URL) =>
      String(input).includes('musicbrainz.org') ? json(mbFixture) : json({}),
    );
    vi.stubGlobal('fetch', fetcher);
    const track = { title: 'Северный свет', artist: 'Ночная Смена' };
    const candidates = await searchCandidates(track);
    const mbCalls = fetcher.mock.calls.filter(([u]) => String(u).includes('musicbrainz.org'));
    expect(mbCalls).toHaveLength(1);
    const callsBeforeCache = fetcher.mock.calls.length;
    const [input, init] = mbCalls[0] as unknown as [URL, RequestInit];
    const url = new URL(String(input));
    expect(`${url.origin}${url.pathname}`).toBe('https://musicbrainz.org/ws/2/recording');
    expect(url.searchParams.get('fmt')).toBe('json');
    expect(url.searchParams.get('limit')).toBe('8');
    expect(url.searchParams.get('query')).toContain('recording:"Северный свет"');
    expect(url.searchParams.get('query')).toContain('artist:"Ночная Смена"');
    expect(new Headers(init.headers).get('User-Agent')).toBe(MUSICBRAINZ_USER_AGENT);
    expect(MUSICBRAINZ_USER_AGENT).toMatch(/^MORA\/\S+ \( https:\/\/github\.com\/Rizen1322\/MORA \)$/);
    expect(candidates[0].id).toBe(RECORDING_ID);
    // A repeated lookup is served from the small LRU cache, not the network.
    await searchCandidates(track);
    expect(fetcher).toHaveBeenCalledTimes(callsBeforeCache);
  });

  it('reports a MusicBrainz error instead of returning an empty list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    await expect(searchCandidates({ title: 'Уникальное название', artist: 'Уникальный артист' })).rejects.toThrow('503');
  });

  it('merges YT Music candidates, deduplicates identical entries, and falls back when MusicBrainz fails', async () => {
    const ytmResponse = {
      contents: {
        tabbedSearchResultsRenderer: {
          tabs: [{
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [{
                    musicShelfRenderer: {
                      contents: [
                        {
                          musicResponsiveListItemRenderer: {
                            playlistItemData: { videoId: 'dQw4w9WgXcQ' },
                            thumbnail: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/cover=w120-h120' }] } } },
                            flexColumns: [
                              { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Северный свет' }] } } },
                              { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [
                                { text: 'Ночная Смена', navigationEndpoint: { browseEndpoint: { browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ARTIST' } } } } },
                                { text: ' • ' },
                                { text: 'Огни трассы', navigationEndpoint: { browseEndpoint: { browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ALBUM' } } } } },
                                { text: ' • 3:20' },
                              ] } } },
                            ],
                          },
                        },
                        {
                          musicResponsiveListItemRenderer: {
                            playlistItemData: { videoId: 'AbCdEfGhIjK' },
                            thumbnail: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/ytm2=w120-h120' }] } } },
                            flexColumns: [
                              { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Ночной дождь' }] } } },
                              { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [
                                { text: 'Ночная Смена', navigationEndpoint: { browseEndpoint: { browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ARTIST' } } } } },
                                { text: ' • ' },
                                { text: 'Сингл 2024', navigationEndpoint: { browseEndpoint: { browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ALBUM' } } } } },
                                { text: ' • 2:55' },
                              ] } } },
                            ],
                          },
                        },
                      ],
                    },
                  }],
                },
              },
            },
          }],
        },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) =>
      String(input).includes('musicbrainz.org') ? json(mbFixture) : json(ytmResponse),
    ));
    const merged = await searchCandidates({ title: 'Северный свет', artist: 'Ночная Смена' }, { query: 'merge-test-1' });
    expect(merged.filter((c) => c.title === 'Северный свет' && c.album === 'Огни трассы')).toHaveLength(1);
    const ytmOnly = merged.find((c) => c.id === 'ytm:AbCdEfGhIjK');
    expect(ytmOnly).toMatchObject({ source: 'ytmusic', title: 'Ночной дождь', album: 'Сингл 2024', coverUrl: 'https://lh3.googleusercontent.com/ytm2=w544-h544' });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) =>
      String(input).includes('musicbrainz.org') ? new Response('', { status: 503 }) : json(ytmResponse),
    ));
    const fallback = await searchCandidates({ title: 'Ночной дождь', artist: 'Ночная Смена' }, { query: 'ytm-fallback-1' });
    expect(fallback.some((c) => c.source === 'ytmusic')).toBe(true);
  });
});

describe('candidate validation', () => {
  it('trims known fields, keeps safe YTM cover URLs, and ignores unsafe URLs', () => {
    const candidate = validateCandidate({
      id: ' recording-id ',
      title: ' Song ',
      artist: ' Artist ',
      album: ' Album ',
      albumArtist: ' Album Artist ',
      year: 2001,
      trackNo: 3,
      discNo: 1,
      genre: ' rock ',
      score: 87.4,
      releaseId: RELEASE_ID,
      coverUrl: 'http://127.0.0.1:1/private',
      extra: 'ignored',
    });
    expect(candidate).toEqual({
      id: 'recording-id',
      title: 'Song',
      artist: 'Artist',
      album: 'Album',
      albumArtist: 'Album Artist',
      year: 2001,
      trackNo: 3,
      discNo: 1,
      genre: 'rock',
      score: 87,
      releaseId: RELEASE_ID,
    });
    const ytm = validateCandidate({
      id: 'ytm:AbCdEfGhIjK',
      source: 'ytmusic',
      title: 'Song',
      artist: 'Artist',
      album: 'Album',
      coverUrl: 'https://lh3.googleusercontent.com/abc=w544-h544',
    });
    expect(ytm.coverUrl).toBe('https://lh3.googleusercontent.com/abc=w544-h544');
    expect(ytm.source).toBe('ytmusic');
  });

  const invalid: [string, unknown][] = [
    ['not an object', null],
    ['missing title', { id: 'r', artist: 'A' }],
    ['blank title', { id: 'r', title: '   ' }],
    ['too long title', { id: 'r', title: 'x'.repeat(301) }],
    ['empty id', { id: '', title: 'T' }],
    ['year below range', { id: 'r', title: 'T', year: 1899 }],
    ['year above range', { id: 'r', title: 'T', year: 2101 }],
    ['track number zero', { id: 'r', title: 'T', trackNo: 0 }],
    ['disc number above range', { id: 'r', title: 'T', discNo: 1000 }],
    ['fractional disc number', { id: 'r', title: 'T', discNo: 1.5 }],
    ['too long genre', { id: 'r', title: 'T', genre: 'g'.repeat(101) }],
    ['score above range', { id: 'r', title: 'T', score: 101 }],
    ['client URL as release id', { id: 'r', title: 'T', releaseId: 'https://evil.test/release' }],
  ];
  for (const [name, candidate] of invalid) {
    it(`rejects ${name}`, () => {
      expect(() => validateCandidate(candidate)).toThrow(AutoTagInputError);
    });
  }
});

interface TestEnv {
  dataDir: string;
  db: Db;
  lib: Library;
  events: EventHub;
  autoTag: AutoTagger;
}

async function makeEnv(overrides: { provider?: string; title?: string; artist?: string } = {}): Promise<TestEnv> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mora-autotag-'));
  await fs.mkdir(path.join(dataDir, 'covers'), { recursive: true });
  const db = openDb(dataDir);
  const events = new EventHub();
  const lib = new Library(db, { dataDir } as AppConfig, {} as FfmpegTools, events);
  q(
    db,
    `INSERT INTO tracks(id, content_hash, title, artist, album, album_artist, track_no, disc_no, year, genre, duration, provider, status, added_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, 'ok', ?, ?)`,
  ).run(
    'track-1',
    'a'.repeat(64),
    overrides.title ?? 'Old title',
    overrides.artist ?? 'Old artist',
    'Old album',
    'Old album artist',
    'old',
    180,
    overrides.provider ?? 'local',
    1000,
    1000,
  );
  return { dataDir, db, lib, events, autoTag: new AutoTagger({ db, lib, events }) };
}

async function cleanup(env: TestEnv): Promise<void> {
  try {
    env.db.close();
  } catch {
    // already closed by the test
  }
  await fs.rm(env.dataDir, { recursive: true, force: true });
}

describe('applying a candidate to the library record', () => {
  it('updates the track row, writes provenance and never rewrites content_hash', async () => {
    const env = await makeEnv();
    try {
      const before = env.lib.get('track-1')!;
      const result = await env.autoTag.applyCandidate('track-1', {
        id: RECORDING_ID,
        title: 'Северный свет',
        artist: 'Ночная Смена',
        album: 'Огни трассы',
        albumArtist: 'Ночная Смена',
        year: 2007,
        trackNo: 3,
        discNo: 1,
        genre: 'downtempo',
      });
      const after = env.lib.get('track-1')!;
      expect(after).toMatchObject({
        title: 'Северный свет',
        artist: 'Ночная Смена',
        album: 'Огни трассы',
        album_artist: 'Ночная Смена',
        year: 2007,
        track_no: 3,
        disc_no: 1,
        genre: 'downtempo',
      });
      expect(after.content_hash).toBe(before.content_hash);
      expect(after.updated_at).toBeGreaterThan(before.updated_at);
      expect(result.warning).toBe(LOCAL_ONLY_WARNING);
      expect(result.coverWarning).toBeUndefined();
      expect(kvGet(env.db, 'autotag:track-1', null)).toMatchObject({
        candidateId: RECORDING_ID,
        appliedAt: expect.any(Number),
      });
    } finally {
      await cleanup(env);
    }
  });

  it('does not warn about audio files for provider tracks', async () => {
    const env = await makeEnv({ provider: 'yandex' });
    try {
      const result = await env.autoTag.applyCandidate('track-1', { id: 'rec-provider', title: 'Title', artist: 'Artist', album: '' });
      expect(result.warning).toBeUndefined();
      expect(env.lib.get('track-1')!.title).toBe('Title');
    } finally {
      await cleanup(env);
    }
  });

  it('applies metadata even when the cover download fails', async () => {
    const env = await makeEnv();
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed');
    }));
    try {
      const before = env.lib.get('track-1')!;
      const result = await env.autoTag.applyCandidate('track-1', {
        id: RECORDING_ID,
        title: 'Северный свет',
        artist: 'Ночная Смена',
        album: 'Огни трассы',
        releaseId: RELEASE_ID,
      });
      const after = env.lib.get('track-1')!;
      expect(result.coverWarning).toMatch(/Обложка не загружена/);
      expect(after.title).toBe('Северный свет');
      expect(after.cover_id).toBeNull();
      expect(after.content_hash).toBe(before.content_hash);
    } finally {
      await cleanup(env);
    }
  });

  it('stores a downloaded cover through the existing library cover cache', async () => {
    const env = await makeEnv();
    const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fetcher = vi.fn(async () => new Response(image, { status: 200, headers: { 'content-type': 'image/png' } }));
    vi.stubGlobal('fetch', fetcher);
    try {
      const result = await env.autoTag.applyCandidate('track-1', {
        id: RECORDING_ID,
        title: 'Северный свет',
        artist: 'Ночная Смена',
        album: '',
        releaseId: RELEASE_ID,
      });
      expect(result.coverWarning).toBeUndefined();
      const after = env.lib.get('track-1')!;
      expect(after.cover_id).toMatch(/^[a-f0-9]{40}\.png$/);
      expect(await fs.readFile(path.join(env.dataDir, 'covers', after.cover_id!))).toEqual(Buffer.from(image));
      const [input] = fetcher.mock.calls[0] as unknown as [string | URL, RequestInit];
      expect(String(input)).toBe(`https://coverartarchive.org/release/${RELEASE_ID}/front-250`);
    } finally {
      await cleanup(env);
    }
  });

  it('never fetches a cover URL supplied by the client', async () => {
    const env = await makeEnv();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    try {
      await env.autoTag.applyCandidate('track-1', {
        id: 'rec-no-release',
        title: 'Title',
        artist: 'Artist',
        album: '',
        coverUrl: 'http://169.254.169.254/latest/meta-data',
      });
      expect(fetcher).not.toHaveBeenCalled();
      expect(env.lib.get('track-1')!.cover_id).toBeNull();
    } finally {
      await cleanup(env);
    }
  });
});

describe('auto-tag routes', () => {
  it('returns candidates, applies one, warns for local tracks and returns 404/400', async () => {
    const env = await makeEnv({ title: 'Северный свет', artist: 'Ночная Смена' });
    const app = Fastify();
    registerAutoTagRoutes(app, { db: env.db, lib: env.lib, events: env.events } as unknown as Services);
    const fetcher = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith('https://musicbrainz.org/ws/2/recording')) return json(mbFixture);
      if (url.startsWith('https://coverartarchive.org/release/')) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      const list = await app.inject('/api/tracks/track-1/autotag');
      expect(list.statusCode).toBe(200);
      const candidates = list.json().candidates as AutoTagCandidate[];
      expect(candidates.length).toBeGreaterThan(0);
      expect(candidates[0].id).toBe(RECORDING_ID);
      expect(candidates[0].coverUrl).toBe(`https://coverartarchive.org/release/${RELEASE_ID}/front-250`);

      const applied = await app.inject({ method: 'POST', url: '/api/tracks/track-1/autotag/apply', payload: { candidate: candidates[0] } });
      expect(applied.statusCode).toBe(200);
      const body = applied.json();
      expect(body.warning).toBe(LOCAL_ONLY_WARNING);
      expect(body.track.title).toBe('Северный свет');
      expect(body.track.albumArtist).toBe('Ночная Смена');
      expect(body.track.coverUrl).toMatch(/^\/api\/covers\//);
      expect(env.lib.get('track-1')!.content_hash).toBe('a'.repeat(64));

      expect((await app.inject('/api/tracks/missing/autotag')).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: '/api/tracks/missing/autotag/apply', payload: { candidate: candidates[0] } })).statusCode).toBe(404);
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/tracks/track-1/autotag/apply',
        payload: { candidate: { id: 'r', title: '', year: 1800 } },
      });
      expect(invalid.statusCode).toBe(400);
    } finally {
      await app.close();
      await cleanup(env);
    }
  });
});

describe('writing tags into a local file', () => {
  const candidate = {
    id: RECORDING_ID,
    title: 'Новое имя',
    artist: 'Новый артист',
    album: 'Новый альбом',
    albumArtist: 'Новый артист',
    year: 2020,
    trackNo: 4,
    discNo: 2,
    genre: 'house',
  };

  it('rewrites the file through Library.writeTags when requested', async () => {
    const env = await makeEnv();
    try {
      const writes: Parameters<Library['writeTags']>[1][] = [];
      env.lib.writeTags = async (id, patch) => {
        writes.push(patch);
        q(env.db, 'UPDATE tracks SET title=?, artist=?, updated_at=updated_at+1 WHERE id=?')
          .run(patch.title ?? '', patch.artist ?? '', id);
      };
      const result = await env.autoTag.applyCandidate('track-1', candidate, { writeFile: true });
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        title: 'Новое имя', artist: 'Новый артист', album: 'Новый альбом', albumArtist: 'Новый артист',
        year: 2020, trackNo: 4, discNo: 2, genre: 'house',
      });
      expect(result.warning).toBeUndefined();
      expect(result.track.title).toBe('Новое имя');
      expect(kvGet(env.db, 'autotag:track-1', null)).toMatchObject({ candidateId: RECORDING_ID });
    } finally {
      await cleanup(env);
    }
  });

  it('falls back to the library row when the file cannot be written', async () => {
    const env = await makeEnv();
    try {
      // The test track has no source, so the real Library.writeTags refuses it.
      const result = await env.autoTag.applyCandidate('track-1', candidate, { writeFile: true });
      expect(result.warning).toContain('Теги в файл не записаны');
      expect(env.lib.get('track-1')!.title).toBe('Новое имя');
    } finally {
      await cleanup(env);
    }
  });

  it('never writes files for provider tracks', async () => {
    const env = await makeEnv({ provider: 'youtube' });
    try {
      const result = await env.autoTag.applyCandidate('track-1', candidate, { writeFile: true });
      expect(result.warning).toBeUndefined();
      expect(env.lib.get('track-1')!.title).toBe('Новое имя');
    } finally {
      await cleanup(env);
    }
  });
});
