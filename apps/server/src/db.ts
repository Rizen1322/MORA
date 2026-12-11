import { DatabaseSync, type StatementSync } from 'node:sqlite';
import path from 'node:path';

/** Connection pragmas; they must run outside a transaction. */
const PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`;

/**
 * v1: the schema of the first release. `CREATE ... IF NOT EXISTS` keeps it a safe
 * baseline for databases created by a build that did not track a schema version.
 */
const BASELINE = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS tracks (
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
CREATE INDEX IF NOT EXISTS idx_tracks_hash ON tracks(content_hash);
CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);

CREATE TABLE IF NOT EXISTS track_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT,
  external_id TEXT,
  meta TEXT NOT NULL DEFAULT '{}',
  size INTEGER,
  mtime INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sources_track ON track_sources(track_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_unique ON track_sources(provider, kind, IFNULL(path, ''), IFNULL(external_id, ''));
-- idx_sources_unique stops at (provider, kind) for external_id = ?: IFNULL(path) comes first and IFNULL(external_id) is an expression
CREATE INDEX IF NOT EXISTS idx_sources_external ON track_sources(provider, kind, external_id);

CREATE TABLE IF NOT EXISTS analysis (
  content_hash TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT,
  summary TEXT,
  error TEXT,
  elapsed_ms INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (content_hash, version)
);

CREATE TABLE IF NOT EXISTS reactions (
  track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  value INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS yandex_reaction_sync (
  external_id TEXT PRIMARY KEY,
  track_id TEXT REFERENCES tracks(id) ON DELETE SET NULL,
  value INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  account_key TEXT,
  account_uid TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plays (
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
CREATE INDEX IF NOT EXISTS idx_plays_started ON plays(started_at);

CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS smart_playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rules TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pl_tracks ON playlist_tracks(playlist_id, position);

CREATE TABLE IF NOT EXISTS yandex_playlist_sources (
  playlist_id TEXT PRIMARY KEY NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  owner TEXT,
  kind TEXT NOT NULL,
  keep_unavailable INTEGER NOT NULL,
  entry_ids TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transition_recipes (
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  from_entry INTEGER NOT NULL REFERENCES playlist_tracks(id) ON DELETE CASCADE,
  to_entry INTEGER NOT NULL REFERENCES playlist_tracks(id) ON DELETE CASCADE,
  from_hash TEXT NOT NULL,
  to_hash TEXT NOT NULL,
  recipe TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, from_entry, to_entry)
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS transition_cache (
  key TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  from_hash TEXT NOT NULL,
  to_hash TEXT NOT NULL,
  plan TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tc_plan ON transition_cache(plan_id);

CREATE TABLE IF NOT EXISTS transition_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id TEXT NOT NULL,
  from_track TEXT,
  to_track TEXT,
  method TEXT,
  executed_at INTEGER NOT NULL,
  outcome TEXT NOT NULL DEFAULT '{}',
  plan TEXT NOT NULL,
  rating TEXT,
  rating_reason TEXT,
  rated_at INTEGER
);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  config TEXT NOT NULL DEFAULT '{}',
  secret TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- A logical track (likes, playlists, history) may play another recording chosen
-- by the listener. Analysis, stems and PCM follow the asset's content hash.
CREATE TABLE IF NOT EXISTS track_bindings (
  track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  chosen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_track_bindings_asset ON track_bindings(asset_id);

CREATE TABLE IF NOT EXISTS watch_folders (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_scan_at INTEGER,
  added_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
`;

export type Db = DatabaseSync;

interface Migration {
  version: number;
  name: string;
  up(db: Db): void;
}

function hasColumn(db: Db, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
}

