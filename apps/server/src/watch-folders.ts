import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Services } from './app.ts';
import { q, type Db } from './db.ts';
import type { EventHub } from './events.ts';
import { AUDIO_EXTENSIONS, listAudioFiles, type Library } from './library.ts';

export interface WatchFolderRow {
  id: string;
  path: string;
  enabled: number;
  last_scan_at: number | null;
  added_count: number;
  created_at: number;
}

export interface WatchFolderDTO {
  id: string;
  path: string;
  enabled: boolean;
  lastScanAt: number | null;
  addedCount: number;
  createdAt: number;
}

export class WatchFolderService {
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly lib: Library,
    private readonly events: EventHub,
  ) {}

  private toDto(row: WatchFolderRow): WatchFolderDTO {
    return {
      id: row.id,
      path: row.path,
      enabled: row.enabled !== 0,
      lastScanAt: row.last_scan_at,
      addedCount: row.added_count,
      createdAt: row.created_at,
    };
  }

  list(): WatchFolderDTO[] {
    const rows = q(this.db, 'SELECT * FROM watch_folders ORDER BY created_at DESC').all() as unknown as WatchFolderRow[];
    return rows.map((r) => this.toDto(r));
  }

  get(id: string): WatchFolderDTO | null {
    const row = q(this.db, 'SELECT * FROM watch_folders WHERE id = ?').get(id) as unknown as WatchFolderRow | undefined;
    return row ? this.toDto(row) : null;
  }

  start(): void {
    const rows = q(this.db, 'SELECT * FROM watch_folders WHERE enabled = 1').all() as unknown as WatchFolderRow[];
    for (const row of rows) this.attach(row.id, row.path);
  }

  private attach(id: string, dirPath: string): void {
    if (this.closed || this.watchers.has(id)) return;
    try {
      if (!fs.existsSync(dirPath)) return;
      const watcher = fs.watch(dirPath, { recursive: true }, (_eventType, filename) => {
        if (!filename || this.closed) return;
        const fullPath = path.join(dirPath, filename.toString());
        if (path.basename(fullPath).startsWith('.mora-tags-') || !AUDIO_EXTENSIONS.has(path.extname(fullPath).toLowerCase())) return;
        const prev = this.pending.get(fullPath);
        if (prev) clearTimeout(prev);
        const timer = setTimeout(() => {
          this.pending.delete(fullPath);
          void this.tryImport(id, fullPath);
        }, 600);
        this.pending.set(fullPath, timer);
      });
      watcher.on('error', () => {
        watcher.close();
        this.watchers.delete(id);
      });
      this.watchers.set(id, watcher);
    } catch {
      // Directory might be temporarily unreachable or recursive watch unsupported.
    }
  }

  private async tryImport(folderId: string, filePath: string): Promise<boolean> {
    if (this.closed) return false;
    try {
      const st = await fsp.stat(filePath).catch(() => null);
      if (!st?.isFile() || st.size === 0) return false;
      const known = q(this.db, "SELECT 1 FROM track_sources WHERE kind = 'linked' AND path = ?").get(filePath);
      if (known) return false;
      const res = await this.lib.importFile(filePath, path.basename(filePath), 'linked');
      if (!res.duplicate) {
        q(this.db, 'UPDATE watch_folders SET added_count = added_count + 1, last_scan_at = ? WHERE id = ?').run(Date.now(), folderId);
      }
      return !res.duplicate;
    } catch {
      return false;
    }
  }

  async add(rawPath: string): Promise<{ folder: WatchFolderDTO; scan: { scanned: number; added: number; errors: number } }> {
    const clean = path.resolve(rawPath.trim());
    if (!path.isAbsolute(clean)) throw new Error('Укажите полный путь к папке');
    const st = await fsp.stat(clean).catch(() => null);
    if (!st?.isDirectory()) throw new Error('Папка не найдена');

    const existing = q(this.db, 'SELECT * FROM watch_folders WHERE path = ?').get(clean) as unknown as WatchFolderRow | undefined;
    if (existing) {
      this.attach(existing.id, existing.path);
      const scan = await this.scan(existing.id);
      return { folder: this.get(existing.id)!, scan };
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    q(this.db, 'INSERT INTO watch_folders(id, path, enabled, created_at) VALUES (?, ?, 1, ?)').run(id, clean, now);
    this.attach(id, clean);
    const scan = await this.scan(id);
    this.events.emit({ type: 'library', reason: 'watch-folder-added' });
    return { folder: this.get(id)!, scan };
  }

  remove(id: string): boolean {
    const w = this.watchers.get(id);
    if (w) {
      w.close();
      this.watchers.delete(id);
    }
    return q(this.db, 'DELETE FROM watch_folders WHERE id = ?').run(id).changes > 0;
  }

  async scan(id: string): Promise<{ id: string; scanned: number; added: number; errors: number }> {
    const row = q(this.db, 'SELECT * FROM watch_folders WHERE id = ?').get(id) as unknown as WatchFolderRow | undefined;
    if (!row) throw Object.assign(new Error('Папка наблюдения не найдена'), { statusCode: 404 });
    const files = await listAudioFiles(row.path);
    let added = 0;
    let errors = 0;
    for (const f of files) {
      try {
        const known = q(this.db, "SELECT 1 FROM track_sources WHERE kind = 'linked' AND path = ?").get(f);
        if (!known) {
          const res = await this.lib.importFile(f, path.basename(f), 'linked');
          if (!res.duplicate) added++;
        }
      } catch {
        errors++;
      }
    }
    q(this.db, 'UPDATE watch_folders SET last_scan_at = ?, added_count = added_count + ? WHERE id = ?').run(Date.now(), added, id);
    return { id, scanned: files.length, added, errors };
  }

  close(): void {
    this.closed = true;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }
}

export function registerWatchFolderRoutes(app: FastifyInstance, s: Services): void {
  app.get('/api/watch-folders', async () => ({ folders: s.watchFolders.list() }));

  app.post<{ Body: { path?: string } }>('/api/watch-folders', async (req, reply) => {
    const dir = String(req.body?.path ?? '').trim();
    if (!dir) return reply.code(400).send({ error: 'Укажите путь к папке' });
    try {
      return await s.watchFolders.add(dir);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.delete<{ Params: { id: string } }>('/api/watch-folders/:id', async (req, reply) => {
    if (!s.watchFolders.remove(req.params.id)) return reply.code(404).send({ error: 'Папка не найдена' });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/watch-folders/:id/scan', async (req, reply) => {
    try {
      return await s.watchFolders.scan(req.params.id);
    } catch (e) {
      return reply.code((e as Error & { statusCode?: number }).statusCode ?? 404).send({ error: (e as Error).message });
    }
  });
}
