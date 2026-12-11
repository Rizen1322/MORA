import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';

type Stream = 'control' | 'waveform' | 'all';
type PlaybackEvent = { type?: string; [key: string]: unknown };
type RoomInvite = { code: string; relayUrl: string };

export function registerPlaybackEvents(app: FastifyInstance, waveformChanged: (wanted: boolean) => void) {
  const clients = new Map<ServerResponse, Stream>();
  let waveformWanted = false;
  let pendingRoomJoin: RoomInvite | undefined;

  const syncWaveform = () => {
    const wanted = [...clients.values()].some(stream => stream !== 'control');
    if (wanted !== waveformWanted) {
      waveformWanted = wanted;
      waveformChanged(wanted);
    }
  };
  const emit = (event: PlaybackEvent) => {
    const waveform = event.type === 'waveform';
    let line: string | undefined;
    for (const [client, stream] of clients) {
      if (waveform ? stream === 'control' : stream === 'waveform') continue;
      if (client.destroyed || client.writableLength > 256 * 1024) {
        client.destroy();
        clients.delete(client);
        syncWaveform();
        continue;
      }
      if (!waveform || !client.writableNeedDrain) client.write(line ??= `data: ${JSON.stringify(event)}\n\n`);
    }
  };

  app.get<{ Querystring: { stream?: string } }>('/api/desktop/audio-events', async (request, reply) => {
    const stream = request.query.stream;
    const kind = stream === 'control' || stream === 'waveform' ? stream : 'all';
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    reply.raw.write(': connected\n\n');
    clients.set(reply.raw, kind);
    syncWaveform();
    reply.raw.on('close', () => { clients.delete(reply.raw); syncWaveform(); });
    if (pendingRoomJoin && kind !== 'waveform') {
      const invite = pendingRoomJoin;
      pendingRoomJoin = undefined;
      reply.raw.write(`data: ${JSON.stringify({ type: 'discord-room-join', ...invite })}\n\n`);
    }
  });

  return {
    emit,
    joinRoom(invite: RoomInvite) {
      if ([...clients.values()].some(kind => kind !== 'waveform')) emit({ type: 'discord-room-join', ...invite });
      else pendingRoomJoin = invite;
    },
    close() {
      for (const client of clients.keys()) client.end();
    },
  };
}
