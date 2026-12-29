const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 4 * 60 * 60 * 1000;
const MEMBER_STALE_MS = 45 * 1000;
const HOST_STALE_MS = 60 * 1000;
const REACTION_TTL_MS = 15 * 1000;
const DJ_MODES = new Set(['host', 'collaborative', 'round-robin']);
const WORKER_CAPS = ['ws-write'];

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

function sanitizeUpcoming(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 8)) {
    const clean = sanitizeNextTrack(item);
    if (clean) out.push(clean);
  }
  return out;
}

function trackKeyOf(pb) {
  return `${pb?.trackId || ''}|${pb?.title || ''}|${pb?.artist || ''}`;
}

function interleaveRoundRobin(queue) {
  if (!Array.isArray(queue) || queue.length <= 2) return queue;
  const order = [];
  const buckets = new Map();
  for (const item of queue) {
    const owner = item.addedById || item.addedBy || 'host';
    if (!buckets.has(owner)) {
      buckets.set(owner, []);
      order.push(owner);
    }
    buckets.get(owner).push(item);
  }
  const out = [];
  let added = true;
  while (added) {
    added = false;
    for (const owner of order) {
      const list = buckets.get(owner);
      if (list && list.length > 0) {
        out.push(list.shift());
        added = true;
      }
    }
  }
  return out;
}

/**
 * Durable Object holding a single Listen Together room:
 * - Bidirectional Hibernatable WebSockets (`/room/:code/ws`) with `ws-write` fast-path
 * - Broadcast-before-persist + coalesced async storage writes for low latency
 * - Collaborative DJ modes, Vote Skip, Live Mini-Chat, Reactions & Automatic Host Handover
 */
export class RoomDurableObject {
  constructor(state) {
    this.state = state;
    this.room = null;
    this.hostToken = null;
    this.pendingHostClaimId = null;
    this.saveTimer = null;
    this.saving = null;
    this.saveDirty = false;
  }

  async load() {
    if (!this.room) {
      const saved = await this.state.storage.get(['room', 'hostToken', 'pendingHostClaimId']);
      this.room = saved.get('room') ?? null;
      this.hostToken = saved.get('hostToken') ?? null;
      this.pendingHostClaimId = saved.get('pendingHostClaimId') ?? null;
    }
    if (this.room) {
      if (Date.now() - this.room.playback.updatedAt > ROOM_TTL_MS && Date.now() - this.room.createdAt > ROOM_TTL_MS) {
        await this.clear();
        return;
      }
      if (!Array.isArray(this.room.reactions)) this.room.reactions = [];
      if (!Array.isArray(this.room.messages)) this.room.messages = [];
      if (!('nextTrack' in this.room)) this.room.nextTrack = null;
      if (!Array.isArray(this.room.upcoming)) this.room.upcoming = [];
      if (typeof this.room.sharedWave !== 'boolean') this.room.sharedWave = false;
      if (!DJ_MODES.has(this.room.djMode)) this.room.djMode = 'host';
      if (!this.room.skipVotes || typeof this.room.skipVotes !== 'object') {
        this.room.skipVotes = { trackKey: trackKeyOf(this.room.playback), voters: [] };
      }
      if (!('pendingCommand' in this.room)) this.room.pendingCommand = null;
    }
  }

  setMembers(members) {
    this.room.members = members;
    if (this.room.skipVotes?.voters.length) {
      const active = new Set(members.map(m => m.id));
      this.room.skipVotes.voters = this.room.skipVotes.voters.filter(id => active.has(id));
    }
  }

