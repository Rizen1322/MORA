import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_CHECKPOINT_BYTES = 32 * 1024 * 1024;
const MAX_POSITION_BYTES = 64 * 1024;
const number = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const text = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max;

function encode(record, limit = MAX_CHECKPOINT_BYTES) {
  const json = JSON.stringify(record);
  if (Buffer.byteLength(json) > limit) throw Error(limit === MAX_CHECKPOINT_BYTES
    ? 'Контрольная точка воспроизведения превышает 32 МБ' : 'Позиция воспроизведения превышает 64 КБ');
  return json;
}

/** Keep only sound values accepted by the player; never persist native commands or paths. */
export function soundSettings(raw) {
  const result = {};
  if (!raw || typeof raw !== 'object') return result;
  if (number(raw.volume, 0, 1)) result.volume = raw.volume;
  if (number(raw.userVolume, 0, 1)) result.userVolume = raw.userVolume;
  if (typeof raw.muted === 'boolean') result.muted = raw.muted;
  if (number(raw.preDb, -36, 6)) result.preDb = raw.preDb;
  const p = raw.playback;
  if (p && number(p.speed, .8, 1.2) && number(p.semitones, -6, 6)) result.playback = { speed: p.speed, semitones: p.semitones };
  const t = raw.tone;
  if (t && typeof t.enabled === 'boolean' && Array.isArray(t.gains) && t.gains.length === 10 &&
    [...t.gains].every(g => number(g, -12, 12)) && number(t.preampDb, -12, 6) &&
    typeof t.autoHeadroom === 'boolean' && number(t.balance, -1, 1) && typeof t.mono === 'boolean' &&
    (t.reverbMix === undefined || number(t.reverbMix, 0, .35))) {
    result.tone = { enabled: t.enabled, gains: [...t.gains], preampDb: t.preampDb, autoHeadroom: t.autoHeadroom,
      balance: t.balance, mono: t.mono, ...(t.reverbMix === undefined ? {} : { reverbMix: t.reverbMix }) };
  }
  return result;
}

/** The slider survives transient fades and mute; native playback still receives effective volume. */
export function audioPreferences(raw) {
  const { userVolume, ...settings } = soundSettings(raw);
  return { ...settings, ...(userVolume === undefined ? {} : { volume: userVolume }) };
}

export function audioOutputSettings(raw) {
  const settings = audioPreferences(raw);
  return { ...settings, ...(settings.volume === undefined ? {} : { userVolume: settings.volume }),
    ...(settings.muted ? { volume: 0 } : {}) };
}

function queueEntries(entries) {
  if (!Array.isArray(entries) || entries.length > 10000) return null;
  const queue = [];
  for (const entry of entries) {
    if (!entry || !text(entry.trackId) || !text(entry.entryId)) return null;
    const item = { trackId: entry.trackId, entryId: entry.entryId };
    if (['user', 'wave', 'context', 'yandex'].includes(entry.origin)) item.origin = entry.origin;
    if (text(entry.sourcePlaylistId, 4096)) item.sourcePlaylistId = entry.sourcePlaylistId;
    if (Number.isSafeInteger(entry.playlistEntryId) && entry.playlistEntryId >= 0) item.playlistEntryId = entry.playlistEntryId;
    for (const key of ['yandexId', 'yandexSessionId', 'yandexBatchId']) {
      if (text(entry[key], 4096) || (key === 'yandexBatchId' && entry[key] === null)) item[key] = entry[key];
    }
    if (text(entry.albumFrom)) item.albumFrom = entry.albumFrom;
    if (text(entry.fromEntryId)) item.fromEntryId = entry.fromEntryId;
    const c = entry.transitionContext;
    if (c && text(c.playlistId) && Number.isSafeInteger(c.fromItemId) && c.fromItemId >= 0 && Number.isSafeInteger(c.toItemId) && c.toItemId >= 0)
      item.transitionContext = { playlistId: c.playlistId, fromItemId: c.fromItemId, toItemId: c.toItemId };
    queue.push(item);
  }
  return queue;
}

