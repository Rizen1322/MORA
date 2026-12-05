import { ANALYZER_VERSION, orderMixSet, recommendNext, type MixSetItem, type RecSignals, type RecTrack, type TrackFeatures, type WaveMood } from '@automix/core';
import type { Services } from '../app.ts';
import { q } from '../db.ts';
import type { TrackRow } from '../library.ts';
import { audioProviderOf, type AudioProvider, type PublicSource, type PublicTrack } from '../public/provider.ts';

/**
 * MCP tool implementations. Everything here is stateless: each call reads the
 * current database/library state and asks the open web client to act through the
 * same event lane the LAN remote uses. No browser? The tools still return data,
 * queue commands are simply not performed.
 */

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
}

export interface McpToolOptions {
  /** Budget for one online search; the tool never waits for a source much longer. */
  onlineTimeoutMs?: number;
  now?: number;
}

export type ToolOutcome =
  | { kind: 'ok'; value: unknown }
  | { kind: 'error'; message: string }
  | { kind: 'invalid'; message: string };

const MAX_ARRAY = 100;
const MAX_ID = 160;
const MAX_QUERY = 200;
const PUBLIC_SOURCES: readonly PublicSource[] = ['ytmusic', 'youtube', 'soundcloud'];
const DEFAULT_SET_MINUTES = 60;

/** A result shape shared by library and public-source hits. */
export interface NormalizedTrack {
  trackId?: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  provider: string;
  url?: string;
}

interface OnlineHit extends NormalizedTrack {
  externalId: string;
  audioProvider: AudioProvider;
}

export const TOOLS: McpTool[] = [
  {
    name: 'search',
    title: 'Search music',
    description: 'Search the MORA library and online sources (YouTube Music, YouTube, SoundCloud). Returns normalized tracks; pass trackId to play_track/queue_add.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: MAX_QUERY, description: 'Artist, title or album to search for.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum number of results (default 10).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'now_playing',
    title: 'Now playing',
    description: 'The most recent listening-history entry joined with its track. Null when nothing was played yet.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'play_track',
    title: 'Play a track',
    description: 'Resolve a library track by trackId or by query and ask the open MORA client to start playing it.',
    inputSchema: {
      type: 'object',
      properties: {
        trackId: { type: 'string', minLength: 1, maxLength: MAX_ID, description: 'Library track id.' },
        query: { type: 'string', minLength: 1, maxLength: MAX_QUERY, description: 'Query to resolve when trackId is not given.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'queue_add',
    title: 'Add to queue',
    description: `Append library tracks to the playing queue (up to ${MAX_ARRAY}).`,
    inputSchema: {
      type: 'object',
      properties: {
        trackIds: { type: 'array', items: { type: 'string', minLength: 1, maxLength: MAX_ID }, minItems: 1, maxItems: MAX_ARRAY },
      },
      required: ['trackIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'queue_clear',
    title: 'Clear upcoming queue',
    description: 'Clear everything queued after the current track.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { destructiveHint: true },
  },
  {
    name: 'pause',
    title: 'Pause',
    description: 'Pause playback in the open MORA client.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'resume',
    title: 'Resume',
    description: 'Resume playback in the open MORA client.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'next',
    title: 'Next track',
    description: 'Skip to the next track.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'build_set',
    title: 'Build a set',
    description:
      'Compose a set from the analyzed library for a mood (calm, normal, energetic), ordered with the AutoMix set builder, then queue it. Returns the selected tracks and total minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        mood: { type: 'string', enum: ['calm', 'normal', 'energetic'] },
        durationMin: { type: 'integer', minimum: 10, maximum: 480, description: `Target length in minutes (default ${DEFAULT_SET_MINUTES}).` },
        seedTrackId: { type: 'string', minLength: 1, maxLength: MAX_ID, description: 'Optional track to start the set with.' },
      },
      required: ['mood'],
      additionalProperties: false,
    },
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function onlyKeys(args: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const key of Object.keys(args)) if (!allowed.includes(key)) return `Unexpected argument: ${key}`;
  return null;
}

function invalid(message: string): ToolOutcome {
  return { kind: 'invalid', message };
}

function toolError(message: string): ToolOutcome {
  return { kind: 'error', message };
}

function optionalString(args: Record<string, unknown>, key: string, max: number): { ok: true; value: string | undefined } | { ok: false; message: string } {
  const raw = args[key];
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, message: `${key} must be a string` };
  const value = raw.trim();
  if (!value || value.length > max) return { ok: false, message: `${key} must contain 1..${max} characters` };
  return { ok: true, value };
}

function idList(args: Record<string, unknown>): { ok: true; ids: string[] } | { ok: false; message: string } {
  const raw = args.trackIds;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_ARRAY) return { ok: false, message: `trackIds must be an array of 1..${MAX_ARRAY} ids` };
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item.trim().length > MAX_ID) return { ok: false, message: 'trackIds must contain non-empty strings' };
    const id = item.trim();
    if (!ids.includes(id)) ids.push(id);
  }
  return { ok: true, ids };
}