  prune(now = Date.now()) {
    if (!this.room) return false;
    let changed = false;
    if (Array.isArray(this.room.reactions)) {
      const fresh = this.room.reactions.filter((r) => now - r.at <= REACTION_TTL_MS).slice(-40);
      if (fresh.length !== this.room.reactions.length) {
        this.room.reactions = fresh;
        changed = true;
      }
    }
    if (Array.isArray(this.room.members) && this.room.members.length > 1) {
      const host = this.room.members[0];
      const hostStale = host?.lastSeen && now - host.lastSeen > HOST_STALE_MS;
      const activeGuests = this.room.members.slice(1).filter((m) => !m.lastSeen || now - m.lastSeen <= MEMBER_STALE_MS);

      if (hostStale && activeGuests.length > 0) {
        this.setMembers(activeGuests);
        this.room.hostName = activeGuests[0].name;
        this.hostToken = crypto.randomUUID();
        this.pendingHostClaimId = activeGuests[0].id;
        changed = true;
      } else {
        const kept = [host, ...activeGuests].filter(Boolean);
        if (kept.length !== this.room.members.length) {
          this.setMembers(kept);
          changed = true;
        }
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

  promoteHost(targetMember) {
    if (!this.room || !targetMember) return;
    this.room.members = [targetMember, ...this.room.members.filter((m) => m.id !== targetMember.id)];
    this.room.hostName = targetMember.name;
    this.hostToken = crypto.randomUUID();
    this.pendingHostClaimId = targetMember.id;
  }

  nextCommandSeq() {
    return (this.room?.pendingCommand?.seq ?? 0) + 1;
  }

  broadcast() {
    if (!this.room || typeof this.state?.getWebSockets !== 'function') return;
    const sockets = this.state.getWebSockets();
    if (!sockets.length) return;
    const serverNow = Date.now();
    // Serialize the shared frame once per broadcast rather than once per WebSocket.
    const basePayload = JSON.stringify({ type: 'room', room: this.room, serverNow });
    const claimTarget = this.pendingHostClaimId && this.room.members[0]?.id === this.pendingHostClaimId
      ? this.pendingHostClaimId
      : null;

    for (const ws of sockets) {
      try {
        if (claimTarget && typeof this.state.getTags === 'function') {
          const tags = this.state.getTags(ws);
          if (Array.isArray(tags) && tags[0] === claimTarget) {
            ws.send(JSON.stringify({
              type: 'room',
              room: this.room,
              serverNow,
              claimedHostToken: this.hostToken,
            }));
            continue;
          }
        }
        ws.send(basePayload);
      } catch { /* Dead socket cleaned by runtime */ }
    }
  }

  async flushSave() {
    if (this.saving) {
      this.saveDirty = true;
      return this.saving;
    }
    if (!this.room) return;
    this.saving = (async () => {
      do {
        this.saveDirty = false;
        await this.state.storage.put({
          room: this.room,
          hostToken: this.hostToken,
          pendingHostClaimId: this.pendingHostClaimId,
        });
      } while (this.saveDirty && this.room);
    })().finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  cancelScheduledSave() {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer.id);
    this.saveTimer.resolve();
    this.saveTimer = null;
  }

  async save() {
    this.cancelScheduledSave();
    await this.flushSave();
  }

  scheduleSave() {
    if (this.saveTimer) return;
    const p = new Promise((resolve) => {
      const id = setTimeout(() => {
        this.saveTimer = null;
        resolve(this.flushSave());
      }, 150);
      this.saveTimer = { id, resolve };
    });
    if (typeof this.state?.waitUntil === 'function') {
      this.state.waitUntil(p);
    } else {
      void p.catch(() => console.error('Room save failed'));
    }
  }

  async clear() {
    this.cancelScheduledSave();
    if (typeof this.state?.getWebSockets === 'function') {
      for (const ws of this.state.getWebSockets()) {
        try { ws.close(1000, 'Room closed'); } catch { /* ignore */ }
      }
    }
    this.room = null;
    this.hostToken = null;
    this.pendingHostClaimId = null;
    await this.state.storage.deleteAll();
  }

  applyReact(body, now = Date.now()) {
    const memberId = typeof body.memberId === 'string' ? body.memberId : '';
    const member = this.room.members.find((m) => m.id === memberId);
    const from = member?.name || cleanText(body.from, this.room.hostName, 32);
    const emoji = cleanText(body.emoji, '', 12);
    if (!emoji) return { error: 'Укажите реакцию', status: 400 };
    this.touchMember(memberId, now);
    this.prune(now);
    this.room.reactions = [
      ...(this.room.reactions ?? []).slice(-39),
      { id: crypto.randomUUID(), emoji, from, at: now },
    ];
    return { ok: true };
  }

  applyChat(body, now = Date.now()) {
    const text = cleanText(body.text, '', 240);
    if (!text) return { error: 'Пустое сообщение', status: 400 };
    const memberId = typeof body.memberId === 'string' ? body.memberId : null;
    const member = memberId ? this.room.members.find((m) => m.id === memberId) : null;
    const from = member?.name || cleanText(body.from, this.room.hostName, 32);
    this.touchMember(memberId, now);
    this.room.messages = [
      ...(this.room.messages ?? []).slice(-39),
      { id: crypto.randomUUID(), from, memberId, text, at: now },
    ];
    return { ok: true };
  }

  applyCommand(body, now = Date.now()) {
    const isHost = !!this.hostToken && body.hostToken === this.hostToken;
    const memberId = typeof body.memberId === 'string' ? body.memberId : '';
    const member = this.room.members.find((m) => m.id === memberId);
    if (!isHost && (!member || this.room.djMode !== 'collaborative')) {
      return { error: 'Управление доступно хосту или в совместном режиме DJ', status: 403 };
    }
    const type = body.type === 'toggle' || body.type === 'play-index' ? body.type : 'next';
    const by = isHost ? this.room.hostName : (member?.name ?? 'Участник');
    this.touchMember(memberId, now);
    this.room.pendingCommand = {
      seq: this.nextCommandSeq(),
      type,
      ...(type === 'play-index' && Number.isFinite(body.index) ? { index: Math.max(0, Number(body.index)) } : {}),
      by,
      at: now,
    };
    return { ok: true };
  }

  applySync(body, now = Date.now()) {
    if (!this.hostToken || body.hostToken !== this.hostToken) {
      return { error: 'Только хост может синхронизировать позицию', status: 403 };
    }
    this.pendingHostClaimId = null;
    this.touchMember(this.room.members[0]?.id, now);
    this.prune(now);
    const nextPlayback = {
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
    if (trackKeyOf(nextPlayback) !== trackKeyOf(this.room.playback)) {
      this.room.skipVotes = { trackKey: trackKeyOf(nextPlayback), voters: [] };
    }
    this.room.playback = nextPlayback;
    if (body.nextTrack !== undefined) {
      this.room.nextTrack = sanitizeNextTrack(body.nextTrack);
    }
    if (body.upcoming !== undefined) {
      this.room.upcoming = sanitizeUpcoming(body.upcoming);
    }
    if (typeof body.sharedWave === 'boolean') {
      this.room.sharedWave = body.sharedWave;
    }
    return { ok: true };
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;
    try {
      const parsed = JSON.parse(message);
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.type === 'ping') {
        ws.send(JSON.stringify({
          type: 'pong',
          t: Number.isFinite(parsed.t) ? parsed.t : undefined,
          serverNow: Date.now(),
          caps: WORKER_CAPS,
        }));
        return;
      }

      await this.load();
      if (!this.room) return;
      const now = Date.now();
      let res;
      if (parsed.type === 'react') res = this.applyReact(parsed.body ?? parsed, now);
      else if (parsed.type === 'chat') res = this.applyChat(parsed.body ?? parsed, now);
      else if (parsed.type === 'sync') res = this.applySync(parsed.body ?? parsed, now);
      else if (parsed.type === 'command') res = this.applyCommand(parsed.body ?? parsed, now);
      else return;

      if (res?.ok) {
        this.broadcast();
        this.scheduleSave();
      }
    } catch { /* ignore malformed client message */ }
  }

  async webSocketClose() {}
  async webSocketError() {}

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
      this.pendingHostClaimId = null;
      this.room = {
        code,
        hostName,
        open: true,
        djMode: 'host',
        createdAt: now,
        members: [{ id: memberId, name: hostName, joinedAt: now, lastSeen: now }],
        queue: [],
        reactions: [],
        messages: [],
        skipVotes: { trackKey: '||', voters: [] },
        pendingCommand: null,
        nextTrack: null,
        upcoming: [],
        sharedWave: false,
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

    // Real-time Durable Object WebSocket upgrade
    if (request.method === 'GET' && action === 'ws' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const memberId = url.searchParams.get('memberId') || '';
      if (memberId) {
        const touched = this.touchMember(memberId, Date.now());
        if (touched) this.scheduleSave();
      }
      if (typeof this.state?.acceptWebSocket === 'function') {
        this.state.acceptWebSocket(server, memberId ? [memberId] : []);
      } else {
        server.accept();
      }
      const claim = memberId && memberId === this.pendingHostClaimId && this.room.members[0]?.id === memberId
        ? { claimedHostToken: this.hostToken }
        : {};
      try {
        server.send(JSON.stringify({
          type: 'room',
          room: this.room,
          serverNow: Date.now(),
          caps: WORKER_CAPS,
          ...claim,
        }));
      } catch { /* ignore */ }
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === 'GET' && !action) {
      const now = Date.now();
      const memberId = url.searchParams.get('memberId');
      const touched = this.touchMember(memberId, now);
      const pruned = this.prune(now);
      if (pruned) this.broadcast();
      if (touched || pruned) this.scheduleSave();
      const claim = memberId && memberId === this.pendingHostClaimId && this.room.members[0]?.id === memberId
        ? { claimedHostToken: this.hostToken }
        : {};
      return json({ room: this.room, serverNow: Date.now(), ...claim });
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
      this.broadcast();
      await this.save();
      return json({ room: this.room, memberId, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'status') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может менять доступ' }, 403);
      }
      this.pendingHostClaimId = null;
      this.room.open = body.open === true;
      this.broadcast();
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'dj-mode') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может менять режим DJ' }, 403);
      }
      const djMode = DJ_MODES.has(body.djMode) ? body.djMode : 'host';
      this.pendingHostClaimId = null;
      this.room.djMode = djMode;
      if (djMode === 'round-robin') {
        this.room.queue = interleaveRoundRobin(this.room.queue);
      }
      this.broadcast();
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'command') {
      const res = this.applyCommand(await readJson());
      if (res.error) return json({ error: res.error }, res.status);
      this.broadcast();
      this.scheduleSave();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'vote-skip') {
      const body = await readJson();
      const memberId = typeof body.memberId === 'string' ? body.memberId : '';
      if (!memberId || !this.room.members.some((m) => m.id === memberId)) {
        return json({ error: 'Участник не найден' }, 403);
      }
      const now = Date.now();
      this.touchMember(memberId, now);
      this.prune(now);
      const currentKey = trackKeyOf(this.room.playback);
      if (!this.room.skipVotes || this.room.skipVotes.trackKey !== currentKey) {
        this.room.skipVotes = { trackKey: currentKey, voters: [] };
      }
      if (!this.room.skipVotes.voters.includes(memberId)) {
        this.room.skipVotes.voters = [...this.room.skipVotes.voters, memberId];
      }
      const memberCount = this.room.members.length;
      const threshold = memberCount <= 2 ? 1 : Math.ceil(memberCount / 2);
      if (this.room.skipVotes.voters.length >= threshold) {
        this.room.skipVotes = { trackKey: currentKey, voters: [] };
        this.room.pendingCommand = {
          seq: this.nextCommandSeq(),
          type: 'next',
          by: 'Голосование',
          at: now,
        };
      }
      this.broadcast();
      this.scheduleSave();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'chat') {
      const res = this.applyChat(await readJson());
      if (res.error) return json({ error: res.error }, res.status);
      this.broadcast();
      this.scheduleSave();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'transfer-host') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может передать права' }, 403);
      }
      const targetId = typeof body.targetMemberId === 'string' ? body.targetMemberId : '';
      const target = this.room.members.find((m) => m.id === targetId);
      if (!target) return json({ error: 'Участник не найден' }, 404);
      this.promoteHost(target);
      this.broadcast();
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'queue' && !subAction) {
      const body = await readJson();
      const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : '';
      if (!trackId) return json({ error: 'Укажите trackId' }, 400);
      const now = Date.now();
      this.touchMember(typeof body.memberId === 'string' ? body.memberId : '', now);
      const item = {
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
      };
      if (body.playNext === true) {
        this.room.queue = [item, ...this.room.queue.slice(0, 99)];
      } else {
        const nextQueue = [...this.room.queue.slice(-99), item];
        this.room.queue = this.room.djMode === 'round-robin' ? interleaveRoundRobin(nextQueue) : nextQueue;
      }
      this.broadcast();
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'queue' && subAction === 'promote') {
      const body = await readJson();
      const isHost = !!this.hostToken && body.hostToken === this.hostToken;
      const memberId = typeof body.memberId === 'string' ? body.memberId : '';
      const isMember = !!memberId && this.room.members.some((m) => m.id === memberId);
      if (!isHost && !(this.room.djMode === 'collaborative' && isMember)) {
        return json({ error: 'Только хост или общий DJ может менять порядок очереди' }, 403);
      }
      const itemId = typeof body.itemId === 'string' ? body.itemId : '';
      const idx = this.room.queue.findIndex((q) => q.id === itemId);
      if (idx > 0) {
        const [item] = this.room.queue.splice(idx, 1);
        this.room.queue = [item, ...this.room.queue];
        this.broadcast();
        await this.save();
      }
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'queue' && subAction === 'shuffle') {
      const body = await readJson();
      const isHost = !!this.hostToken && body.hostToken === this.hostToken;
      const memberId = typeof body.memberId === 'string' ? body.memberId : '';
      const isMember = !!memberId && this.room.members.some((m) => m.id === memberId);
      if (!isHost && !(this.room.djMode === 'collaborative' && isMember)) {
        return json({ error: 'Только хост или общий DJ может перемешивать очередь' }, 403);
      }
      const copy = [...this.room.queue];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      this.room.queue = copy;
      this.broadcast();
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
      this.broadcast();
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'queue' && subAction === 'clear') {
      const body = await readJson();
      if (!this.hostToken || body.hostToken !== this.hostToken) {
        return json({ error: 'Только хост может очистить очередь' }, 403);
      }
      this.room.queue = [];
      this.broadcast();
      await this.save();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'react') {
      const res = this.applyReact(await readJson());
      if (res.error) return json({ error: res.error }, res.status);
      this.broadcast();
      this.scheduleSave();
      return json({ room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'sync') {
      const res = this.applySync(await readJson());
      if (res.error) return json({ error: res.error }, res.status);
      this.broadcast();
      this.scheduleSave();
      return json({ ok: true, room: this.room, serverNow: Date.now() });
    }

    if (request.method === 'POST' && action === 'leave') {
      const body = await readJson();
      const memberId = typeof body.memberId === 'string' ? body.memberId : '';
      const isHost = memberId && this.room.members[0]?.id === memberId;
      if (isHost) {
        if (body.transfer === true && this.room.members.length > 1) {
          const remaining = this.room.members.filter((m) => m.id !== memberId);
          this.promoteHost(remaining[0]);
          this.setMembers(remaining);
          this.broadcast();
          await this.save();
          return json({ room: null, serverNow: Date.now() });
        }
        return json({ room: this.room, serverNow: Date.now() });
      }
      if (memberId) {
        this.setMembers(this.room.members.filter((m) => m.id !== memberId));
      }
      if (this.room.members.length === 0) {
        await this.clear();
        return json({ room: null, serverNow: Date.now() });
      }
      this.broadcast();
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

    if (parts[0] === 'join' && parts[1] && /^[A-Z0-9]{4,10}$/i.test(parts[1]) && request.method === 'GET') {
      const code = parts[1].toUpperCase();
      const relayOverride = url.searchParams.get('relay') || '';
      const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
      let hostName = '';
      let nowTitle = '';
      let nowArtist = '';
      try {
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const infoRes = await stub.fetch(`https://relay.local/room/${code}`);
        if (infoRes.ok) {
          const data = await infoRes.json();
          if (data?.room) {
            hostName = data.room.hostName || '';
            nowTitle = data.room.playback?.title || '';
            nowArtist = data.room.playback?.artist || '';
          }
        }
      } catch { /* fallback if DO unavailable */ }
      const deepLink = `mora://join/${code}${relayOverride ? `?relay=${encodeURIComponent(relayOverride)}` : ''}`;
      const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>MORA — Комната ${esc(code)}</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c0d0f;color:#f2f4f7;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;padding:24px}
  .card{width:min(420px,100%);padding:28px;border-radius:20px;background:#121316;border:1px solid rgba(255,255,255,.1);box-shadow:0 24px 60px rgba(0,0,0,.6);display:grid;gap:16px;text-align:center}
  .kicker{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#93f2c0}
  h1{margin:0;font-size:28px;letter-spacing:.12em}
  .track{padding:12px 14px;border-radius:12px;background:#191b1f;border:1px solid rgba(255,255,255,.08)}
  .track strong{display:block;font-size:15px}
  .track span{color:#b4bac4;font-size:13px}
  .actions{display:grid;gap:10px}
  a.btn,button.btn{display:inline-flex;align-items:center;justify-content:center;height:44px;border-radius:12px;font:inherit;font-weight:700;text-decoration:none;cursor:pointer;border:0}
  .primary{background:#4ade9a;color:#04150d}
  .secondary{background:#22252b;color:#f2f4f7;border:1px solid rgba(255,255,255,.12)}
  .note{margin:0;font-size:12.5px;color:#8c939e}
</style>
</head>
<body>
  <div class="card">
    <span class="kicker">MORA · Совместное прослушивание</span>
    <h1>${esc(code)}</h1>
    ${nowTitle ? `<div class="track"><strong>${esc(nowTitle)}</strong><span>${esc(nowArtist)}</span></div>` : hostName ? `<p class="note">Хост комнаты: ${esc(hostName)}</p>` : ''}
    <div class="actions">
      <a class="btn primary" id="openBtn" href="${esc(deepLink)}">Открыть в MORA</a>
      <button class="btn secondary" type="button" onclick="navigator.clipboard?.writeText('${esc(code)}');this.textContent='Код скопирован ✓'">Скопировать код ${esc(code)}</button>
      <a class="btn secondary" href="https://github.com/Rizen1322/MORA/releases/latest" target="_blank" rel="noreferrer">Скачать MORA Desktop</a>
    </div>
    <p class="note" id="hint">Если приложение MORA уже установлено на ПК, оно откроется автоматически.</p>
  </div>
  <script>
    const link=${JSON.stringify(deepLink)};
    const hint=document.getElementById('hint');
    document.getElementById('openBtn')?.addEventListener('click',()=>{
      if(hint) hint.textContent='Запускаем MORA… Если ничего не открылось, обновите MORA до последней версии или введите код ${esc(code)} вручную.';
    });
    location.href=link;
  </script>
</body>
</html>`;
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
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
