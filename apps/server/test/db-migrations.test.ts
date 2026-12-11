import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { kvGet, kvSet, openDb } from '../src/db.ts';

const LATEST_VERSION = 6;

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-migrate-'));
  dirs.push(dir);
  return dir;
}
afterAll(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

const userVersion = (db: DatabaseSync): number => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const columns = (db: DatabaseSync, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
const tables = (db: DatabaseSync): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

/** The schema as the pre-migrations code created it, without the two later additive columns. */
const LEGACY_SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE tracks (
  id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  album TEXT NOT NULL DEFAULT '',
  album_artist TEXT NOT NULL DEFAULT '',
  track_no INTEGER,
  disc_no INTEGER,
  year INTEGER,
  genre TEXT NOT NULL DEFAULT '',
  duration REAL NOT NULL DEFAULT 0,
  sample_rate INTEGER,
  channels INTEGER,
  codec TEXT,
  bitrate INTEGER,
  size INTEGER,
  cover_id TEXT,
  provider TEXT NOT NULL DEFAULT 'local',
  status TEXT NOT NULL DEFAULT 'ok',
  error TEXT,
  added_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  play_count INTEGER NOT NULL DEFAULT 0,
  skip_count INTEGER NOT NULL DEFAULT 0,
  last_played_at INTEGER
);
CREATE TABLE transition_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id TEXT NOT NULL,
  from_track TEXT,
  to_track TEXT,
  method TEXT,
  executed_at INTEGER NOT NULL,
  outcome TEXT NOT NULL DEFAULT '{}',
  plan TEXT NOT NULL
);
CREATE TABLE plays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  context TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  played_ms INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  end_reason TEXT,
  transition_id TEXT
);
`;

function makeLegacyDb(dir: string): void {
  const legacy = new DatabaseSync(path.join(dir, 'automix.sqlite'));
  legacy.exec(LEGACY_SCHEMA);
  legacy.prepare("INSERT INTO meta(key, value) VALUES ('schema', '1')").run();
  legacy.prepare("INSERT INTO tracks(id, content_hash, title, added_at, updated_at) VALUES ('t1', 'hash1', 'Сохранился', 10, 20)").run();
  legacy.prepare("INSERT INTO transition_log(plan_id, executed_at, plan) VALUES ('plan1', 30, '{}')").run();
  legacy.prepare("INSERT INTO plays(track_id, started_at) VALUES ('t1', 40)").run();
  legacy.close();
}

describe('versioned SQLite migrations', () => {
  it('creates the full schema at the latest version in a fresh directory', () => {
    const db = openDb(tempDir());
    try {
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(kvGet(db, 'desktopOnboardingPending', false)).toBe(true);
      expect(tables(db)).toEqual([
        'analysis', 'kv', 'meta', 'native_library_revisions', 'playlist_deletions', 'playlist_tracks', 'playlists', 'plays', 'providers', 'reactions',
        'smart_playlists', 'spotify_playlist_tracks', 'track_bindings', 'track_sources', 'tracks', 'transition_cache',
        'transition_log', 'transition_recipes', 'watch_folders', 'yandex_playlist_sources', 'yandex_reaction_sync',
      ]);
      expect(columns(db, 'tracks')).toEqual(expect.arrayContaining(['saved', 'pinned']));
      expect(columns(db, 'transition_log')).toEqual(expect.arrayContaining(['rating', 'rating_reason', 'rated_at']));
      expect(db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()).toMatchObject({ value: String(LATEST_VERSION) });
    } finally {
      db.close();
    }
  });

  it('upgrades a database created by the old schema and keeps its rows', () => {
    const dir = tempDir();
    makeLegacyDb(dir);

    const db = openDb(dir);
    try {
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(kvGet(db, 'desktopOnboardingPending', false)).toBe(false);
      expect(columns(db, 'tracks')).toEqual(expect.arrayContaining(['saved', 'pinned']));
      expect(columns(db, 'transition_log')).toEqual(expect.arrayContaining(['rating', 'rating_reason', 'rated_at']));
      expect(db.prepare('SELECT id, content_hash, title FROM tracks').all()).toEqual([{ id: 't1', content_hash: 'hash1', title: 'Сохранился' }]);
      // Existing rows get the same defaults the old ad-hoc ALTERs gave them.
      expect(db.prepare('SELECT saved, pinned FROM tracks WHERE id = ?').get('t1')).toMatchObject({ saved: 1, pinned: 0 });
      expect(db.prepare('SELECT plan_id, rating FROM transition_log').get()).toMatchObject({ plan_id: 'plan1', rating: null });
      expect(db.prepare('SELECT COUNT(*) AS n FROM plays').get()).toMatchObject({ n: 1 });
      expect(db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()).toMatchObject({ value: String(LATEST_VERSION) });
    } finally {
      db.close();
    }
  });

  it('is a no-op when an up-to-date database is opened again', () => {
    const dir = tempDir();
    const first = openDb(dir);
    first.prepare("INSERT INTO tracks(id, content_hash, title, added_at, updated_at) VALUES ('t2', 'hash2', 'На месте', 1, 2)").run();
    kvSet(first, 'desktopOnboardingPending', false);
    const before = { version: userVersion(first), tables: tables(first), trackColumns: columns(first, 'tracks') };
    first.close();

    const second = openDb(dir);
    try {
      expect(userVersion(second)).toBe(before.version);
      expect(kvGet(second, 'desktopOnboardingPending', true)).toBe(false);
      expect(tables(second)).toEqual(before.tables);
      expect(columns(second, 'tracks')).toEqual(before.trackColumns);
      expect(second.prepare('SELECT title FROM tracks WHERE id = ?').get('t2')).toMatchObject({ title: 'На месте' });
    } finally {
      second.close();
    }
  });

  it('indexes linked paths in an existing version 3 library', () => {
    const dir = tempDir();
    const previous = openDb(dir);
    try {
      previous.exec(`DROP INDEX idx_sources_linked_path;
        PRAGMA user_version = 3;
        UPDATE meta SET value = '3' WHERE key = 'schema';
        INSERT INTO tracks(id, content_hash, title, added_at, updated_at) VALUES ('t1', 'h1', 'Track', 1, 1);
        INSERT INTO track_sources(track_id, provider, kind, path) VALUES ('t1', 'local', 'linked', 'track.mp3');`);
    } finally {
      previous.close();
    }

    const db = openDb(dir);
    try {
      const lookup = "SELECT 1 FROM track_sources WHERE kind = 'linked' AND path = ?";
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(db.prepare(lookup).get('track.mp3')).toBeDefined();
      expect(db.prepare(lookup).get('missing.mp3')).toBeUndefined();
      expect(db.prepare(`EXPLAIN QUERY PLAN ${lookup}`).get('track.mp3')).toMatchObject({
        detail: expect.stringContaining('idx_sources_linked_path'),
      });
    } finally {
      db.close();
    }
  });

  it('opens a pre-migrations database that already has the additive columns', () => {
    const dir = tempDir();
    const legacy = new DatabaseSync(path.join(dir, 'automix.sqlite'));
    legacy.exec(LEGACY_SCHEMA);
    // What the old ad-hoc ALTERs already produced before versioning existed.
    legacy.exec(`ALTER TABLE transition_log ADD COLUMN rating TEXT;
      ALTER TABLE transition_log ADD COLUMN rating_reason TEXT;
      ALTER TABLE transition_log ADD COLUMN rated_at INTEGER;
      ALTER TABLE tracks ADD COLUMN saved INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE tracks ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;`);
    legacy.prepare("INSERT INTO tracks(id, content_hash, title, added_at, updated_at) VALUES ('t3', 'hash3', 'Уже был', 1, 2)").run();
    legacy.close();

    const db = openDb(dir);
    try {
      expect(userVersion(db)).toBe(LATEST_VERSION);
      expect(columns(db, 'tracks')).toEqual(expect.arrayContaining(['saved', 'pinned']));
      expect(columns(db, 'transition_log')).toEqual(expect.arrayContaining(['rating', 'rating_reason', 'rated_at']));
      expect(db.prepare('SELECT saved, title FROM tracks WHERE id = ?').get('t3')).toMatchObject({ saved: 1, title: 'Уже был' });
    } finally {
      db.close();
    }
  });

  it('tracks native library projections without invalidating them on queue writes', () => {
    const dir = tempDir();
    const db = openDb(dir);
    const reader = new DatabaseSync(path.join(dir, 'automix.sqlite'), { readOnly: true });
    const revision = () => reader.prepare('SELECT tracks, playlists, history FROM native_library_revisions WHERE id = 1').get();
    try {
      expect(revision()).toEqual({ tracks: 0, playlists: 0, history: 0 });
      db.exec(`INSERT INTO tracks(id, content_hash, title, added_at, updated_at) VALUES ('t1', 'h1', 'Track', 1, 1);
        INSERT INTO playlists(id, name, created_at, updated_at) VALUES ('p', 'Playlist', 1, 1);
        INSERT INTO playlist_tracks(playlist_id, track_id, position, added_at) VALUES ('p', 't1', 0, 1);`);
      expect(revision()).toEqual({ tracks: 1, playlists: 2, history: 0 });
      kvSet(db, 'queue', { position: 17 });
      db.exec("UPDATE tracks SET updated_at = 2, title = title WHERE id = 't1'");
      expect(revision()).toEqual({ tracks: 1, playlists: 2, history: 0 });

      db.exec("BEGIN; INSERT INTO plays(track_id, started_at) VALUES ('t1', 3)");
      expect(revision()).toEqual({ tracks: 1, playlists: 2, history: 0 });
      db.exec('COMMIT');
      expect(revision()).toEqual({ tracks: 1, playlists: 2, history: 1 });

      db.exec("BEGIN; INSERT INTO reactions(track_id, value, updated_at) VALUES ('t1', 1, 4); ROLLBACK");
      expect(revision()).toEqual({ tracks: 1, playlists: 2, history: 1 });
      db.exec("DELETE FROM tracks WHERE id = 't1'");
      expect(revision()).toEqual({ tracks: 2, playlists: 3, history: 2 });
    } finally { reader.close(); db.close(); }
  });
});
