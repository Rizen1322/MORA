import net from 'node:net';
import { randomUUID } from 'node:crypto';

export const OP_HANDSHAKE = 0;
export const OP_FRAME = 1;
export const OP_CLOSE = 2;
export const OP_PING = 3;
export const OP_PONG = 4;

const validClientId = value => typeof value === 'string' && /^\d{17,20}$/.test(value);
const MORA_CLIENT_ID = '1577751786113081463';
const MORA_GITHUB_URL = 'https://github.com/Rizen1322/MORA';
const DEFAULT_RELAY_URL = 'https://mora-listen-relay.morarelay.workers.dev';
const ROOM_CODE_RE = /^[A-Z0-9]{4,10}$/;

function validRelayUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if ((parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) || parsed.username || parsed.password) {
      return '';
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/** Encodes a Listen Together room code (and optional custom relay URL) into a Discord `secrets.join` string. */
export function encodeRoomJoinSecret(code, relayUrl = '') {
  const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!ROOM_CODE_RE.test(cleanCode)) return null;
  const cleanRelay = validRelayUrl(relayUrl);
  if (!cleanRelay || cleanRelay === DEFAULT_RELAY_URL) {
    return `mora:v1:${cleanCode}`;
  }
  const encoded = Buffer.from(cleanRelay, 'utf8').toString('base64url');
  const full = `mora:v1:${cleanCode}:${encoded}`;
  return full.length <= 128 ? full : `mora:v1:${cleanCode}`;
}

/** Decodes a Discord `ACTIVITY_JOIN` secret back into `{ code, relayUrl }`. */
export function decodeRoomJoinSecret(secret) {
  const match = /^mora:v1:([A-Za-z0-9]{4,10})(?::([A-Za-z0-9_-]+))?$/.exec(String(secret ?? '').trim());
  if (!match) return null;
  const code = match[1].toUpperCase();
  let relayUrl = null;
  if (match[2]) {
    try {
      const decoded = Buffer.from(match[2], 'base64url').toString('utf8');
      relayUrl = validRelayUrl(decoded) || null;
    } catch {
      relayUrl = null;
    }
  }
  return { code, relayUrl };
}

function normalizeRoom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = typeof raw.code === 'string' ? raw.code.trim().toUpperCase() : '';
  if (!ROOM_CODE_RE.test(code)) return null;
  const memberCount = Math.max(1, Math.min(99, Number.isFinite(Number(raw.memberCount)) ? Math.round(Number(raw.memberCount)) : 1));
  const maxMembers = Math.max(memberCount, Math.min(99, Number.isFinite(Number(raw.maxMembers)) ? Math.round(Number(raw.maxMembers)) : 16));
  return {
    code,
    relayUrl: validRelayUrl(raw.relayUrl),
    memberCount,
    maxMembers,
    open: raw.open !== false,
    hostName: typeof raw.hostName === 'string' ? raw.hostName.trim() : '',
  };
}

const DJ_STYLE_LABELS = {
  'club-beatmatch-blend': 'Клубный beatmatch-blend',
  'club-loop-roll': 'Клубный loop-roll (1 → 1/16)',
  'club-echo-drop': 'Клубный echo-drop',
  'club-slowing-echo': 'Замедляющееся эхо',
  'club-vinyl-brake': 'Виниловый тормоз',
  'loop-b-intro-lock': 'Луп-интро',
  'space-reverb-wash': 'Реверб-фриз',
  'cross-filter-x-swap': 'Кросс-фильтр',
  'beat-gate-cut': 'Бит-гейт',
  'beat-gate-vocal-first': 'Бит-гейт: вокал → бит',
  'beat-gate-beat-first': 'Бит-гейт: бит → вокал',
  'sidechain-pump-blend': 'Сайдчейн-сведение',
  'double-drop': 'Дабл-дроп',
  'teaser-stabs': 'Тизер-стабы',
  'slam-on-the-one': 'Слэм в сильную долю',
  'submerge-emerge': 'Подводный фильтр',
  'eq-ghost-blend': 'Призрачный EQ-микс',
  'half-double-gearshift': 'Двойной / половинный темп',
  'filter-stutter-drop': 'Фильтр-чоппер',
  'tempo-ladder-ride': 'Разгон темпа',
  'riser-tension-hijack': 'Райзер-дроп',
  'phrase-bass-relay': 'Эстафета баса',
  'last-beat-dub': 'Даб-эхо последней доли',
  'vocal-accompaniment-bridge': 'Вокальный мост',
  beatmatch_blend: 'Сведение по битам',
  tempo_bridge: 'Мост темпа',
  echo_out: 'Эхо-выход',
  crossfade: 'Кроссфейд',
  fallback_crossfade: 'Плавный кроссфейд',
  skip_fade: 'Быстрый переход',
  gapless: 'Бесшовный переход',
};

