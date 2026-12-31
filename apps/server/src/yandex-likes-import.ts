import crypto from 'node:crypto';
import { getSettings } from './automix.ts';
import { kvGet, kvSet, q, tx, type Db } from './db.ts';
import type { Library } from './library.ts';
import type { EventHub } from './events.ts';
import { UnavailableYandexTrack, YandexRequestError, type YandexProvider } from './providers/yandex.ts';

export type LikesImportDestination = { playlistId: string } | { playlistName: string };
type Playlist = { id: string; name: string };
interface Job { retryAt?: number; duplicates?: number; playlist?: Playlist; id: string; account: string; state: 'listing' | 'running' | 'paused' | 'done' | 'error' | 'cancelled'; startedAt: number; total: number; message: string }
type Item = { position: number; external_id: string; state: string; track_id: string | null };
const AUTO_KEY = 'yandex.automatic-likes';
const KEY = 'yandex.likes-import';

/** Durable two-worker import. Only local reactions are written: these tracks are already liked remotely. */
export class YandexLikesImport {
  private job: Job | null;
  private task: Promise<void> | null = null;
  private stopped = false;
  private manual?: AbortController;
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
  private checking?: { task: Promise<string[]>; controller: AbortController };

  private cooldown?: { account: string; until: number };

  private remaining(account: string): number {
    const delay = this.cooldown?.account === account ? this.cooldown.until : 0;
    const persisted = this.job?.account === account ? this.job.retryAt ?? 0 : 0;
    return Math.max(0, Math.ceil((Math.max(delay, persisted) - Date.now()) / 1000));
  }

  private requireReady(account: string) {
    const seconds = this.remaining(account);
    if (seconds) throw new Error(`Яндекс Музыка просит подождать. Повторите через ${seconds} с.`);
  }

  // A service refusal is not a bad recording. Stop claiming positions until
  // the user can resume, without preserving any raw upstream response.
  private interruption(error: unknown, account: string): string | null {
    if (!(error instanceof YandexRequestError)) return null;
    if (error.status === 401) return 'Подключите Яндекс Музыку заново, затем продолжите импорт.';
    if (error.status === 403) return 'Яндекс Музыка ограничила доступ к коллекции.';
    if (error.status === 429 || error.status === 503) {
      const seconds = error.retryAfterSeconds ?? (error.status === 429 ? 12 : 0);
      const until = Date.now() + 1000 * seconds;
      if (seconds && (!this.cooldown || this.cooldown.account !== account || this.cooldown.until < until)) {
        this.cooldown = { account, until };
      }
      if (error.providerCode === 'offline') return 'Нет подключения к интернету. Продолжите импорт, когда появится сеть.';
      return error.status === 429 ? 'Яндекс Музыка ограничила частоту запросов. Продолжите позже.' :
        'Яндекс Музыка временно недоступна. Продолжите позже.';
    }
    if (error.providerCode === 'tls') return 'Не удалось установить защищённое соединение. Импорт на паузе.';
    return null;
  }

  private pauseForService(job: Job, error: unknown): boolean {
    const message = this.interruption(error, job.account);
    if (!message) return false;
    job.state = 'paused';
    job.message = message;
    if (this.cooldown?.account === job.account) job.retryAt = this.cooldown.until;
    this.save();
    return true;
  }

  private stopChecking() {
    this.checking?.controller.abort();
    this.checking = undefined;
  }

  resetAutomatic() {
    this.stopChecking();
    kvSet(this.db, AUTO_KEY, null);
  }

  connectionChanged() {
    this.stopChecking();
    if (!this.manual) return;
    if (this.job && ['listing', 'running'].includes(this.job.state)) {
      this.job.state = 'paused';
      this.job.message = 'Подключение Яндекса изменилось.';
      this.save();
    }
    this.manual.abort();
  }

  checkNew(): Promise<string[]> {
    if (this.stopped || !getSettings(this.db).yandex.autoImportLikes) return Promise.resolve([]);
    if (this.checking) return this.checking.task;
    const controller = new AbortController();
    const task = this.readNew(controller.signal).catch(error => {
      if (controller.signal.aborted) return [];
      throw error;
    }).finally(() => {
      if (this.checking?.controller === controller) this.checking = undefined;
    });
    this.checking = { controller, task };
    return task;
  }

