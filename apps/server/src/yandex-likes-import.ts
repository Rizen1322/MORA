import crypto from 'node:crypto';
import { getSettings } from './automix.ts';
import { kvGet, kvSet, q, tx, type Db } from './db.ts';
import type { Library } from './library.ts';
import type { EventHub } from './events.ts';
import { UnavailableYandexTrack, type YandexProvider } from './providers/yandex.ts';

export type LikesImportDestination = { playlistId: string } | { playlistName: string };
type Playlist = { id: string; name: string };
interface Job { duplicates?: number; playlist?: Playlist; id: string; account: string; state: 'listing' | 'running' | 'paused' | 'done' | 'error' | 'cancelled'; startedAt: number; total: number; message: string }
type Item = { position: number; external_id: string; state: string; track_id: string | null };
const AUTO_KEY = 'yandex.automatic-likes';
const KEY = 'yandex.likes-import';

/** Durable two-worker import. Only local reactions are written: these tracks are already liked remotely. */
export class YandexLikesImport {
  private job: Job | null;
  private task: Promise<void> | null = null;
  private stopped = false;
  constructor(private db: Db, private lib: Library, private provider: Pick<YandexProvider, 'reactionSession' | 'likeIds' | 'importTrack' | 'importLikedMetadata'>, private events: EventHub, private download?: (id: string) => void) {
    db.exec(`CREATE TABLE IF NOT EXISTS yandex_likes_import_items (
      job_id TEXT NOT NULL, position INTEGER NOT NULL, external_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', track_id TEXT,
      PRIMARY KEY(job_id, position));
      CREATE INDEX IF NOT EXISTS yandex_import_pending ON yandex_likes_import_items(job_id, position) WHERE state='pending';
      CREATE INDEX IF NOT EXISTS yandex_import_done ON yandex_likes_import_items(job_id, track_id) WHERE state='done';`);
    this.job = kvGet<Job | null>(db, KEY, null);
    const job = this.job;
    if (job && job.state !== 'cancelled') {
      // A pause is persisted before the two active workers drain. Termination
      // in that window must not permanently skip their positions on resume.
      tx(db, () => {
        const orphaned = q(db, "UPDATE yandex_likes_import_items SET state='pending', track_id=NULL WHERE job_id=? AND state='preparing'").run(job.id);
        if (!orphaned.changes && job.state !== 'running' && job.state !== 'listing') return;
        job.state = 'paused';
        job.message = 'Импорт приостановлен после перезапуска. Можно продолжить.';
        this.save();
      });
    }
  }
  private checking?: Promise<string[]>;
  private generation = 0;

  resetAutomatic() {
    this.generation++;
    kvSet(this.db, AUTO_KEY, null);
  }

  checkNew(): Promise<string[]> {
    if (this.stopped || !getSettings(this.db).yandex.autoImportLikes) return Promise.resolve([]);
    const generation = this.generation;
    if (this.checking) return this.checking;
    this.checking = this.readNew(generation).finally(() => {
      this.checking = undefined;
      if (generation !== this.generation) void this.checkNew().catch(() => {});
    });
    return this.checking;
  }