const clampText = (value, max = 128, fallback = '') => {
  const text = String(value ?? '').trim() || fallback;
  if (!text) return '';
  const sliced = text.slice(0, max);
  // Discord Rich Presence rejects strings shorter than 2 characters.
  return sliced.length === 1 ? `${sliced} ` : sliced;
};

/** Resolves a Russian human-readable label for a DJ transition style ID or method. */
export function djStyleLabel(styleOrMethod) {
  if (typeof styleOrMethod !== 'string') return '';
  const trimmed = styleOrMethod.trim();
  if (!trimmed) return '';
  return DJ_STYLE_LABELS[trimmed] ?? trimmed;
}

/** Encodes a Discord IPC binary frame: UInt32LE(opcode) + UInt32LE(byteLen) + UTF-8 JSON. */
export function encodeIpcFrame(opcode, payload) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const body = Buffer.from(json, 'utf8');
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32LE(opcode >>> 0, 0);
  header.writeUInt32LE(body.length >>> 0, 4);
  return Buffer.concat([header, body]);
}

/** Decodes complete Discord IPC frames from an accumulated buffer, returning any trailing bytes. */
export function decodeIpcFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const opcode = buffer.readUInt32LE(offset);
    const length = buffer.readUInt32LE(offset + 4);
    if (length > 4 * 1024 * 1024) {
      return { frames, rest: Buffer.alloc(0) };
    }
    if (offset + 8 + length > buffer.length) break;
    const raw = buffer.subarray(offset + 8, offset + 8 + length).toString('utf8');
    let payload = raw;
    try { payload = JSON.parse(raw); } catch { /* leave raw string if malformed */ }
    frames.push({ opcode, payload });
    offset += 8 + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/** Builds a Discord Rich Presence activity payload from a playback snapshot and optional Listen Together room. */
