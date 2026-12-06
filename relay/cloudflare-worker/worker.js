const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 4 * 60 * 60 * 1000;
const MEMBER_STALE_MS = 45 * 1000;
const REACTION_TTL_MS = 15 * 1000;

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

function cleanText(raw, fallback = '', limit = 48) {
  const value = typeof raw === 'string' ? raw.trim().slice(0, limit) : '';
  return value || fallback;
}

function cleanOptionalUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 400);
  if (!trimmed) return null;
  // Local asset URLs (/api/...) aren't useful across remote devices; allow https/http covers only.
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function sanitizeNextTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanText(raw.title, '', 160);
  if (!title) return null;
  return {
    title,
    artist: cleanText(raw.artist, '', 160),
    album: cleanText(raw.album, '', 160),
    coverUrl: cleanOptionalUrl(raw.coverUrl),
    duration: Number.isFinite(raw.duration) ? Math.max(0, Number(raw.duration)) : null,
    source: typeof raw.source === 'string' ? raw.source.slice(0, 32) : null,
    externalId: typeof raw.externalId === 'string' ? raw.externalId.slice(0, 128) : null,
  };
}

/**
 * Durable Object holding a single Listen Together room (lightweight REST lobby
 * with serverNow clock-skew telemetry, nextTrack pre-warming, reactions & queue edits).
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
    if (this.room) {
      if (Date.now() - this.room.playback.updatedAt > ROOM_TTL_MS && Date.now() - this.room.createdAt > ROOM_TTL_MS) {
        await this.clear();
        return;
      }
      if (!Array.isArray(this.room.reactions)) this.room.reactions = [];
      if (!('nextTrack' in this.room)) this.room.nextTrack = null;
    }
  }

  prune(now = Date.now()) {
    if (!this.room) return false;
    let changed = false;
    if (Array.isArray(this.room.reactions)) {
      const fresh = this.room.reactions.filter((r) => now - r.at <= REACTION_TTL_MS).slice(-12);
      if (fresh.length !== this.room.reactions.length) {
        this.room.reactions = fresh;
        changed = true;
      }
    }
    if (Array.isArray(this.room.members) && this.room.members.length > 1) {
      const kept = this.room.members.filter((m, idx) => idx === 0 || !m.lastSeen || now - m.lastSeen <= MEMBER_STALE_MS);
      if (kept.length !== this.room.members.length) {
        this.room.members = kept;
        changed = true;
      }
    }
    return changed;
  }

  touchMember(memberId, now = Date.now()) {
    if (!this.room || !memberId) return false;
    const member = this.room.members.find((m) => m.id === memberId);
    if (!member) return false;
    const prev = member.lastSeen ?? 0;
    member.lastSeen = now;
    return now - prev > 10_000;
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
    const subAction = parts[3] ?? '';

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
      const hostName = cleanText(body.hostName, 'Хост');
      const memberId = crypto.randomUUID();
      const hostToken = crypto.randomUUID();
      const now = Date.now();
      this.hostToken = hostToken;
      this.room = {
        code,
        hostName,
        open: true,
        createdAt: now,
        members: [{ id: memberId, name: hostName, joinedAt: now, lastSeen: now }],
        queue: [],
        reactions: [],
        nextTrack: null,
        playback: {
          trackId: null,
          title: '',
          artist: '',
          album: '',
          coverUrl: null,
          duration: null,
          speed: 1,
          contextLabel: null,
          source: null,
          externalId: null,
          playing: false,
          positionSec: 0,
          updatedAt: now,
        },
      };
      await this.save();
      return json({ room: this.room, memberId, hostToken, serverNow: Date.now() });
    }

    if (!this.room) {
      return json({ error: 'Комната не найдена' }, 404);
    }

    if (request.method === 'GET' && !action) {
      const now = Date.now();
      const memberId = url.searchParams.get('memberId');
      const touched = this.touchMember(memberId, now);
      const pruned = this.prune(now);
      if (touched || pruned) await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'join') {
      if (!this.room.open) {
        return json({ error: 'Комната закрыта для новых участников' }, 403);
      }
      const body = await readJson();
      const now = Date.now();
      this.prune(now);
      const memberId = crypto.randomUUID();
      const name = cleanText(body.name, `Гость ${this.room.members.length + 1}`);
      this.room.members.push({ id: memberId, name, joinedAt: now, lastSeen: now });
      await this.save();
      return json({ room: this.room, memberId, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'status') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может менять доступ' }, 403);
      }
      this.room.open = body.open === true;
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'queue' && !subAction) {
      const body = await readJson();
      const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : '';
      if (!trackId) return json({ error: 'Укажите trackId' }, 400);
      const now = Date.now();
      this.touchMember(typeof body.memberId === 'string' ? body.memberId : '', now);
      this.room.queue = [
        ...this.room.queue.slice(-99),
        {
          id: crypto.randomUUID(),
          trackId,
          title: cleanText(body.title, trackId, 160),
          artist: cleanText(body.artist, 'Неизвестный исполнитель', 160),
          coverUrl: cleanOptionalUrl(body.coverUrl),
          source: typeof body.source === 'string' ? body.source : null,
          externalId: typeof body.externalId === 'string' ? body.externalId : null,
          addedBy: cleanText(body.addedBy, this.room.hostName),
          addedById: typeof body.memberId === 'string' ? body.memberId : null,
          addedAt: now,
        },
      ];
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'queue' && subAction === 'remove') {
      const body = await readJson();
      const itemId = typeof body.itemId === 'string' ? body.itemId : '';
      const isHost = !!this.hostToken && body.hostToken === this.hostToken;
      const memberId = typeof body.memberId === 'string' ? body.memberId : '';
      const target = this.room.queue.find((q) => q.id === itemId);
      if (!target) return json({ room: this.room, serverNow: Date.now() });
      if (!isHost && (!memberId || (target.addedById && target.addedById !== memberId))) {
        return json({ error: 'Можно удалить только свой трек или быть хостом' }, 403);
      }
      this.room.queue = this.room.queue.filter((q) => q.id !== itemId);
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'queue' && subAction === 'clear') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может очистить очередь' }, 403);
      }
      this.room.queue = [];
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'react') {
      const body = await readJson();
      const now = Date.now();
      const memberId = typeof body.memberId === 'string' ? body.memberId : '';
      const member = this.room.members.find((m) => m.id === memberId);
      const from = member?.name || cleanText(body.from, this.room.hostName, 32);
      const emoji = cleanText(body.emoji, '', 12);
      if (!emoji) return json({ error: 'Укажите реакцию' }, 400);
      this.touchMember(memberId, now);
      this.prune(now);
      this.room.reactions = [
        ...(this.room.reactions ?? []).slice(-11),
        { id: crypto.randomUUID(), emoji, from, at: now },
      ];
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'sync') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может синхронизировать позицию' }, 403);
      }
      const now = Date.now();
      this.touchMember(this.room.members[0]?.id, now);
      this.prune(now);
      this.room.playback = {
        trackId: typeof body.trackId === 'string' && body.trackId ? body.trackId : null,
        title: cleanText(body.title, '', 160),
        artist: cleanText(body.artist, '', 160),
        album: cleanText(body.album, '', 160),
        coverUrl: cleanOptionalUrl(body.coverUrl),
        duration: Number.isFinite(body.duration) ? Math.max(0, Number(body.duration)) : null,
        speed: Number.isFinite(body.speed) ? Math.min(2, Math.max(0.5, Number(body.speed))) : 1,
        contextLabel: cleanText(body.contextLabel, '', 64) || null,
        source: typeof body.source === 'string' ? body.source : null,
        externalId: typeof body.externalId === 'string' ? body.externalId : null,
        playing: body.playing === true,
        positionSec: Number.isFinite(body.positionSec) ? Math.max(0, Number(body.positionSec)) : 0,
        updatedAt: now,
      };
      if (body.nextTrack !== undefined) {
        this.room.nextTrack = sanitizeNextTrack(body.nextTrack);
      }
      await this.save();
      return json({ ok: true, room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'leave') {
      const body = await readJson();
      const memberId = typeof body.memberId === 'string' ? body.memberId : '';
      const isHost = memberId && this.room.members[0]?.id === memberId;
      // Leaving the page as host must not destroy the room for everyone: only explicit close does that.
      if (isHost) return json({ room: this.room, serverNow: Date.now() });
      if (memberId) {
        this.room.members = this.room.members.filter((m) => m.id !== memberId);
      }
      if (this.room.members.length === 0) {
        await this.clear();
        return json({ room: null, serverNow: Date.now() });
      }
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'close') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может закрыть комнату' }, 403);
      }
      await this.clear();
      return json({ ok: true, serverNow: Date.now() });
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
      const rest = parts.slice(2).join('/');
      targetUrl.pathname = `/room/${code}${rest ? `/${rest}` : ''}`;
      return stub.fetch(new Request(targetUrl.toString(), request));
    }

    return json({ error: 'Не найдено' }, 404);
  },
};