  private async readNew(signal: AbortSignal) {
    const session = this.provider.reactionSession();
    const added: string[] = [];
    if (!session || this.remaining(session.key)) return added;
    const current = () => !this.stopped && !signal.aborted && session.current();
    const started = Date.now();
    const { key, ids } = await this.provider.likeIds(signal).catch(error => {
      if (current()) this.interruption(error, session.key);
      throw error;
    });
    if (!current() || key !== session.key) return [];
    const previous = kvGet<{ key: string; ids: string[] } | null>(this.db, AUTO_KEY, null);
    // First successful check establishes a baseline. Full import stays a separate action.
    const known = new Set(previous?.key === key ? previous.ids : ids);
    const failed = new Set<string>();
    for (const [position, external] of ids.entries()) {
      if (known.has(external)) continue;
      if (!current()) return [];
      let id: string;
      try { id = await this.provider.importLikedMetadata(external, signal); }
      catch (error) {
        if (!current()) return [];
        if (this.interruption(error, key)) {
          // Leave the untouched tail eligible at the next automatic check,
          // including the item that received the service-wide rejection.
          for (let i = position; i < ids.length; ++i) if (!known.has(ids[i])) failed.add(ids[i]);
          break;
        }
        failed.add(external);
        continue;
      }
      if (!current()) return [];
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
    if (!current()) return [];
    kvSet(this.db, AUTO_KEY, { key, ids: ids.filter(id => !failed.has(id)) });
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
    this.requireReady(session.key);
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
    if (this.job && this.job.state !== 'done') {
      this.job.state = 'cancelled';
      this.job.message = 'Импорт остановлен. Уже добавленные треки сохранены.';
      this.save();
      this.manual?.abort();
    }
    return this.status();
  }
  resume(retryFailed = false) {
    if (!this.job || this.task) throw new Error('Дождитесь завершения текущей операции');
    if (this.job.state === 'cancelled') throw new Error('Этот импорт завершён. Начните новый.');
    if (!getSettings(this.db).yandex.importLikes) throw new Error('Импорт лайков из Яндекса выключен в настройках источников');
    if (this.provider.reactionSession()?.key !== this.job.account) throw new Error('Подключите тот аккаунт Яндекса, с которого начат импорт');
    if (this.job.playlist && !this.playlist(this.job.playlist.id)) throw new Error('Плейлист удалён. Завершите этот импорт и выберите другой.');
    this.requireReady(this.job.account);
    delete this.job.retryAt;
    if (retryFailed) q(this.db, "UPDATE yandex_likes_import_items SET state='pending' WHERE job_id=? AND state='failed'").run(this.job.id);
    this.stopped = false; this.job.state = this.job.total ? 'running' : 'listing'; this.job.message = ''; this.save(); this.launch(); return this.status();
  }
  async stop() {
    this.stopped = true;
    this.pause();
    this.manual?.abort();
    const check = this.checking?.task;
    this.stopChecking();
    await this.task;
    await check?.catch(() => {});
  }
  async settled() { await this.task; }
  private launch() {
    const job = this.job!;
    const controller = new AbortController();
    this.manual = controller;
    this.task = this.run(job, controller.signal).catch(error => {
      if (job.state === 'cancelled' || job.state === 'paused' || this.pauseForService(job, error)) return;
      job.state = 'error';
      job.message = 'Не удалось продолжить импорт. Проверьте подключение и повторите.';
      this.save();
    }).finally(() => { this.manual = undefined; this.task = null; this.events.emit({ type: 'library', reason: 'yandex-likes-import' }); });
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
  private async run(job: Job, signal: AbortSignal) {
    const session = this.provider.reactionSession();
    // Pause drains the two already claimed positions. Cancellation, shutdown
    // and an account replacement revoke their right to publish immediately.
    const ownsClaims = () => !this.stopped && !signal.aborted && session?.key === job.account && session.current();
    const current = () => ['running', 'listing'].includes(job.state) && ownsClaims();
    const releaseStale = (item: Item) => {
      if (ownsClaims() && job.state !== 'cancelled') return false;
      q(this.db, "UPDATE yandex_likes_import_items SET state='pending' WHERE job_id=? AND position=?").run(job.id, item.position);
      return true;
    };
    if (!job.total) {
      const snapshot = await this.provider.likeIds(signal);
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
          const id = await this.provider.importTrack({ externalId: item.external_id, title: '', artist: '', album: '', duration: 0, coverUrl: null, pageUrl: null, license: null, playable: true },
            { saved: false, signal });
          if (releaseStale(item)) return;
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
          if (releaseStale(item)) return;
          if (this.pauseForService(job, error)) {
            q(this.db, "UPDATE yandex_likes_import_items SET state='pending' WHERE job_id=? AND position=?").run(job.id, item.position);
            return;
          }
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
    const workers = await Promise.allSettled([worker(), worker()]);
    for (const result of workers) if (result.status === 'rejected') throw result.reason;
    if (ownsClaims() || job.state === 'cancelled') this.appendToPlaylist(job);
    if (current()) { job.state = 'done'; job.message = ''; }
    else if (job.state === 'running') { job.state = 'paused'; job.message = 'Подключение Яндекса изменилось.'; }
    this.save();
  }
}