export function buildActivity(trackState) {
  const room = normalizeRoom(trackState?.room);
  const hasTrack = Boolean(trackState && trackState.active !== false && (trackState.trackId || String(trackState.title ?? '').trim()));
  if (!hasTrack && !room) {
    return null;
  }

  let activity;
  if (!hasTrack && room) {
    activity = {
      type: 2,
      details: clampText(room.hostName ? `Хост: ${room.hostName}` : 'Совместное прослушивание', 128),
      state: clampText('Подбирают следующий трек в MORA', 128),
      assets: {
        large_image: 'mora_logo',
        large_text: 'MORA',
        small_image: 'play',
        small_text: 'Слушает в MORA',
      },
      instance: false,
    };
  } else {
    const title = clampText(trackState.title, 128, 'MORA');
    const artist = clampText(trackState.artist, 128, 'Неизвестный исполнитель');
    const playing = trackState.playing === true;
    if (!playing && trackState.showPaused === false && !room) {
      return null;
    }
    const showStyle = trackState.showStyle !== false;
    const showTimestamps = trackState.showTimestamps !== false;
    const blending = trackState.transition?.active === true;
    const rawStyle = trackState.transition?.styleName
      || trackState.transition?.styleId
      || trackState.activeDjStyle
      || trackState.transition?.method
      || '';
    const styleText = showStyle && blending ? djStyleLabel(rawStyle) : '';

    const coverUrl = typeof trackState.coverUrl === 'string' ? trackState.coverUrl.trim() : '';
    const largeImage = /^https:\/\//i.test(coverUrl) && coverUrl.length <= 256 ? coverUrl : 'mora_logo';

    const largeText = blending && styleText
      ? clampText(`MORA AutoMix · ${styleText}`, 128)
      : clampText(trackState.album, 128, 'MORA AutoMix');
    const smallImage = !playing ? 'pause' : blending ? 'mora_mix' : 'play';
    const smallText = !playing
      ? 'На паузе'
      : blending && styleText
        ? clampText(`Сведение: ${styleText}`, 128)
        : 'Слушает в MORA';
    const state = playing ? artist : clampText(`${artist} · На паузе`, 128);

    activity = {
      type: 2,
      details: title,
      state,
      assets: {
        large_image: largeImage,
        large_text: largeText,
        small_image: smallImage,
        small_text: smallText,
      },
      instance: false,
    };

    const duration = Number(trackState.duration);
    const position = Number(trackState.position);
    if (showTimestamps && playing && Number.isFinite(duration) && duration > 0 && Number.isFinite(position) && position >= 0) {
      const rate = Number.isFinite(trackState.speed) && trackState.speed > 0 ? trackState.speed : 1;
      const nowMs = Number.isFinite(trackState.now) ? trackState.now : Date.now();
      const clockOffsetMs = Number.isFinite(trackState.clockOffsetMs) ? trackState.clockOffsetMs : 0;
      const capturedAt = Number.isFinite(trackState.capturedAt) ? trackState.capturedAt : null;
      const elapsedSinceCapture = capturedAt !== null && nowMs > capturedAt ? (nowMs - capturedAt) / 1000 : 0;
      const effectivePos = position + elapsedSinceCapture * rate;
      const clampedPos = Math.max(0, Math.min(duration, effectivePos));
      const start = Math.floor((nowMs + clockOffsetMs) / 1000 - clampedPos / rate);
      const end = start + Math.max(1, Math.round(duration / rate));
      activity.timestamps = { start, end };
    }
  }

  if (room && room.open && trackState?.allowSecrets !== false) {
    const relayBase = room.relayUrl || DEFAULT_RELAY_URL;
    const customParam = room.relayUrl && room.relayUrl !== DEFAULT_RELAY_URL
      ? `?relay=${encodeURIComponent(room.relayUrl)}`
      : '';
    activity.buttons = [
      {
        label: 'Слушать вместе',
        url: `${relayBase}/join/${encodeURIComponent(room.code)}${customParam}`,
      },
    ];
  } else if (!room && trackState?.showGithub !== false && trackState?.allowSecrets !== false) {
    activity.buttons = [
      {
        label: 'MORA на GitHub',
        url: MORA_GITHUB_URL,
      },
    ];
  }

  return activity;
}

function activitySignature(activity) {
  if (!activity) return 'null';
  const { timestamps: _timestamps, ...rest } = activity;
  return JSON.stringify(rest);
}

const timestampDrift = (a, b) => {
  if (a === b) return 0;
  if (a === null || b === null) return Infinity;
  return Math.abs(a - b);
};