function recoveryPosition(raw, queueLength) {
  if (!raw || !Number.isSafeInteger(raw.index) || raw.index < 0 || raw.index >= queueLength ||
    !number(raw.position, 0, 365 * 86400) || typeof raw.device !== 'string' || raw.device.length > 4096) return null;
  const result = { index: raw.index, position: raw.position, settings: soundSettings(raw.settings), device: raw.device };
  const c = raw.context;
  if (c && ['library', 'album', 'artist', 'playlist', 'liked', 'wave', 'yandex-wave', 'online-radio', 'search', 'queue', 'history'].includes(c.type) &&
    typeof c.label === 'string' && c.label.length <= 256) result.context = { type: c.type, label: c.label, ...(text(c.id) ? { id: c.id } : {}) };
  if (raw.station && ['own', 'yandex', 'online'].includes(raw.station.kind)) {
    result.station = { kind: raw.station.kind };
    if (/^(artist|track):\d{1,24}$/.test(raw.station.yandexSeed)) result.station.yandexSeed = raw.station.yandexSeed;
    if (text(raw.station.yandexSessionId, 4096)) result.station.yandexSessionId = raw.station.yandexSessionId;
    if (raw.station.seed && text(raw.station.seed.title, 1000) && typeof raw.station.seed.artist === 'string' && raw.station.seed.artist.length <= 1000) {
      result.station.seed = { title: raw.station.seed.title, artist: raw.station.seed.artist };
      if (raw.station.anchor === 'seed') result.station.anchor = 'seed';
    }
  }
  return result;
}

function recoveryQueue(queue, loop = []) {
  const entries = queueEntries(queue), repeated = queueEntries(loop);
  if (!entries?.length || !repeated) return null;
  return { queue: entries, ...(repeated.length ? { loop: repeated } : {}) };
}

export function recoverySnapshot(raw) {
  if (!Array.isArray(raw?.queue)) return null;
  const position = recoveryPosition(raw, raw.queue.length);
  const manifest = position && recoveryQueue(raw.queue, raw.loop ?? []);
  return manifest ? { ...manifest, ...position } : null;
}

function readJson(file, limit) {
  try {
    if (fs.statSync(file).size <= limit) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* Missing or incomplete file. */ }
}

function positionFileFor(file) {
  const { dir, name, ext } = path.parse(file);
  return path.join(dir, `${name}-position${ext}`);
}

function readCheckpoint(file, positionFile) {
  const previous = readJson(file, MAX_CHECKPOINT_BYTES);
  const snapshot = previous?.clean === false && (previous.version === 1 || previous.version === 2)
    ? recoverySnapshot(previous.snapshot) : null;
  if (previous?.version !== 2 || !snapshot || !text(previous.revision, 64)) return { snapshot };

  const { revision } = previous;
  const journal = readJson(positionFile, MAX_POSITION_BYTES);
  const position = journal?.version === 2 && journal.revision === revision &&
    journal.entryId === snapshot.queue[journal.index]?.entryId && recoveryPosition(journal, snapshot.queue.length);
  if (!position) return { revision, snapshot };
  const { queue, loop } = snapshot;
  return { revision, snapshot: { queue, ...(loop ? { loop } : {}), ...position } };
}

/** Reads the latest recoverable state without migrating, repairing or marking a running profile. */
export function readPlaybackRecovery(file) {
  return readCheckpoint(file, positionFileFor(file)).snapshot;
}