/** Forward-only migrations, applied in order and tracked by PRAGMA user_version. */
const MIGRATIONS: Migration[] = [
  { version: 1, name: 'baseline schema', up: (db) => db.exec(BASELINE) },
  {
    version: 2,
    name: 'listener ratings, saved and pinned',
    up: (db) => {
      // A database created by an older build may already have some of these columns
      // from the former ad-hoc ALTERs, so add only the missing ones.
      const additive: [table: string, column: string, definition: string][] = [
        ['transition_log', 'rating', 'TEXT'],
        ['transition_log', 'rating_reason', 'TEXT'],
        ['transition_log', 'rated_at', 'INTEGER'],
        // saved = the listener added it to the collection; 0 = a technical row created to play a search result.
        // pinned = an explicit offline download, never removed by cache eviction.
        ['tracks', 'saved', 'INTEGER NOT NULL DEFAULT 1'],
        ['tracks', 'pinned', 'INTEGER NOT NULL DEFAULT 0'],
      ];
      for (const [table, column, definition] of additive)
        if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    },
  },
  {
    version: 3,
    name: 'LAN playlist deletions',
    up: (db) => db.exec('CREATE TABLE IF NOT EXISTS playlist_deletions (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL)'),
  },
  {
    version: 4,
    name: 'linked audio path lookups',
    up: (db) => db.exec("CREATE INDEX IF NOT EXISTS idx_sources_linked_path ON track_sources(path) WHERE kind = 'linked'"),
  },
  {
    version: 5,
    name: 'native library revisions',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS native_library_revisions (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tracks INTEGER NOT NULL DEFAULT 0,
        playlists INTEGER NOT NULL DEFAULT 0,
        history INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO native_library_revisions(id) VALUES (1);`);
      // These revisions commit with the corresponding rows, including imports and foreign-key cascades.
      const inputs = [
        ['tracks', 'tracks', 'id title artist album album_artist track_no year genre duration cover_id provider status added_at play_count last_played_at saved pinned'],
        ['track_sources', 'tracks', 'id track_id provider kind external_id meta'],
        ['track_bindings', 'tracks', 'track_id asset_id'],
        ['reactions', 'tracks', 'track_id value updated_at'],
        ['playlists', 'playlists', 'id name created_at updated_at'],
        ['playlist_tracks', 'playlists', 'id playlist_id track_id position'],
        ['plays', 'history', 'id track_id started_at played_ms end_reason'],
      ];
      for (const [table, revision, fields] of inputs) {
        const columns = fields.split(' ');
        for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
          const update = operation === 'UPDATE';
          db.exec(`CREATE TRIGGER IF NOT EXISTS native_library_${table}_${operation.toLowerCase()}
            AFTER ${operation}${update ? ` OF ${columns.join(', ')}` : ''} ON ${table}
            ${update ? `WHEN ${columns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')}` : ''}
            BEGIN UPDATE native_library_revisions SET ${revision} = ${revision} + 1 WHERE id = 1; END;`);
        }
      }
    },
  },
  {
    version: 6,
    name: 'Spotify playlist references',
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS spotify_playlist_tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
      track_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_spotify_playlist_tracks ON spotify_playlist_tracks(playlist_id, id);`),
  },
];

/** Applies every pending migration; each migration, its version bump and meta.schema commit atomically. */
function migrate(db: Db): void {
  const applied = (db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined)?.user_version ?? 0;
  const fresh = applied === 0 && !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
  for (const migration of MIGRATIONS) {
    if (migration.version <= applied) continue;
    tx(db, () => {
      migration.up(db);
      if (fresh && migration.version === 1) kvSet(db, 'desktopOnboardingPending', true);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      // meta.schema predates PRAGMA user_version; keep it in sync for older readers.
      db.prepare("INSERT INTO meta(key, value) VALUES ('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(migration.version));
    });
  }
}

export function openDb(dataDir: string): Db {
  const db = new DatabaseSync(path.join(dataDir, 'automix.sqlite'));
  db.exec(PRAGMAS);
  migrate(db);
  return db;
}

/** Tiny statement cache so hot queries are prepared once. */
const cache = new WeakMap<Db, Map<string, StatementSync>>();
export function q(db: Db, sql: string): StatementSync {
  let m = cache.get(db);
  if (!m) {
    m = new Map();
    cache.set(db, m);
  }
  let s = m.get(sql);
  if (!s) {
    s = db.prepare(sql);
    m.set(sql, s);
  }
  return s;
}

export function tx<T>(db: Db, fn: () => T): T {
  // Nested calls join the outer transaction (SQLite has no nested BEGIN).
  if ((db as Db & { isTransaction?: boolean }).isTransaction) return fn();
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function kvGet<T>(db: Db, key: string, fallback: T): T {
  const row = q(db, 'SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function kvSet(db: Db, key: string, value: unknown): void {
  q(db, 'INSERT INTO kv(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(
    key,
    JSON.stringify(value),
    Date.now(),
  );
}