/** Zero-dependency Windows named-pipe Discord Rich Presence client. */
export class DiscordRpc {
  constructor(options = {}) {
    this.fallbackClientId = validClientId(process.env.MORA_DISCORD_CLIENT_ID) ? process.env.MORA_DISCORD_CLIENT_ID : MORA_CLIENT_ID;
    this.clientId = validClientId(options.clientId) ? options.clientId : this.fallbackClientId;
    this.enabled = options.enabled === true;
    this.connectFn = options.connect || net.createConnection;
    this.platform = options.platform ?? process.platform;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.onJoinRoom = typeof options.onJoinRoom === 'function' ? options.onJoinRoom : null;
    this.reconnectMinMs = options.reconnectMinMs ?? 5000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 60000;
    this.minUpdateIntervalMs = options.minUpdateIntervalMs ?? 4000;
    this.contentCoalesceMs = options.contentCoalesceMs ?? 200;
    this.nowFn = typeof options.now === 'function' ? options.now : Date.now;
    this.fetchFn = options.fetch === false
      ? null
      : (typeof options.fetch === 'function' ? options.fetch : (options.connect ? null : globalThis.fetch));
    this.clockSyncUrls = Array.isArray(options.clockSyncUrls)
      ? options.clockSyncUrls
      : ['https://discord.com/api/v10/gateway', 'https://api.github.com', 'https://ya.ru'];
    this.clockOffsetMs = 0;
    this.clockSyncedAt = 0;
    this.clockSyncing = false;

    this.socket = null;
    this.connecting = false;
    this.ready = false;
    this.closed = false;
    this.rxBuffer = Buffer.alloc(0);
    this.backoffMs = this.reconnectMinMs;
    this.reconnectTimer = null;
    this.connectGeneration = 0;
    this.lastTrackState = null;
    this.lastSentSig = null;
    this.pendingSig = null;
    this.contentChangedAt = 0;
    this.lastSentStart = null;
    this.lastSentEnd = null;
    this.lastWriteAt = 0;
    this.flushTimer = null;
    this.errorRetries = 0;
    this.secretsRejected = false;
    this.lastSentHasSecrets = false;
    this.loggedUnavailable = false;
    this.lastError = null;
    this.invalidClient = false;
    this.handshakeTimer = null;

    if (this.enabled) this.ensureConnected();
  }

  status() {
    return {
      state: !this.enabled ? 'off' : this.lastError || !this.clientId ? 'error' : this.ready ? 'connected' : 'connecting',
      error: this.enabled ? this.lastError ?? (!this.clientId ? 'Укажите Application ID приложения Discord' : null) : null,
    };
  }

  setClientId(id) {
    const clientId = validClientId(id) ? id : this.fallbackClientId;
    if (clientId === this.clientId) return;
    this.clearReconnect();
    this.clearFlushTimer();
    this.connectGeneration++;
    this.sendActivityPayload(null, false);
    this.teardownSocket(true);
    this.clientId = clientId;
    this.invalidClient = false;
    this.secretsRejected = false;
    this.lastSentHasSecrets = false;
    this.lastError = null;
    this.backoffMs = this.reconnectMinMs;
    this.ensureConnected();
  }

  setEnabled(enabled) {
    const next = enabled === true;
    if (this.enabled === next) return;
    this.enabled = next;
    if (!next) {
      this.clearReconnect();
      this.clearFlushTimer();
      this.connectGeneration++;
      this.sendActivityPayload(null, true);
      this.teardownSocket(true);
      this.backoffMs = this.reconnectMinMs;
      return;
    }
    this.backoffMs = this.reconnectMinMs;
    this.lastSentSig = null;
    this.lastSentStart = null;
    this.lastSentEnd = null;
    this.lastWriteAt = 0;
    this.errorRetries = 0;
    this.invalidClient = false;
    this.secretsRejected = false;
    this.lastSentHasSecrets = false;
    this.lastError = null;
    this.ensureConnected();
    void this.syncClockOffset();
    if (this.ready && this.lastTrackState) {
      this.flushActivity(true);
    }
  }

