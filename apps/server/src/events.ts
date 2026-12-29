import type { FastifyReply } from 'fastify';
import type { ImportJob, ImportRow } from './public/imports.ts';
import type { RemoteState } from './routes/lan-sync.ts';

export interface HandoffSnapshot {
  trackId: string;
  title?: string;
  artist?: string;
  positionSec: number;
  playing: boolean;
  queueTrackIds?: string[];
  queueIndex?: number;
  updatedAt: number;
  deviceName?: string;
}

export type ServerEvent =
  | { type: 'lyrics'; trackId:string; hash:string }
  | { type: 'library'; reason: string; trackId?: string }
  | { type: 'analysis'; trackId: string | null; hash: string; status: string; progress?: number; error?: string;asset?:'vocals';revision?:string }
  | { type: 'import'; jobId: string; done: number; total: number; current?: string; errors: number; finished?: boolean; rows?: ImportRow[]; state?: ImportJob['state']; error?: string | null }
  | { type: 'providers' }
  | { type: 'settings' }
  | { type: 'playlists'; playlistId?: string }
  | { type: 'transition-recipe'; playlistId: string }
  | { type: 'mix-export'; jobId: string; format: 'wav' | 'mp3' | 'm4a'; status: 'running' | 'done' | 'error'; progress: number; trackIndex: number; totalTracks: number; error?: string }
  | { type: 'handoff'; snapshot: HandoffSnapshot }
  | { type: 'room'; code: string }
  | { type: 'remote'; command: string; value?: unknown }
  | { type: 'remote-state'; state: RemoteState }
  | { type: 'discord-bot'; status: unknown }
  | { type: 'download'; job: { id: string; key: string; title: string; state: string; progress: number; error: string | null; trackId: string | null } };

/** Server-sent events hub. */
export class EventHub {
  private clients = new Set<FastifyReply>();
  private listeners = new Set<(e: ServerEvent) => void>();

  private write(reply:FastifyReply,line:string):void {
    if(reply.raw.destroyed||reply.raw.writableLength>256*1024){
      this.clients.delete(reply);reply.raw.destroy();return;
    }
    try{
      reply.raw.write(line);
      if(reply.raw.writableLength>256*1024){this.clients.delete(reply);reply.raw.destroy();}
    }catch{this.clients.delete(reply);reply.raw.destroy();}
  }

  add(reply: FastifyReply): void {
    this.clients.add(reply);
    reply.raw.on('close', () => this.clients.delete(reply));
  }

  on(fn: (e: ServerEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(e: ServerEvent): void {
    const line = `data: ${JSON.stringify(e)}\n\n`;
    for (const c of this.clients) {
      this.write(c,line);
    }
    for (const l of this.listeners) l(e);
  }

  heartbeat(): void {
    for (const c of this.clients) {
      this.write(c,': ping\n\n');
    }
  }
}