/** The web client (and the desktop shell) consume this same event lane. */
async function remote(s: Services, command: string, value?: unknown): Promise<void> {
  try {
    await s.onRemoteCommand?.(command, value);
  } catch {
    // The desktop command dispatcher may not know UI-only commands; the SSE event below still reaches the client.
  }
  s.events.emit({ type: 'remote', command, value });
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/ё/g, 'е');
}

/** Local library matches, best first. Reads the library once per call. */
export function searchLibrary(s: Services, query: string, limit: number): TrackRow[] {
  const tokens = normalizeText(query).split(/\s+/).filter(Boolean).slice(0, 8);
  const whole = normalizeText(query);
  if (!tokens.length) return [];
  const scored: { row: TrackRow; score: number }[] = [];
  for (const row of s.lib.all()) {
    if (row.status === 'missing' || row.status === 'error') continue;
    const title = normalizeText(row.title);
    const artist = normalizeText(row.artist);
    const album = normalizeText(row.album);
    let score = 0;
    let hits = 0;
    for (const token of tokens) {
      if (title.includes(token)) { score += 8; hits++; }
      else if (artist.includes(token)) { score += 5; hits++; }
      else if (album.includes(token)) { score += 2; hits++; }
    }
    if (hits < tokens.length) continue;
    if (title === whole) score += 25;
    else if (title.startsWith(whole)) score += 12;
    else if (`${title} ${artist}`.includes(whole)) score += 6;
    if (row.saved !== 0) score += 2;
    score += Math.min(4, (Number(row.play_count) || 0) / 10);
    scored.push({ row, score });
  }
  scored.sort((a, b) => b.score - a.score || b.row.added_at - a.row.added_at);
  return scored.slice(0, limit).map((x) => x.row);
}

function libraryHit(row: TrackRow): NormalizedTrack {
  return { trackId: row.id, title: row.title, artist: row.artist, album: row.album, duration: row.duration, provider: row.provider };
}

function onlineHit(item: PublicTrack, source: PublicSource, known: Map<string, string>): OnlineHit {
  const trackId = known.get(item.externalId);
  return {
    ...(trackId ? { trackId } : {}),
    title: item.title,
    artist: item.artist,
    album: item.album,
    duration: item.duration,
    provider: source,
    ...(item.pageUrl ? { url: item.pageUrl } : {}),
    externalId: item.externalId,
    audioProvider: audioProviderOf(source),
  };
}