  async syncClockOffset(force = false) {
    if (!this.fetchFn || this.closed || this.clockSyncing) return;
    if (!force && this.clockSyncedAt > 0 && (this.nowFn() - this.clockSyncedAt) < 30 * 60 * 1000) return;
    this.clockSyncing = true;
    try {
      for (const url of this.clockSyncUrls) {
        if (this.closed) return;
        try {
          const t0 = this.nowFn();
          const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(4000)
            : undefined;
          const res = await this.fetchFn(url, signal ? { method: 'HEAD', signal } : { method: 'HEAD' });
          const t1 = this.nowFn();
          const dateHeader = res?.headers?.get?.('date');
          const serverMs = dateHeader ? Date.parse(dateHeader) : NaN;
          if (!Number.isFinite(serverMs)) continue;
          const mid = Math.round((t0 + t1) / 2);
          const rawOffset = serverMs - mid;
          const nextOffset = Math.abs(rawOffset) >= 3000 && Math.abs(rawOffset) < 86_400_000 ? rawOffset : 0;
          const changed = Math.abs(nextOffset - this.clockOffsetMs) >= 3000;
          this.clockOffsetMs = nextOffset;
          this.clockSyncedAt = t1;
          if (changed && this.ready && this.lastTrackState && !this.closed) {
            this.flushActivity(true);
          }
          return;
        } catch {
          // Try next endpoint if unreachable or timed out.
        }
      }
    } finally {
      this.clockSyncing = false;
    }
  }

  update(trackState) {
    if (trackState) {
      const capturedAt = Number.isFinite(trackState.now) ? trackState.now : this.nowFn();
      this.lastTrackState = { ...trackState, capturedAt };
    } else {
      this.lastTrackState = null;
    }
    this.errorRetries = 0;
    if (!this.enabled || this.closed) return;
    if (!this.ready) {
      this.ensureConnected();
      return;
    }
    void this.syncClockOffset();
    this.flushActivity(false);
  }

  flushActivity(force = false, fromTimer = false) {
    if (!this.enabled || !this.ready || !this.socket || this.socket.destroyed) return;
    const nowMs = this.nowFn();
    const stateForBuild = this.lastTrackState
      ? { ...this.lastTrackState, now: nowMs, clockOffsetMs: this.clockOffsetMs, allowSecrets: !this.secretsRejected }
      : null;
    const activity = buildActivity(stateForBuild);
    const sig = activitySignature(activity);
    const start = activity?.timestamps?.start ?? null;
    const end = activity?.timestamps?.end ?? null;
    const startDrift = timestampDrift(start, this.lastSentStart);
    const endDrift = timestampDrift(end, this.lastSentEnd);
    const contentChanged = sig !== this.lastSentSig;
    if (!force && !contentChanged && startDrift <= 2 && endDrift <= 2) {
      this.pendingSig = sig;
      this.contentChangedAt = 0;
      this.clearFlushTimer();
      return;
    }
    if (contentChanged && sig !== this.pendingSig) {
      this.pendingSig = sig;
      this.contentChangedAt = nowMs;
    }
    const elapsed = this.lastWriteAt > 0 ? nowMs - this.lastWriteAt : Infinity;
    if (!force && this.minUpdateIntervalMs > 0 && elapsed < this.minUpdateIntervalMs) {
      if (contentChanged) {
        const sinceChange = this.contentChangedAt > 0 ? nowMs - this.contentChangedAt : 0;
        const wait = Math.min(this.minUpdateIntervalMs - elapsed, Math.max(0, this.contentCoalesceMs - sinceChange));
        if (!fromTimer && wait === 0) {
          this.scheduleFlush(Math.min(this.contentCoalesceMs, this.minUpdateIntervalMs - elapsed));
          return;
        }
        if (wait > 0) {
          this.scheduleFlush(wait);
          return;
        }
      } else {
        this.scheduleFlush(this.minUpdateIntervalMs - elapsed);
        return;
      }
    }
    this.clearFlushTimer();
    this.lastSentHasSecrets = Boolean(activity?.secrets?.join || activity?.buttons?.length);
    this.sendActivityPayload(activity, false);
    this.lastWriteAt = nowMs;
    this.lastSentSig = sig;
    this.pendingSig = sig;
    this.contentChangedAt = 0;
    this.lastSentStart = start;
    this.lastSentEnd = end;
  }