  private async readNew(generation: number) {
    const session = this.provider.reactionSession();
    const added: string[] = [];
    if (!session) return added;
    const current = () => !this.stopped && generation === this.generation && session.current();
    const started = Date.now();
    const { key, ids } = await this.provider.likeIds();
    if (!current() || key !== session.key) return added;
    const previous = kvGet<{ key: string; ids: string[] } | null>(this.db, AUTO_KEY, null);
    // First successful check establishes a baseline. Full import stays a separate action.
    const known = new Set(previous?.key === key ? previous.ids : ids);
    const failed = new Set<string>();
    for (const [position, external] of ids.entries()) {
      if (known.has(external)) continue;
      if (!current()) return added;
      let id: string;
      try { id = await this.provider.importLikedMetadata(external); }
      catch { failed.add(external); continue; }
      if (!current()) return added;
      const local = q(this.db, 'SELECT value, updated_at FROM reactions WHERE track_id=?').get(id) as { value: number; updated_at: number } | undefined;
      const pending = q(this.db, "SELECT value FROM yandex_reaction_sync WHERE external_id=? AND status!='synced' AND account_key=?").get(external, key) as { value: number } | undefined;
      if ((local && (local.value !== 0 || local.updated_at >= started)) || (pending && pending.value !== 1)) continue;
      tx(this.db, () => {
        q(this.db, 'INSERT INTO reactions(track_id,value,updated_at) VALUES (?,1,?) ON CONFLICT(track_id) DO UPDATE SET value=1,updated_at=excluded.updated_at').run(id, started - position);
        this.lib.setSaved(id, true);
      });
      added.push(id);
      if (getSettings(this.db).downloads.autoLiked) {
        try { this.download?.(id); } catch { /* Keep the like if storage is full. */ }
      }
    }
    if (current()) kvSet(this.db, AUTO_KEY, { key, ids: ids.filter(id => !failed.has(id)) });
    if (added.length) this.events.emit({ type: 'library', reason: 'yandex-likes-import' });
    return added;
  }