function writeAtomicSync(file, json) {
  const temporary = `${file}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'w');
    try { fs.writeFileSync(fd, json); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* Renamed, or unavailable. */ }
  }
}

async function writeAtomic(file, json) {
  const temporary = `${file}.tmp`;
  try {
    const fd = await fs.promises.open(temporary, 'w');
    try { await fd.writeFile(json); await fd.sync(); }
    finally { await fd.close(); }
    await fs.promises.rename(temporary, file);
  } finally {
    await fs.promises.unlink(temporary).catch(() => {});
  }
}

/** The manifest includes a fallback position. A journal update applies only to its manifest revision. */
export class PlaybackRecovery {
  constructor(file) {
    this.file = file;
    this.positionFile = positionFileFor(file);
    this._pending = null;
    this._drainPromise = null;
    this._saved = null;
    this._closed = false;
  }

  begin() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    for (const file of [this.file, this.positionFile]) {
      try { fs.unlinkSync(`${file}.tmp`); } catch { /* No interrupted write. */ }
    }
    const previous = readCheckpoint(this.file, this.positionFile);
    const pending = previous.snapshot;
    if (previous.revision) {
      this._saved = { revision: previous.revision };
      return pending;
    }

    const revision = pending ? randomUUID() : undefined;
    writeAtomicSync(this.file, encode({ version: 2, clean: false, revision, snapshot: pending }));
    this._saved = { clean: false, revision };
    try { fs.unlinkSync(this.positionFile); } catch { /* No matching position journal. */ }
    return pending;
  }

  async clean() {
    this._closed = true;
    return this._enqueue({ clean: true, snapshot: null });
  }

  /**
   * @param {*} raw
   * @param {string} [queueRevision] Identity of the playback host's immutable queue snapshot.
   */
  async checkpointAsync(raw, queueRevision = undefined) {
    if (this._closed) return this._drainPromise;
    if (raw == null) return this._enqueue({ clean: false, snapshot: null });
    const position = recoveryPosition(raw, raw.queue?.length ?? 0);
    const entryId = raw.queue?.[raw.index]?.entryId;
    if (!Array.isArray(raw.queue) || !position || !text(entryId))
      throw Error('Некорректная контрольная точка воспроизведения');
    const queue = queueRevision === undefined ? recoveryQueue(raw.queue, raw.loop ?? []) : { queue: raw.queue, loop: raw.loop };
    if (!queue) throw Error('Некорректная контрольная точка воспроизведения');
    return this._enqueue({ queueRevision, snapshot: { ...queue, ...position }, entryId });
  }

  _enqueue(checkpoint) {
    this._pending = checkpoint;
    this._drainPromise ??= Promise.resolve().then(() => this._drainAsync());
    return this._drainPromise;
  }

  async _drainAsync() {
    let failure;
    try {
      while (this._pending !== null) {
        const checkpoint = this._pending;
        this._pending = null;
        try {
          await this._publish(checkpoint);
          failure = undefined;
        } catch (error) {
          failure = error;
        }
      }
      if (failure) throw failure;
    } finally {
      this._drainPromise = null;
    }
  }

  async _publish({ snapshot, clean, queueRevision, entryId }) {
    if (!snapshot) {
      if (this._saved?.clean === clean && this._saved?.revision === undefined) return;
      await writeAtomic(this.file, encode({ version: 2, clean, snapshot: null }));
      this._saved = { clean };
      await fs.promises.unlink(this.positionFile).catch(() => {});
      return;
    }

    const { queue, loop, ...position } = snapshot;
    const currentManifest = queueRevision !== undefined && this._saved?.queueRevision === queueRevision &&
      this._saved.queue === queue && this._saved.loop === loop;
    const revision = currentManifest ? this._saved.revision : randomUUID();
    const runtime = encode({ version: 2, revision, entryId, ...position }, MAX_POSITION_BYTES);
    if (currentManifest) {
      if (this._saved.runtime === runtime) return;
      await writeAtomic(this.positionFile, runtime);
      this._saved.runtime = runtime;
      return;
    }

    const manifest = queueRevision === undefined ? { queue, ...(loop?.length ? { loop } : {}) } : recoveryQueue(queue, loop ?? []);
    if (!manifest) throw Error('Некорректная контрольная точка воспроизведения');
    await writeAtomic(this.file, encode({ version: 2, clean: false, revision, snapshot: { ...manifest, ...position } }));
    this._saved = { revision, queueRevision, queue, loop, runtime };
  }
}