  scheduleFlush(delayMs) {
    if (!this.enabled || this.closed || this.flushTimer) return;
    const wait = Math.max(10, Math.ceil(delayMs));
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushActivity(false, true);
    }, wait);
    this.flushTimer.unref?.();
  }

  clearFlushTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  sendSubscribeActivityJoin() {
    if (!this.socket || this.socket.destroyed || !this.ready) return;
    try {
      const frame = encodeIpcFrame(OP_FRAME, {
        cmd: 'SUBSCRIBE',
        evt: 'ACTIVITY_JOIN',
        nonce: randomUUID(),
      });
      this.socket.write(frame);
    } catch {
      this.teardownSocket(false);
      this.scheduleReconnect();
    }
  }

  sendActivityPayload(activity, forceWrite) {
    if (!this.socket || this.socket.destroyed || (!this.ready && !forceWrite)) return;
    try {
      const frame = encodeIpcFrame(OP_FRAME, {
        cmd: 'SET_ACTIVITY',
        args: { pid: process.pid, activity },
        nonce: randomUUID(),
      });
      this.socket.write(frame);
    } catch {
      this.teardownSocket(false);
      this.scheduleReconnect();
    }
  }

  ensureConnected() {
    if (!this.enabled || !this.clientId || this.invalidClient || this.closed || this.ready
      || this.connecting || this.socket || this.reconnectTimer) return;
    if (this.platform !== 'win32') return;
    this.clearReconnect();
    this.connecting = true;
    const generation = ++this.connectGeneration;
    void this.tryPipes(generation);
  }

  async tryPipes(generation) {
    for (let index = 0; index < 10; index++) {
      if (this.closed || !this.enabled || generation !== this.connectGeneration) {
        return;
      }
      const pipePath = `\\\\.\\pipe\\discord-ipc-${index}`;
      const socket = await this.openPipe(pipePath);
      if (socket) {
        if (this.closed || !this.enabled || generation !== this.connectGeneration) {
          try { socket.destroy(); } catch { /* ignore */ }
          return;
        }
        this.attachSocket(socket);
        return;
      }
    }
    this.connecting = false;
    if (!this.loggedUnavailable) {
      this.loggedUnavailable = true;
      this.lastError = 'Локальный Discord недоступен. Откройте приложение Discord на ПК';
      this.log('Discord IPC pipe not found; will retry with backoff');
    }
    this.scheduleReconnect();
  }

  openPipe(pipePath) {
    return new Promise(resolve => {
      let settled = false;
      let socket;
      const done = result => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      try {
        socket = this.connectFn(pipePath);
      } catch {
        done(null);
        return;
      }
      const timer = setTimeout(() => {
        try { socket.destroy(); } catch { /* ignore */ }
        done(null);
      }, 1500);
      timer.unref?.();
      socket.once('connect', () => {
        clearTimeout(timer);
        done(socket);
      });
      socket.once('error', () => {
        clearTimeout(timer);
        try { socket.destroy(); } catch { /* ignore */ }
        done(null);
      });
    });
  }

  attachSocket(socket) {
    this.socket = socket;
    this.connecting = false;
    this.ready = false;
    this.rxBuffer = Buffer.alloc(0);
    this.loggedUnavailable = false;
    this.lastError = null;
    this.handshakeTimer = setTimeout(() => {
      this.lastError = 'Discord не подтвердил подключение';
      this.teardownSocket(false);
      this.scheduleReconnect();
    }, 5000);
    this.handshakeTimer.unref?.();

    socket.on('data', chunk => {
      if (this.socket !== socket) return;
      this.rxBuffer = Buffer.concat([this.rxBuffer, Buffer.from(chunk)]);
      const { frames, rest } = decodeIpcFrames(this.rxBuffer);
      this.rxBuffer = rest;
      for (const frame of frames) {
        if (frame.opcode === OP_PING) {
          try { socket.write(encodeIpcFrame(OP_PONG, frame.payload)); }
          catch { this.teardownSocket(false); this.scheduleReconnect(); return; }
          continue;
        }
        if (frame.opcode === OP_CLOSE) {
          this.invalidClient = frame.payload?.code === 4000 && /client id/i.test(frame.payload?.message ?? '');
          this.lastError = this.invalidClient ? 'Discord отклонил Application ID' : 'Discord закрыл соединение';
          this.teardownSocket(false);
          if (!this.invalidClient) this.scheduleReconnect();
          return;
        }
        if (frame.opcode === OP_FRAME && frame.payload && typeof frame.payload === 'object') {
          if (frame.payload.evt === 'READY') {
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = null;
            this.ready = true;
            this.lastError = null;
            this.backoffMs = this.reconnectMinMs;
            this.lastSentSig = null;
            this.lastSentStart = null;
            this.lastSentEnd = null;
            this.lastWriteAt = 0;
            this.errorRetries = 0;
            this.secretsRejected = false;
            this.lastSentHasSecrets = false;
            void this.syncClockOffset();
            this.sendSubscribeActivityJoin();
            this.flushActivity(true);
          } else if (frame.payload.cmd === 'DISPATCH' && frame.payload.evt === 'ACTIVITY_JOIN') {
            const invite = decodeRoomJoinSecret(frame.payload.data?.secret);
            if (invite) {
              try { this.onJoinRoom?.(invite); } catch { /* ignore listener errors */ }
            }
          } else if (frame.payload.cmd === 'SET_ACTIVITY') {
            if (frame.payload.evt === 'ERROR') {
              const errMsg = String(frame.payload.data?.message ?? '');
              if (this.lastSentHasSecrets && !this.secretsRejected && /button|secret|party|payload/i.test(errMsg)) {
                this.secretsRejected = true;
                this.lastSentHasSecrets = false;
                this.lastSentSig = null;
                this.lastSentStart = null;
                this.lastSentEnd = null;
                this.flushActivity(true);
                return;
              }
              this.lastError = 'Discord отклонил публикацию статуса';
              this.lastSentSig = null;
              this.lastSentStart = null;
              this.lastSentEnd = null;
              if (this.errorRetries < 3) {
                this.errorRetries++;
                this.scheduleFlush(Math.max(this.minUpdateIntervalMs, 5000));
              }
            } else {
              this.lastError = null;
              this.errorRetries = 0;
            }
          }
        }
      }
    });

    socket.on('error', () => {
      // Handled silently on close to avoid log spam when Discord closes.
    });

    socket.on('close', () => {
      const wasActive = this.socket === socket;
      if (wasActive) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
        this.socket = null;
        this.ready = false;
        this.connecting = false;
        this.rxBuffer = Buffer.alloc(0);
        if (this.enabled && !this.closed) {
          this.scheduleReconnect();
        }
      }
    });

    try {
      socket.write(encodeIpcFrame(OP_HANDSHAKE, { v: 1, client_id: this.clientId }));
    } catch {
      this.teardownSocket(false);
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (!this.enabled || this.closed || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.reconnectMaxMs, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  teardownSocket(sendCloseFrame) {
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    this.clearFlushTimer();
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    this.connecting = false;
    this.rxBuffer = Buffer.alloc(0);
    if (!socket) return;
    if (sendCloseFrame && !socket.destroyed) {
      try { socket.write(encodeIpcFrame(OP_CLOSE, {})); } catch { /* ignore */ }
    }
    try { socket.destroy(); } catch { /* ignore */ }
  }

  async close() {
    this.closed = true;
    this.enabled = false;
    this.clearReconnect();
    this.clearFlushTimer();
    this.connectGeneration++;
    this.sendActivityPayload(null, false);
    this.teardownSocket(true);
  }
}