async function searchOnline(s: Services, query: string, limit: number, timeoutMs: number): Promise<OnlineHit[]> {
  const jobs = PUBLIC_SOURCES.map(async (source) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const work = (async () => {
        const items = await s.publicMusic.search(source, query, AbortSignal.timeout(timeoutMs));
        const known = s.publicMusic.known?.(audioProviderOf(source), items.map((i) => i.externalId)) ?? new Map<string, string>();
        return items.slice(0, limit).map((item) => onlineHit(item, source, known));
      })();
      const timed = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
      return (await Promise.race([work, timed])) ?? [];
    } catch {
      return [] as OnlineHit[];
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
  const settled = await Promise.all(jobs);
  return settled.flat();
}

function normalized(hit: OnlineHit | NormalizedTrack): NormalizedTrack {
  return {
    ...(hit.trackId ? { trackId: hit.trackId } : {}),
    title: hit.title,
    artist: hit.artist,
    album: hit.album,
    duration: hit.duration,
    provider: hit.provider,
    ...(hit.url ? { url: hit.url } : {}),
  };
}

async function resolvePlayable(s: Services, args: Record<string, unknown>, timeoutMs: number): Promise<{ trackId: string; title: string; artist: string } | { error: string }> {
  const requestedId = optionalString(args, 'trackId', MAX_ID);
  if (!requestedId.ok) return { error: requestedId.message };
  const query = optionalString(args, 'query', MAX_QUERY);
  if (!query.ok) return { error: query.message };
  if (requestedId.value === undefined && query.value === undefined) return { error: 'Give trackId or query' };
  if (requestedId.value !== undefined) {
    const track = s.lib.get(requestedId.value);
    if (!track) return { error: 'Track not found in the library' };
    if (track.status === 'missing') return { error: 'Track file is missing' };
    return { trackId: track.id, title: track.title, artist: track.artist };
  }
  const local = searchLibrary(s, query.value!, 1)[0];
  if (local) return { trackId: local.id, title: local.title, artist: local.artist };
  const online = await searchOnline(s, query.value!, 1, timeoutMs);
  const hit = online.find((x) => !!x.title);
  if (!hit) return { error: 'Nothing found for that query' };
  if (hit.trackId) return { trackId: hit.trackId, title: hit.title, artist: hit.artist };
  try {
    const trackId = await s.publicMusic.prepareProgressive(hit.audioProvider, hit.externalId);
    return { trackId, title: hit.title, artist: hit.artist };
  } catch (error) {
    return { error: `Could not prepare the online track: ${(error as Error).message}` };
  }
}

interface BuildCandidate {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  genre: string;
  duration: number;
  provider: string;
  playCount: number;
  lastPlayedAt: number | null;
  bpm: number | null;
  camelot: string | null;
  energy: number | null;
  features: TrackFeatures | null;
}

/**
 * Candidate pool from stored analysis summaries (the same lightweight records the
 * wave recommender reads) so a large library never parses full analysis blobs.
 */
function buildCandidates(s: Services): BuildCandidate[] {
  const rows = q(
    s.db,
    `SELECT t.id AS id, t.title AS title, t.artist AS artist, t.album AS album, t.genre AS genre, t.duration AS duration,
            t.provider AS provider, t.play_count AS playCount, t.last_played_at AS lastPlayedAt, a.summary AS summary
     FROM tracks t
     JOIN analysis a ON a.content_hash = t.content_hash AND a.version = ? AND a.status = 'done'
     WHERE t.status = 'ok' AND t.duration > 0 AND a.summary IS NOT NULL
     ORDER BY t.added_at DESC
     LIMIT 5000`,
  ).all(ANALYZER_VERSION) as {
    id: string;
    title: string;
    artist: string;
    album: string;
    genre: string;
    duration: number;
    provider: string;
    playCount: number;
    lastPlayedAt: number | null;
    summary: string;
  }[];
  const out: BuildCandidate[] = [];
  for (const row of rows) {
    if (s.lib.mixingPolicy?.get(row.provider) === false) continue;
    let summary: Record<string, unknown>;
    try {
      summary = JSON.parse(row.summary || '{}') as Record<string, unknown>;
    } catch {
      continue;
    }
    const rawFeatures = summary.features;
    const features = isPlainObject(rawFeatures) && typeof rawFeatures.energy === 'number' ? (rawFeatures as unknown as TrackFeatures) : null;
    out.push({
      trackId: row.id,
      title: row.title,
      artist: row.artist,
      album: row.album,
      genre: row.genre,
      duration: row.duration,
      provider: row.provider,
      playCount: Number(row.playCount) || 0,
      lastPlayedAt: row.lastPlayedAt,
      bpm: typeof summary.bpm === 'number' && summary.bpm > 0 ? summary.bpm : null,
      camelot: typeof summary.camelot === 'string' && summary.camelot ? summary.camelot : null,
      energy: typeof summary.energy === 'number' ? Math.max(0, Math.min(1, summary.energy)) : null,
      features,
    });
  }
  return out;
}

function recTrack(candidate: BuildCandidate): RecTrack {
  return {
    id: candidate.trackId,
    artist: candidate.artist,
    album: candidate.album,
    genre: candidate.genre,
    features: candidate.features,
    bpm: candidate.bpm,
    camelot: candidate.camelot,
    playCount: candidate.playCount,
    lastPlayedAt: candidate.lastPlayedAt,
    available: true,
  };
}

function listenSignals(s: Services, now: number): RecSignals {
  const reactions = q(s.db, 'SELECT track_id, value FROM reactions').all() as { track_id: string; value: number }[];
  const likes = new Set(reactions.filter((r) => r.value > 0).map((r) => r.track_id));
  const dislikes = new Set(reactions.filter((r) => r.value < 0).map((r) => r.track_id));
  const plays = (
    q(s.db, 'SELECT track_id, started_at, played_ms, duration_ms, end_reason FROM plays ORDER BY id DESC LIMIT 800').all() as {
      track_id: string;
      started_at: number;
      played_ms: number;
      duration_ms: number | null;
      end_reason: string | null;
    }[]
  ).map((p) => ({
    trackId: p.track_id,
    at: p.started_at,
    playedSeconds: p.played_ms / 1000,
    playedRatio: p.duration_ms ? Math.min(1, p.played_ms / p.duration_ms) : 0,
    skipped: p.end_reason === 'skip',
  }));
  return { likes, dislikes, plays, now };
}

async function buildSet(s: Services, args: Record<string, unknown>, opts: McpToolOptions): Promise<ToolOutcome> {
  const badKey = onlyKeys(args, ['mood', 'durationMin', 'seedTrackId']);
  if (badKey) return invalid(badKey);
  const mood = args.mood;
  if (mood !== 'calm' && mood !== 'normal' && mood !== 'energetic') return invalid('mood must be one of: calm, normal, energetic');
  let durationMin = DEFAULT_SET_MINUTES;
  if (args.durationMin !== undefined) {
    if (typeof args.durationMin !== 'number' || !Number.isInteger(args.durationMin) || args.durationMin < 10 || args.durationMin > 480) {
      return invalid('durationMin must be an integer between 10 and 480');
    }
    durationMin = args.durationMin;
  }
  const seed = optionalString(args, 'seedTrackId', MAX_ID);
  if (!seed.ok) return invalid(seed.message);

  const candidates = buildCandidates(s);
  if (!candidates.length) return toolError('No analyzed tracks in the library yet. Run analysis first.');
  const byId = new Map(candidates.map((c) => [c.trackId, c]));

  let seedCandidate: BuildCandidate | undefined;
  if (seed.value !== undefined) {
    seedCandidate = byId.get(seed.value);
    if (!seedCandidate) return toolError('seedTrackId was not found among analyzed, playable library tracks');
  }

  // Bound the recommender input for very large libraries, keeping the seed and mood-nearest tracks.
  const wantedEnergy = mood === 'calm' ? 0.3 : mood === 'energetic' ? 0.78 : 0.55;
  let pool = candidates;
  if (pool.length > 600) {
    pool = [...pool].sort((a, b) => {
      if (a.trackId === seed.value) return -1;
      if (b.trackId === seed.value) return 1;
      return Math.abs((a.energy ?? 0.55) - wantedEnergy) - Math.abs((b.energy ?? 0.55) - wantedEnergy);
    }).slice(0, 600);
  }

  const targetMs = durationMin * 60_000;
  const averageMs = Math.max(60_000, (pool.reduce((sum, c) => sum + c.duration, 0) / pool.length) * 1000);
  const wanted = Math.max(3, Math.min(MAX_ARRAY, Math.ceil(targetMs / averageMs) + 4));
  const picks = recommendNext(
    pool.map(recTrack),
    listenSignals(s, opts.now ?? Date.now()),
    {
      currentId: seedCandidate?.trackId ?? null,
      session: seedCandidate ? [seedCandidate.trackId] : [],
      mood: mood as WaveMood,
      diversity: 'balanced',
    },
    Math.min(pool.length, wanted),
  );
  const picked: BuildCandidate[] = [];
  if (seedCandidate) picked.push(seedCandidate);
  for (const pick of picks) {
    const candidate = byId.get(pick.id);
    if (candidate && !picked.includes(candidate)) picked.push(candidate);
  }
  // The duration target may need more tracks than the recommender returned (small libraries / early stop).
  for (const candidate of pool) {
    if (picked.length >= MAX_ARRAY) break;
    if (!picked.includes(candidate)) picked.push(candidate);
  }

  const mode = mood === 'calm' ? 'smooth' : mood === 'energetic' ? 'build' : 'arc';
  const items: (MixSetItem & { trackId: string })[] = picked.map((candidate, index) => ({
    entryId: index,
    trackId: candidate.trackId,
    artist: candidate.artist,
    bpm: candidate.bpm,
    camelot: candidate.camelot ?? undefined,
    energy: candidate.energy ?? undefined,
    mixingAllowed: true,
  }));
  const ordered = orderMixSet(items, mode);
  const selected: BuildCandidate[] = [];
  let totalMs = 0;
  for (const item of ordered) {
    const candidate = byId.get(item.trackId);
    if (!candidate) continue;
    const ms = Math.round(candidate.duration * 1000);
    if (ms <= 0) continue;
    if (selected.length && totalMs + ms > targetMs) break;
    selected.push(candidate);
    totalMs += ms;
    if (totalMs >= targetMs) break;
  }
  if (!selected.length) return toolError('Could not compose a set from the analyzed library');

  const trackIds = selected.map((c) => c.trackId);
  await remote(s, 'queue-add', { trackIds });
  return {
    kind: 'ok',
    value: {
      mood,
      requestedMinutes: durationMin,
      totalMinutes: Math.round((totalMs / 60_000) * 10) / 10,
      queued: true,
      tracks: selected.map((c) => ({
        trackId: c.trackId,
        title: c.title,
        artist: c.artist,
        album: c.album,
        duration: c.duration,
        bpm: c.bpm,
        camelot: c.camelot,
        energy: c.energy,
      })),
    },
  };
}

export async function callTool(name: string, args: Record<string, unknown>, s: Services, opts: McpToolOptions = {}): Promise<ToolOutcome> {
  const timeoutMs = Math.max(500, Math.min(10_000, opts.onlineTimeoutMs ?? 4000));
  switch (name) {
    case 'search': {
      const badKey = onlyKeys(args, ['query', 'limit']);
      if (badKey) return invalid(badKey);
      const query = optionalString(args, 'query', MAX_QUERY);
      if (!query.ok) return invalid(query.message);
      if (query.value === undefined) return invalid('query is required');
      let limit = 10;
      if (args.limit !== undefined) {
        if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50) return invalid('limit must be an integer between 1 and 50');
        limit = args.limit;
      }
      const libraryRows = searchLibrary(s, query.value, limit);
      const online = await searchOnline(s, query.value, limit, timeoutMs);
      const results: NormalizedTrack[] = [];
      for (const row of libraryRows) { if (results.length >= limit) break; results.push(libraryHit(row)); }
      for (const hit of online) { if (results.length >= limit) break; results.push(normalized(hit)); }
      return { kind: 'ok', value: { query: query.value, results } };
    }
    case 'now_playing': {
      const badKey = onlyKeys(args, []);
      if (badKey) return invalid(badKey);
      const row = q(
        s.db,
        `SELECT p.track_id AS trackId, p.started_at AS startedAt, p.ended_at AS endedAt, p.played_ms AS playedMs,
                p.end_reason AS endReason, t.title AS title, t.artist AS artist, t.album AS album, t.duration AS duration
         FROM plays p JOIN tracks t ON t.id = p.track_id
         ORDER BY p.id DESC LIMIT 1`,
      ).get() as
        | { trackId: string; startedAt: number; endedAt: number | null; playedMs: number; endReason: string | null; title: string; artist: string; album: string; duration: number }
        | undefined;
      if (!row) return { kind: 'ok', value: { track: null } };
      return {
        kind: 'ok',
        value: {
          track: {
            trackId: row.trackId,
            title: row.title,
            artist: row.artist,
            album: row.album,
            duration: row.duration,
            startedAt: row.startedAt,
            playedMs: row.playedMs,
            endReason: row.endReason,
            playing: row.endedAt === null,
          },
        },
      };
    }
    case 'play_track': {
      const badKey = onlyKeys(args, ['trackId', 'query']);
      if (badKey) return invalid(badKey);
      const resolved = await resolvePlayable(s, args, timeoutMs);
      if ('error' in resolved) return toolError(resolved.error);
      await remote(s, 'play-track', { trackIds: [resolved.trackId] });
      return { kind: 'ok', value: { trackId: resolved.trackId, title: resolved.title, artist: resolved.artist, command: 'play-track' } };
    }
    case 'queue_add': {
      const badKey = onlyKeys(args, ['trackIds']);
      if (badKey) return invalid(badKey);
      const parsed = idList(args);
      if (!parsed.ok) return invalid(parsed.message);
      const trackIds = parsed.ids.filter((id) => {
        const track = s.lib.get(id);
        return !!track && track.status !== 'missing';
      });
      if (!trackIds.length) return toolError('None of the given tracks exist in the library');
      await remote(s, 'queue-add', { trackIds });
      return { kind: 'ok', value: { added: trackIds.length, trackIds } };
    }
    case 'queue_clear':
    case 'pause':
    case 'resume':
    case 'next': {
      const badKey = onlyKeys(args, []);
      if (badKey) return invalid(badKey);
      // "resume" reuses the existing remote command name the clients already handle.
      const command = name === 'queue_clear' ? 'queue-clear' : name === 'resume' ? 'play' : name;
      await remote(s, command);
      return { kind: 'ok', value: { command, ok: true } };
    }
    case 'build_set':
      return buildSet(s, args, opts);
    default:
      return invalid(`Unknown tool: ${name}`);
  }
}
