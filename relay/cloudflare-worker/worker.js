const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 4 * 60 * 60 * 1000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });
}

function makeRoomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  let code = '';
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

function cleanName(raw, fallback) {
  const value = typeof raw === 'string' ? raw.trim().slice(0, 48) : '';
  return value || fallback;
}

/**
 * Durable Object holding a single Listen Together room (same lightweight
 * REST lobby model as dbd-map-overlay: create, join, setOpen, poll, sync).
 */
export class RoomDurableObject {
  constructor(state) {
    this.state = state;
    this.room = null;
    this.hostToken = null;
  }

  async load() {
    if (!this.room) {
      const saved = await this.state.storage.get(['room', 'hostToken']);
      this.room = saved.get('room') ?? null;
      this.hostToken = saved.get('hostToken') ?? null;
    }
    if (this.room && Date.now() - this.room.playback.updatedAt > ROOM_TTL_MS && Date.now() - this.room.createdAt > ROOM_TTL_MS) {
      await this.clear();
    }
  }

  async save() {
    await this.state.storage.put({ room: this.room, hostToken: this.hostToken });
  }

  async clear() {
    this.room = null;
    this.hostToken = null;
    await this.state.storage.deleteAll();
  }

  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    await this.load();
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const action = parts[2] ?? '';

    const readJson = async () => {
      try {
        return await request.json();
      } catch {
        return {};
      }
    };

    if (request.method === 'POST' && action === 'create') {
      const body = await readJson();
      const code = parts[1].toUpperCase();
      const hostName = cleanName(body.hostName, 'Хост');
      const memberId = crypto.randomUUID();
      const hostToken = crypto.randomUUID();
      const now = Date.now();
      this.hostToken = hostToken;
      this.room = {
        code,
        hostName,
        open: true,
        createdAt: now,
        members: [{ id: memberId, name: hostName, joinedAt: now }],
        queue: [],
        playback: {
          trackId: null,
          title: '',
          artist: '',
          source: null,
          externalId: null,
          playing: false,
          positionSec: 0,
          updatedAt: now,
        },
      };
      await this.save();
      return json({ room: this.room, memberId, hostToken });
    }

    if (!this.room) {
      return json({ error: 'Комната не найдена' }, 404);
    }

    if (request.method === 'GET' && !action) {
      return json({ room: this.room });
    }

    if (request.method === 'POST' && action === 'join') {
      if (!this.room.open) {
        return json({ error: 'Комната закрыта для новых участников' }, 403);
      }
      const body = await readJson();
      const memberId = crypto.randomUUID();
      const name = cleanName(body.name, `Гость ${this.room.members.length + 1}`);
      this.room.members.push({ id: memberId, name, joinedAt: Date.now() });
      await this.save();
      return json({ room: this.room, memberId });
    }

    if (request.method === 'POST' && action === 'status') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может менять доступ' }, 403);
      }
      this.room.open = body.open === true;
      await this.save();
      return json({ room: this.room });
    }

    if (request.method === 'POST' && action === 'queue') {
      const body = await readJson();
      const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : '';
      if (!trackId) return json({ error: 'Укажите trackId' }, 400);
      this.room.queue = [
        ...this.room.queue.slice(-99),
        {
          id: crypto.randomUUID(),
          trackId,
          title: cleanName(body.title, trackId),
          artist: cleanName(body.artist, 'Неизвестный исполнитель'),
          source: typeof body.source === 'string' ? body.source : null,
          externalId: typeof body.externalId === 'string' ? body.externalId : null,
          addedBy: cleanName(body.addedBy, this.room.hostName),
          addedAt: Date.now(),
        },
      ];
      await this.save();
      return json({ room: this.room });
    }

    if (request.method === 'POST' && action === 'sync') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может синхронизировать позицию' }, 403);
      }
      this.room.playback = {
        trackId: typeof body.trackId === 'string' && body.trackId ? body.trackId : null,
        title: typeof body.title === 'string' ? body.title.slice(0, 160) : '',
        artist: typeof body.artist === 'string' ? body.artist.slice(0, 160) : '',
        source: typeof body.source === 'string' ? body.source : null,
        externalId: typeof body.externalId === 'string' ? body.externalId : null,
        playing: body.playing === true,
        positionSec: Number.isFinite(body.positionSec) ? Math.max(0, Number(body.positionSec)) : 0,
        updatedAt: Date.now(),
      };
      await this.save();
      return json({ ok: true, room: this.room });
    }

    if (request.method === 'POST' && action === 'leave') {
      const body = await readJson();
      const memberId = typeof body.memberId === 'string' ? body.memberId : '';
      const isHost = memberId && this.room.members[0]?.id === memberId;
      // Leaving the page as host must not destroy the room for everyone: only
      // the explicit close action does that.
      if (isHost) return json({ room: this.room });
      if (memberId) {
        this.room.members = this.room.members.filter((m) => m.id !== memberId);
      }
      if (this.room.members.length === 0) {
        await this.clear();
        return json({ room: null });
      }
      await this.save();
      return json({ room: this.room });
    }

    if (request.method === 'POST' && action === 'close') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может закрыть комнату' }, 403);
      }
      await this.clear();
      return json({ ok: true });
    }

    return json({ error: 'Не найдено' }, 404);
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);

    if (parts.length === 0) {
      return json({ ok: true, service: 'mora-listen-relay' });
    }

    if (parts[0] === 'room' && parts[1] === 'create' && request.method === 'POST') {
      const code = makeRoomCode();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      const targetUrl = new URL(request.url);
      targetUrl.pathname = `/room/${code}/create`;
      return stub.fetch(new Request(targetUrl.toString(), request));
    }

    if (parts[0] === 'room' && parts[1] && /^[A-Z0-9]{4,10}$/i.test(parts[1])) {
      const code = parts[1].toUpperCase();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      const targetUrl = new URL(request.url);
      targetUrl.pathname = `/room/${code}${parts[2] ? `/${parts[2]}` : ''}`;
      return stub.fetch(new Request(targetUrl.toString(), request));
    }

    return json({ error: 'Не найдено' }, 404);
  },
};