  private save() { kvSet(this.db, KEY, this.job); }
  status() {
    if (!this.job) return null;
    const rows = q(this.db, 'SELECT state, COUNT(*) AS n FROM yandex_likes_import_items WHERE job_id=? GROUP BY state').all(this.job.id) as { state: string; n: number }[];
    const counts = new Map(rows.map((r) => [r.state, r.n]));
    const duplicates = (this.job.duplicates ?? 0) + (counts.get('duplicate') ?? 0);
    const unavailable = counts.get('unavailable') ?? 0;
    const target = this.job.playlist;
    const playlist = target && this.playlist(target.id);
    return { id: this.job.id, playlist: target ? { ...(playlist ?? target), exists: !!playlist } : undefined, state: this.job.state, busy: !!this.task, total: this.job.total, done: counts.get('done') ?? 0, failed: counts.get('failed') ?? 0,
      duplicates, unavailable, skipped: (counts.get('skipped') ?? 0) + duplicates + unavailable, preparing: counts.get('preparing') ?? 0, message: this.job.message };
  }
  private playlist(id: string) {
    return q(this.db, 'SELECT id, name FROM playlists WHERE id = ?').get(id) as Playlist | undefined;
  }
  start(destination?: LikesImportDestination) {
    if (this.task || (this.job && ['paused', 'running', 'listing'].includes(this.job.state))) throw new Error('Продолжите или завершите текущий импорт');
    if (!getSettings(this.db).yandex.importLikes) throw new Error('Импорт лайков из Яндекса выключен в настройках источников');
    const session = this.provider.reactionSession();
    if (!session) throw new Error('Подключите Яндекс Музыку');
    const now = Date.now();
    const existing = destination && 'playlistId' in destination ? this.playlist(destination.playlistId) : undefined;
    if (destination && 'playlistId' in destination && !existing) throw new Error('Плейлист MORA не найден');
    const name = destination && 'playlistName' in destination ? destination.playlistName.trim() : undefined;
    if (name !== undefined && (!name || name.length > 120)) throw new Error('Введите название плейлиста до 120 символов');
    const created = name ? { id: crypto.randomUUID(), name } : undefined;
    tx(this.db, () => {
      if (created) q(this.db, 'INSERT INTO playlists(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(created.id, created.name, now, now);
      this.job = { playlist: created ?? existing, id: crypto.randomUUID(), account: session.key, state: 'listing', total: 0, startedAt: now, message: '' };
      this.save();
    });
    if (created) this.events.emit({ type: 'playlists' });
    this.stopped = false;
    this.launch(); return this.status();
  }
  pause() {
    if (this.job && ['listing', 'running'].includes(this.job.state)) { this.job.state = 'paused'; this.job.message = 'Подготовка текущих треков завершится. Остальные ждут продолжения.'; this.save(); }
    return this.status();
  }
  cancel() {
    if (this.job && this.job.state !== 'done') { this.job.state = 'cancelled'; this.job.message = 'Импорт остановлен. Уже добавленные треки сохранены.'; this.save(); }
    return this.status();
  }
  resume(retryFailed = false) {
    if (!this.job || this.task) throw new Error('Дождитесь завершения текущей операции');
    if (this.job.state === 'cancelled') throw new Error('Этот импорт завершён. Начните новый.');
    if (!getSettings(this.db).yandex.importLikes) throw new Error('Импорт лайков из Яндекса выключен в настройках источников');
    if (this.provider.reactionSession()?.key !== this.job.account) throw new Error('Подключите тот аккаунт Яндекса, с которого начат импорт');
    if (this.job.playlist && !this.playlist(this.job.playlist.id)) throw new Error('Плейлист удалён. Завершите этот импорт и выберите другой.');
    if (retryFailed) q(this.db, "UPDATE yandex_likes_import_items SET state='pending' WHERE job_id=? AND state='failed'").run(this.job.id);
    this.stopped = false; this.job.state = this.job.total ? 'running' : 'listing'; this.job.message = ''; this.save(); this.launch(); return this.status();
  }
  async stop() { this.stopped = true; this.pause(); await this.task; await this.checking?.catch(() => {}); }
  async settled() { await this.task; }
  private launch() {
    const job = this.job!;
    this.task = this.run(job).catch(() => {
      if (job.state !== 'cancelled') { job.state = 'error'; job.message = 'Не удалось продолжить импорт. Проверьте подключение и повторите.'; }
      this.save();
    }).finally(() => { this.task = null; this.events.emit({ type: 'library', reason: 'yandex-likes-import' }); });
  }
  private appendToPlaylist(job: Job) {
    const playlist = job.playlist;
    if (!playlist) return;
    if (!this.playlist(playlist.id)) {
      if (job.state !== 'cancelled') { job.state = 'paused'; job.message = 'Плейлист удалён. Завершите этот импорт и выберите другой.'; this.save(); }
      return;
    }
    const now = Date.now();
    const added = tx(this.db, () => {
      const result = q(this.db, `INSERT INTO playlist_tracks(playlist_id, track_id, position, added_at)
        SELECT ?, imported.track_id,
               COALESCE((SELECT MAX(position) FROM playlist_tracks WHERE playlist_id = ?), -1)
               + ROW_NUMBER() OVER (ORDER BY imported.position), ?
        FROM (
          SELECT i.track_id, MIN(i.position) AS position FROM yandex_likes_import_items i
          JOIN tracks t ON t.id = i.track_id
          WHERE i.job_id = ? AND i.state = 'done'
            AND NOT EXISTS (SELECT 1 FROM playlist_tracks p WHERE p.playlist_id = ? AND p.track_id = i.track_id)
          GROUP BY i.track_id
        ) imported`).run(playlist.id, playlist.id, now, job.id, playlist.id);
      if (result.changes) q(this.db, 'UPDATE playlists SET updated_at = ? WHERE id = ?').run(now, playlist.id);
      return result.changes;
    });
    if (added) this.events.emit({ type: 'playlists' });
  }
  private async run(job: Job) {
    const current = () => !this.stopped && ['running', 'listing'].includes(job.state) && this.provider.reactionSession()?.key === job.account;
    if (!job.total) {
      const snapshot = await this.provider.likeIds();
      if (!current() || snapshot.key !== job.account) { if (job.state !== 'cancelled') job.state = 'paused'; this.save(); return; }
      tx(this.db, () => {
        q(this.db, 'DELETE FROM yandex_likes_import_items').run();
        snapshot.ids.forEach((id, i) => q(this.db, 'INSERT INTO yandex_likes_import_items(job_id, position, external_id) VALUES (?, ?, ?)').run(job.id, i, id));
        job.duplicates = snapshot.duplicates ?? 0;
        job.total = snapshot.ids.length + job.duplicates; job.state = 'running'; this.save();
      });
    }
    let consecutiveFailures = 0;
    const worker = async () => {
      while (current()) {
        const item = q(this.db, "SELECT * FROM yandex_likes_import_items WHERE job_id=? AND state='pending' ORDER BY position LIMIT 1").get(job.id) as Item | undefined;
        if (!item) return;
        q(this.db, "UPDATE yandex_likes_import_items SET state='preparing' WHERE job_id=? AND position=?").run(job.id, item.position);
        try {
          const id = await this.provider.importTrack({ externalId: item.external_id, title: '', artist: '', album: '', duration: 0, coverUrl: null, pageUrl: null, license: null, playable: true });
          if (this.provider.reactionSession()?.key !== job.account) {
            q(this.db, "UPDATE yandex_likes_import_items SET state='pending' WHERE job_id=? AND position=?").run(job.id, item.position);
            job.state = 'paused'; job.message = 'Подключение Яндекса изменилось.'; this.save(); return;
          }
          // Different album IDs can resolve to the same library recording.
          if (q(this.db, "SELECT 1 FROM yandex_likes_import_items WHERE job_id=? AND track_id=? AND state='done'").get(job.id, id)) {
            q(this.db, "UPDATE yandex_likes_import_items SET state='duplicate', track_id=? WHERE job_id=? AND position=?").run(id, job.id, item.position);
            consecutiveFailures = 0;
            continue;
          }
          // Do not undo a user's dislike/unlike made while this job was downloading.
          const local = q(this.db, 'SELECT value, updated_at FROM reactions WHERE track_id=?').get(id) as { value: number; updated_at: number } | undefined;
          const sync = q(this.db, 'SELECT value, updated_at FROM yandex_reaction_sync WHERE external_id=?').get(item.external_id) as { value: number; updated_at: number } | undefined;
          const newer = !job.playlist && [local, sync].some((r) => r && r.updated_at > job.startedAt && r.value !== 1);
          tx(this.db, () => {
            if (!newer) {
              // Original position wins over download completion time. Recent local likes stay recent.
              if (!job.playlist) {
                const timestamp = local?.value === 1 && local.updated_at > job.startedAt ? local.updated_at : job.startedAt - item.position;
                q(this.db, 'INSERT INTO reactions(track_id, value, updated_at) VALUES (?, 1, ?) ON CONFLICT(track_id) DO UPDATE SET value=1, updated_at=excluded.updated_at').run(id, timestamp);
              }
              this.lib.setSaved(id, true);
            }
            q(this.db, 'UPDATE yandex_likes_import_items SET state=?, track_id=? WHERE job_id=? AND position=?').run(newer ? 'skipped' : 'done', id, job.id, item.position);
          });
          consecutiveFailures = 0;
          this.events.emit({ type: 'library', reason: 'yandex-likes-import', trackId: id });
        } catch (error) {
          if (error instanceof UnavailableYandexTrack) {
            q(this.db, "UPDATE yandex_likes_import_items SET state='unavailable' WHERE job_id=? AND position=?").run(job.id, item.position);
            consecutiveFailures = 0;
            continue;
          }
          q(this.db, "UPDATE yandex_likes_import_items SET state='failed' WHERE job_id=? AND position=?").run(job.id, item.position);
          if (++consecutiveFailures >= 3 && current()) { job.state = 'paused'; job.message = 'Несколько треков подряд не загрузились. Проверьте сеть и продолжите; ошибки можно повторить.'; this.save(); }
        }
      }
    };
    await Promise.all([worker(), worker()]);
    this.appendToPlaylist(job);
    if (current()) { job.state = 'done'; job.message = ''; }
    else if (job.state === 'running') { job.state = 'paused'; job.message = 'Подключение Яндекса изменилось.'; }
    this.save();
  }
}
