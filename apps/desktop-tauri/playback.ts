import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../server/src/app.ts';
import { getSettings } from '../server/src/automix.ts';
import { kvSet } from '../server/src/db.ts';
import { DesktopPlayback } from './lib/desktop-playback.ts';
import { DiscordRpc } from './lib/discord-rpc.mjs';
import { RustAudio } from './lib/rust-audio.mjs';
import { WindowsMedia } from './lib/windows-media.mjs';
import { PlaybackRecovery, audioPreferences, audioOutputSettings } from './lib/recovery.mjs';
import type { DesktopAudioQuality } from '@automix/core';

/** The renderer can invoke only these playback operations; PCM credentials stay here. */
export async function createPlaybackHost(app: FastifyInstance, profile: string, resources: string,
  backend: () => { origin: string; accessToken: string; pcmToken: string },
  services: Pick<Services, 'events' | 'lib'> & Partial<Pick<Services, 'cfg' | 'db' | 'onRemoteCommand'>>) {
  const clients = new Map<import('node:http').ServerResponse, 'control' | 'waveform' | 'all'>();
  let waveformWanted = false;
  const setWaveform = () => {
    if (audio.process) void audio.command({ cmd: 'waveform', enabled: waveformWanted }).catch(console.error);
  };
  const syncWaveform = () => {
    const wanted = [...clients.values()].some(stream => stream !== 'control');
    if (wanted !== waveformWanted) {
      waveformWanted = wanted;
      setWaveform();
    }
  };
  const emit = (event: { type?: string; [key: string]: unknown }) => {
    const waveform = event.type === 'waveform';
    let line: string | undefined;
    for (const [client, stream] of clients) {
      if (waveform ? stream === 'control' : stream === 'waveform') continue;
      if (client.destroyed || client.writableLength > 256 * 1024) { client.destroy(); clients.delete(client); syncWaveform(); continue; }
      // Waveforms are disposable telemetry; backpressure is not a lost connection.
      if (!waveform || !client.writableNeedDrain) client.write(line ??= `data: ${JSON.stringify(event)}\n\n`);
    }
  };
  const file = path.join(profile, 'desktop.json');
  let settings: any;
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { settings = {}; }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
  const savedQuality = settings.audio?.quality;
  let audioQuality: DesktopAudioQuality = savedQuality === 'economy' || savedQuality === 'high' || savedQuality === 'lossless'
    ? savedQuality : settings.audio?.hires === true ? 'lossless' : 'high';
  if (services.cfg) services.cfg.desktopAudioQuality = audioQuality;
  settings.audio = { ...audioPreferences(settings.audio), quality: audioQuality,
    outputDevice: typeof settings.audio?.outputDevice === 'string' && settings.audio.outputDevice.length <= 4096 ? settings.audio.outputDevice : '' };
  const saveDesktopJson = () => {
    fs.mkdirSync(profile, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(settings, null, 2));
    fs.renameSync(temp, file);
  };
  const saveAudio = (values: object, device?: string) => {
    settings.audio = { ...settings.audio, ...audioPreferences(values), ...(device === undefined ? {} : { outputDevice: device }) };
    saveDesktopJson();
  };
  const readDesktopSettings = () => {
    if (services.db) {
      try {
        const current = getSettings(services.db);
        return {
          discordRpc: current.desktop?.discordRpc === true,
          discordClientId: current.desktop?.discordClientId,
          discordShowStyle: current.desktop?.discordShowStyle !== false,
          discordShowPaused: current.desktop?.discordShowPaused !== false,
          discordShowTimestamps: current.desktop?.discordShowTimestamps !== false,
          discordShowGithub: current.desktop?.discordShowGithub !== false,
          globalHotkeys: current.desktop?.globalHotkeys !== false,
        };
      } catch { /* fallback to desktop.json */ }
    }
    return {
      discordRpc: settings.discordRpc === true,
      discordClientId: typeof settings.discordClientId === 'string' ? settings.discordClientId as string : undefined,
      discordShowStyle: settings.discordShowStyle !== false,
      discordShowPaused: settings.discordShowPaused !== false,
      discordShowTimestamps: settings.discordShowTimestamps !== false,
      discordShowGithub: settings.discordShowGithub !== false,
      globalHotkeys: settings.globalHotkeys !== false,
    };
  };
  let lastDesktopSettings = readDesktopSettings();
  let activeRoom: {
    code: string;
    relayUrl?: string;
    memberCount?: number;
    maxMembers?: number;
    open?: boolean;
    hostName?: string;
  } | null = null;
  const discord = new DiscordRpc({
    enabled: lastDesktopSettings.discordRpc,
    clientId: lastDesktopSettings.discordClientId,
    onJoinRoom: (invite: { code: string; relayUrl?: string | null }) => {
      emit({ type: 'discord-room-join', code: invite.code, relayUrl: invite.relayUrl ?? '' });
    },
  });
  const recovery = new PlaybackRecovery(path.join(profile, 'playback-recovery.json'));
  let pending = recovery.begin();
  const restartFile = path.join(profile, 'playback-restart.json');
  let restartPaused: boolean | undefined = fs.existsSync(restartFile) ? true : undefined;
  try { const value = JSON.parse(fs.readFileSync(restartFile, 'utf8')); if (typeof value.paused === 'boolean') restartPaused = value.paused; } catch { /* no intentional restart */ }
  if (!pending) { restartPaused = undefined; try { fs.unlinkSync(restartFile); } catch { /* absent */ } }
  let checkpointTask: Promise<void> | undefined;
  let checkpointRequested = false;
  let closing = false;
  const checkpoint = (final = false) => {
    if (pending || (closing && !final)) return Promise.resolve();
    checkpointRequested = true;
    return checkpointTask ??= Promise.resolve().then(async () => {
      try {
        while (checkpointRequested) {
          checkpointRequested = false;
          try {
            const snapshot = playback.checkpointSnapshot();
            if (snapshot !== undefined) await recovery.checkpointAsync(snapshot, snapshot?.queueRevision);
          }
          catch (error) { console.error('playback checkpoint', error); }
        }
      } finally {
        checkpointTask = undefined;
      }
    });
  };
  const artworkFiles = new Set<string>();
  // Sweep stale smtc-<pid>-*.jpg/png files left over by terminated MORA sessions.
  void fs.promises.readdir(profile).then((entries) => Promise.all(entries.map((entry) => {
    const match = /^smtc-(\d+)-.+\.(?:jpg|png)$/i.exec(entry);
    if (!match || Number(match[1]) === process.pid) return;
    return fs.promises.unlink(path.join(profile, entry)).catch(() => {});
  }))).catch(() => {});
  let artworkAbort: AbortController | undefined;
  const artwork = async (coverUrl: string) => {
    artworkAbort?.abort();
    if (!/^\/api\/(?:covers\/[a-zA-Z0-9_.-]+|tracks\/[a-zA-Z0-9_-]+\/cover)$/.test(coverUrl)) return '';
    const abort = new AbortController(); artworkAbort = abort;
    const timeout = setTimeout(() => abort.abort(), 8000);
    try {
      const service = backend();
      const response = await fetch(`${service.origin}${coverUrl}`, { headers: { 'X-Access-Token': service.accessToken }, signal: abort.signal, redirect: 'error' });
      const type = response.headers.get('content-type')?.split(';')[0].toLowerCase();
      if (!response.ok || !['image/jpeg', 'image/png'].includes(type ?? '') || Number(response.headers.get('content-length')) > 4 * 1024 * 1024 || !response.body) return '';
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { abort.abort(); return ''; }
        chunks.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      const file = path.join(profile, `smtc-${process.pid}-${createHash('sha256').update(bytes).digest('hex')}.${type === 'image/png' ? 'png' : 'jpg'}`);
      await fs.promises.writeFile(file, bytes);
      artworkFiles.delete(file); artworkFiles.add(file);
      while (artworkFiles.size > 8) {
        const old = artworkFiles.values().next().value!; artworkFiles.delete(old);
        void fs.promises.unlink(old).catch(() => {});
      }
      return file;
    } catch { return ''; } finally { clearTimeout(timeout); }
  };
  const media = new WindowsMedia(path.join(resources, 'audio', 'mora-smtc.exe'), {
    command: (cmd: string) => {
      const action: Record<string, string> = { play: 'play', pause: 'pause', next: 'nexttrack', prev: 'previoustrack' };
      if (action[cmd]) void playback.command(action[cmd]).catch(console.error);
    },
    seek: (position: number) => void playback.command('seekto', position).catch(console.error),
    available: () => {}, artwork,
  });
  const trackMetaCache = new Map<string, { album: string; httpsCoverUrl: string }>();
  const resolveTrackMeta = (trackId: string | null) => {
    if (!trackId) return { album: '', httpsCoverUrl: '' };
    const cached = trackMetaCache.get(trackId);
    if (cached) return cached;
    let album = '';
    let httpsCoverUrl = '';
    try {
      const row = typeof services.lib.get === 'function' ? services.lib.get(trackId) : null;
      if (row?.album) album = row.album;
      const sources = typeof services.lib.sources === 'function' ? services.lib.sources(trackId) : [];
      for (const src of sources) {
        if (src.meta) {
          try {
            const meta = JSON.parse(src.meta);
            if (typeof meta?.coverUrl === 'string' && /^https:\/\//i.test(meta.coverUrl)) {
              httpsCoverUrl = meta.coverUrl;
              break;
            }
          } catch { /* malformed source meta */ }
        }
      }
    } catch { /* optional enrichment */ }
    const entry = { album, httpsCoverUrl };
    trackMetaCache.set(trackId, entry);
    if (trackMetaCache.size > 32) trackMetaCache.delete(trackMetaCache.keys().next().value!);
    return entry;
  };
  let lastRemotePushAt = 0;
  let lastRemoteKey = '';
  let lastRemotePos = 0;
  let remotePushInFlight = false;
  let remotePushQueued = false;
  let remotePushForce = false;
  const pushRemoteState = (force = false) => {
    if (closing || !app.hasRoute?.({ method: 'POST', url: '/api/remote/state' })) return;
    const snap = playback.snapshot();
    const key = JSON.stringify([snap.trackId, snap.title, snap.artist, snap.playing, snap.duration, snap.volume, snap.repeat, snap.activeDjStyle, snap.transition?.active ?? false]);
    const now = Date.now();
    const posJump = Math.abs(snap.position - lastRemotePos) > 1.5;
    const duePeriodic = snap.playing && (now - lastRemotePushAt >= 2000);
    if (!force && key === lastRemoteKey && !posJump && !duePeriodic) return;
    if (remotePushInFlight) {
      remotePushQueued = true;
      remotePushForce ||= force;
      return;
    }
    lastRemoteKey = key;
    lastRemotePos = snap.position;
    lastRemotePushAt = now;
    remotePushInFlight = true;
    const token = backend().accessToken;
    void app.inject({
      method: 'POST',
      url: '/api/remote/state',
      headers: { host: '127.0.0.1', ...(token ? { 'x-access-token': token } : {}) },
      payload: {
        trackId: snap.trackId,
        title: snap.title,
        artist: snap.artist,
        playing: snap.playing,
        positionSec: snap.position,
        durationSec: snap.duration,
        volume: snap.volume,
        repeat: snap.repeat,
      },
    }).then(response => {
      if (response.statusCode >= 400) lastRemoteKey = '';
    }, () => { lastRemoteKey = ''; }).finally(() => {
      remotePushInFlight = false;
      if (remotePushQueued && !closing) {
        const queuedForce = remotePushForce;
        remotePushQueued = false;
        remotePushForce = false;
        pushRemoteState(queuedForce);
      }
    });
  };
  let starvedSince = 0;
  const buildEnrichedSnapshot = () => {
    const snap = playback.snapshot();
    const outgoing = snap.transition?.active ? snap.transition.outgoing : undefined;
    const display = outgoing ?? snap;
    const meta = resolveTrackMeta(display.trackId);
    let playing = snap.playing;
    if (snap.starved && !snap.paused && !playing && snap.active) {
      starvedSince ||= Date.now();
      if (Date.now() - starvedSince < 2000) playing = true;
    } else {
      starvedSince = 0;
    }
    return {
      ...snap,
      trackId: display.trackId,
      title: display.title,
      artist: display.artist,
      album: display.album || meta.album,
      coverUrl: /^https:\/\//i.test(display.coverUrl) ? display.coverUrl : (meta.httpsCoverUrl || display.coverUrl),
      duration: display.duration,
      position: display.position,
      speed: snap.speed,
      playing,
      showStyle: lastDesktopSettings.discordShowStyle,
      showPaused: lastDesktopSettings.discordShowPaused,
      showTimestamps: lastDesktopSettings.discordShowTimestamps,
      showGithub: lastDesktopSettings.discordShowGithub,
      room: activeRoom,
      now: Date.now(),
    };
  };
  const syncPlaybackPresence = (forceRemote = false) => {
    if (closing) return;
    discord.update(buildEnrichedSnapshot());
    pushRemoteState(forceRemote);
  };
  const audio = new RustAudio(path.join(resources, 'audio', 'mora-audio.exe'), (event: any) => {
    playback.onEvent(event); media.audioEvent(event); emit(event);
  });
  const playback = new DesktopPlayback(audio, { backend,
    ready: rate => { media.reset(); media.start(rate); if (waveformWanted) setWaveform(); },
    track: track => media.track(track),
    snapshot: () => syncPlaybackPresence(false) });
  const syncDislikes = () => playback.applyDislikes(services.lib.dislikedTrackIds());
  // Library events arrive per track during imports; refresh once per burst.
  let reactionTimer: NodeJS.Timeout | undefined;
  const unsubscribeReactions = services.events.on(event => {
    if (event.type === 'library' && !reactionTimer) reactionTimer = setTimeout(() => { reactionTimer = undefined; void syncDislikes().catch(console.error); }, 100);
    if (event.type === 'settings') {
      const nextDesktop = readDesktopSettings();
      const formatChanged =
        nextDesktop.discordShowStyle !== lastDesktopSettings.discordShowStyle ||
        nextDesktop.discordShowPaused !== lastDesktopSettings.discordShowPaused ||
        nextDesktop.discordShowTimestamps !== lastDesktopSettings.discordShowTimestamps ||
        nextDesktop.discordShowGithub !== lastDesktopSettings.discordShowGithub;
      const rpcEnabledChanged = nextDesktop.discordRpc !== lastDesktopSettings.discordRpc;
      const hotkeysChanged = nextDesktop.globalHotkeys !== lastDesktopSettings.globalHotkeys;
      if (nextDesktop.discordClientId !== lastDesktopSettings.discordClientId) discord.setClientId(nextDesktop.discordClientId);
      if (rpcEnabledChanged) {
        discord.setEnabled(nextDesktop.discordRpc);
      }
      lastDesktopSettings = nextDesktop;
      if (nextDesktop.discordRpc && (formatChanged || rpcEnabledChanged)) {
        discord.update(buildEnrichedSnapshot());
      }
      if (hotkeysChanged) {
        emit({ type: 'desktop-settings', globalHotkeys: nextDesktop.globalHotkeys, discordRpc: nextDesktop.discordRpc });
      }
    }
  });
  await syncDislikes();
  await playback.setDevice(settings.audio.outputDevice);
  await playback.setHiRes(audioQuality === 'lossless');
  await playback.settings(audioOutputSettings(settings.audio));
  const timer = setInterval(() => { void checkpoint(); syncPlaybackPresence(false); }, 2000);
  timer.unref();

  let pendingRoomJoin: { code: string; relayUrl: string } | null = null;
  app.get<{ Querystring: { stream?: string } }>('/api/desktop/audio-events', async (request, reply) => {
    const stream = request.query.stream;
    const kind = stream === 'control' || stream === 'waveform' ? stream : 'all';
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    reply.raw.write(': connected\n\n');
    clients.set(reply.raw, kind);
    syncWaveform();
    reply.raw.on('close', () => { clients.delete(reply.raw); syncWaveform(); });
    if (pendingRoomJoin && (kind === 'control' || kind === 'all')) {
      const invite = pendingRoomJoin;
      pendingRoomJoin = null;
      reply.raw.write(`data: ${JSON.stringify({ type: 'discord-room-join', code: invite.code, relayUrl: invite.relayUrl })}\n\n`);
    }
  });
  app.get('/api/desktop/audio-devices', async () => audio.devices());
  app.post<{ Body: { device?: unknown } }>('/api/desktop/audio-start', async request => {
    if (playback.state().active) throw Error('Аудиопоток уже управляется нативным плеером');
    const device = request.body?.device ?? '';
    if (typeof device !== 'string' || device.length > 4096) throw Error('Некорректное устройство');
    media.reset(); const ready = await audio.start(device, audioQuality === 'lossless'); media.start(ready.sampleRate);
    if (waveformWanted) setWaveform();
    saveAudio({}, device); return ready;
  });
  app.post<{ Body: { cmd?: unknown; device?: unknown; L?: unknown; R?: unknown } }>('/api/desktop/audio-command', { bodyLimit: 1024 * 1024 }, async request => {
    const command = request.body;
    if (!command || typeof command.cmd !== 'string') throw Error('Некорректная аудиокоманда');
    if (command.cmd === 'output') {
      if (typeof command.device !== 'string' || command.device.length > 4096) throw Error('Некорректное устройство');
      await playback.setDevice(command.device); saveAudio({}, command.device); return null;
    }
    if (playback.state().active) throw Error('Используйте управление нативным плеером');
    if (!['load','length','unload','feed','feedVocal','disableVocals','resetVocals','nack','start','seek','pause','volume','tone','playback','gain','cue','arm','disarm','finish','tickRate','stop','suspend','resume'].includes(command.cmd)) throw Error('Недопустимая аудиокоманда');
    if (command.cmd === 'feed' || command.cmd === 'feedVocal') {
      if (!Array.isArray(command.L) || !Array.isArray(command.R) || command.L.length > 32768 || command.R.length > 32768) throw Error('Некорректный PCM');
      command.L = Float32Array.from(command.L); command.R = Float32Array.from(command.R);
    }
    await audio.command(command); return null;
  });
  app.post('/api/desktop/audio-stop', async () => { media.reset(); await playback.stop(); await checkpoint(); return null; });
  app.post<{ Body: unknown }>('/api/desktop/media-track', async request => { media.track(request.body); return null; });
  app.get('/api/desktop/settings', async () => {
    const desktopSettings = readDesktopSettings();
    return {
      closeToTray: settings.closeToTray !== false,
      dataDir: process.env.AUTOMIX_DATA_DIR,
      version: process.env.AUTOMIX_VERSION ?? '0.4.1',
      backend: 'ready',
      compact: false,
      compactOnTop: settings.compactOnTop !== false,
      discordRpc: desktopSettings.discordRpc,
      globalHotkeys: desktopSettings.globalHotkeys,
      audio: settings.audio,
    };
  });
  app.get('/api/desktop/audio-quality', async () => ({
    mode: audioQuality,
    sampleRate: playback.state().active ? playback.state().sampleRate : null,
  }));
  let qualityChange = Promise.resolve();
  app.post<{ Body: { mode?: unknown } }>('/api/desktop/audio-quality', async (request, reply) => {
    const mode = request.body?.mode;
    if (mode !== 'economy' && mode !== 'high' && mode !== 'lossless') return reply.code(400).send({ error: 'Некорректная настройка качества' });
    const change = qualityChange.then(async () => {
      if (services.cfg) services.cfg.desktopAudioQuality = mode;
      try {
        const sampleRate = await playback.setHiRes(mode === 'lossless');
        settings.audio.quality = mode;
        saveDesktopJson();
        audioQuality = mode;
        return { mode, sampleRate };
      } catch (error) {
        if (services.cfg) services.cfg.desktopAudioQuality = audioQuality;
        settings.audio.quality = audioQuality;
        if ((mode === 'lossless') !== (audioQuality === 'lossless')) await playback.setHiRes(audioQuality === 'lossless').catch(() => {});
        throw error;
      }
    });
    qualityChange = change.then(() => {}, () => {});
    try {
      return await change;
    } catch (error) { return reply.code(502).send({ error: (error as Error).message }); }
  });
  app.get('/api/desktop/discord-rpc', async () => discord.status());
  app.get('/api/desktop/appearance', async () => ({ config: settings.appearance ?? null }));
  app.post<{ Body: unknown }>('/api/desktop/appearance', { bodyLimit: 256 * 1024 }, async (request, reply) => {
    const config = request.body;
    if (!config || typeof config !== 'object' || Array.isArray(config) || !('version' in config) || (config.version !== 1 && config.version !== 2)) {
      return reply.code(400).send({ error: 'Некорректное оформление' });
    }
    settings.appearance = config;
    saveDesktopJson();
    return { ok: true };
  });
  app.post<{ Body: { enabled?: unknown } }>('/api/desktop/discord-rpc', async (request, reply) => {
    if (typeof request.body?.enabled !== 'boolean') {
      return reply.code(400).send({ error: 'Некорректное значение discordRpc' });
    }
    const enabled = request.body.enabled;
    settings.discordRpc = enabled;
    saveDesktopJson();
    if (services.db) {
      const current = getSettings(services.db);
      kvSet(services.db, 'settings', {
        ...current,
        version: 2,
        desktop: {
          discordRpc: enabled,
          globalHotkeys: current.desktop?.globalHotkeys ?? true,
        },
      });
      services.events.emit({ type: 'settings' });
    }
    lastDesktopSettings = { ...lastDesktopSettings, discordRpc: enabled };
    discord.setEnabled(enabled);
    if (enabled) discord.update(buildEnrichedSnapshot());
    return { ok: true, enabled, discordRpc: enabled };
  });
  app.post<{ Body: { room?: unknown } }>('/api/desktop/discord-room', async (request, reply) => {
    const raw = request.body?.room;
    if (raw === null || raw === undefined) {
      activeRoom = null;
    } else if (typeof raw === 'object' && !Array.isArray(raw)) {
      const r = raw as Record<string, unknown>;
      const code = typeof r.code === 'string' ? r.code.trim().toUpperCase() : '';
      if (!/^[A-Z0-9]{4,10}$/.test(code)) {
        return reply.code(400).send({ error: 'Некорректный код комнаты' });
      }
      activeRoom = {
        code,
        relayUrl: typeof r.relayUrl === 'string' ? r.relayUrl.trim() : undefined,
        memberCount: Number.isFinite(Number(r.memberCount)) ? Number(r.memberCount) : 1,
        maxMembers: Number.isFinite(Number(r.maxMembers)) ? Number(r.maxMembers) : 16,
        open: r.open !== false,
        hostName: typeof r.hostName === 'string' ? r.hostName.trim().slice(0, 64) : '',
      };
    } else {
      return reply.code(400).send({ error: 'Некорректные данные комнаты' });
    }
    if (lastDesktopSettings.discordRpc) {
      discord.update(buildEnrichedSnapshot());
    }
    return { ok: true, room: activeRoom };
  });
  const operations: Record<string, (...args: any[]) => Promise<unknown> | unknown> = {
    startStation: (station, config) => playback.startStation(station, config),
    setStation: (station, context, queueToken) => playback.setStation(station, context, typeof queueToken === 'string' ? queueToken : undefined),
    startSource: (entry, config) => playback.startSource(entry, config),
    prepareQueue: (from, entries, previousId, loop, replaceFuture, manifest, queueToken) =>
      playback.prepareQueue(from, entries, previousId, loop, replaceFuture, manifest, queueToken),
    settings: values => playback.settings(values), stop: () => playback.stop(),
    state: revision => playback.state(typeof revision === 'string' ? revision : undefined),
    command: (action, position) => playback.command(action, position),
  };
  app.post<{ Params: { operation: string }; Body: unknown }>('/api/desktop/native-mix/:operation', { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    const operation = request.params.operation;
    if (!Object.hasOwn(operations, operation) || !Array.isArray(request.body) || request.body.length > (operation === 'prepareQueue' ? 7 : 6))
      return reply.code(400).send({ error: 'Некорректная команда' });
    const args = request.body;
    let result;
    // The bridge shows `error`; Fastify's default 500 would hide the reason behind "Internal Server Error".
    try { result = await operations[operation](...args); }
    catch (e) { return reply.code(502).send({ error: (e as Error).message || 'Ошибка воспроизведения' }); }
    if (operation === 'startSource' || operation === 'startStation') saveAudio(args[1]);
    if (operation === 'settings') saveAudio(args[0]);
    if (operation === 'stop') { media.reset(); await checkpoint(); }
    else if (operation !== 'state' && operation !== 'settings') void checkpoint();
    return result ?? null;
  });
  const resolveRecovery = async (restore: boolean) => {
    if (pending && restore) {
      const restoredSettings = Object.assign({}, pending.settings, audioOutputSettings(settings.audio), restartPaused === undefined ? {} : { paused: restartPaused });
      await playback.restoreRecovery({ ...pending, device: settings.audio.outputDevice, settings: restoredSettings });
    }
    pending = null;
    // A declined recovery must be cleared on disk even if playback stayed idle.
    await checkpoint();
    restartPaused = undefined;
    try { fs.unlinkSync(restartFile); } catch { /* absent on normal recovery */ }
  };
  app.get('/api/desktop/recovery', async () => ({ pending: !!pending }));
  app.post<{ Body: { restore?: unknown } }>('/api/desktop/recovery', async (request, reply) => {
    if (typeof request.body?.restore !== 'boolean') return reply.code(400).send({ error: 'Некорректный ответ' });
    await resolveRecovery(request.body.restore);
    return { pending: false };
  });
  const toggleReaction = async (kind: 'like' | 'dislike') => {
    const trackId = playback.state().currentTrack?.trackId;
    if (!trackId) return { ok: false, trackId: null, value: 0 };
    const currentVal = typeof services.lib.trackDTO === 'function'
      ? (services.lib.trackDTO(trackId)?.reaction ?? 0)
      : (services.db
        ? ((services.db.prepare('SELECT value FROM reactions WHERE track_id = ?').get(trackId) as { value: number } | undefined)?.value ?? 0)
        : 0);
    const wanted = kind === 'like' ? 1 : -1;
    const nextValue = currentVal === wanted ? 0 : wanted;
    const token = backend().accessToken;
    const response = await app.inject({
      method: 'POST',
      url: `/api/tracks/${encodeURIComponent(trackId)}/reaction`,
      headers: { host: '127.0.0.1', ...(token ? { 'x-access-token': token } : {}) },
      payload: { value: nextValue },
    });
    if (response.statusCode === 200) {
      if (nextValue === -1) void syncDislikes().catch(console.error);
      return response.json();
    }
    if (response.statusCode === 404 && services.db) {
      if (nextValue === 0) services.db.prepare('DELETE FROM reactions WHERE track_id = ?').run(trackId);
      else services.db.prepare('INSERT INTO reactions(track_id, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(track_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(trackId, nextValue, Date.now());
      services.events.emit({ type: 'library', reason: 'reaction', trackId });
      if (nextValue === -1) void syncDislikes().catch(console.error);
      return { ok: true, value: nextValue };
    }
    throw Error(`Не удалось обновить реакцию (${response.statusCode})`);
  };
  const dispatchRemoteCommand = async (cmd: string, value?: unknown) => {
    switch (cmd) {
      case 'play': return await playback.command('play');
      case 'pause': return await playback.command('pause');
      case 'toggle': return await playback.command(playback.state().playing ? 'pause' : 'play');
      case 'next': return await playback.command('nexttrack');
      case 'prev': return await playback.command('previoustrack');
      case 'mixnow': return await playback.command('mixnow', value as any);
      case 'seek': {
        const raw = typeof value === 'number'
          ? value
          : value && typeof value === 'object'
            ? Number((value as { position?: unknown; positionSec?: unknown }).position ?? (value as { positionSec?: unknown }).positionSec)
            : Number(value);
        if (!Number.isFinite(raw) || raw < 0) throw Error('Некорректная позиция');
        return await playback.command('seekto', raw);
      }
      case 'like': return await toggleReaction('like');
      case 'dislike': return await toggleReaction('dislike');
      case 'volume': {
        const raw = typeof value === 'number'
          ? value
          : Number((value as { volume?: unknown } | undefined)?.volume);
        if (!Number.isFinite(raw)) throw Error('Некорректная громкость');
        const clamped = Math.max(0, Math.min(1, raw));
        if (clamped > 0.001) lastNonZeroVolume = clamped;
        await playback.settings({ userVolume: clamped, volume: clamped });
        return playback.state();
      }
      default:
        throw Error(`Неизвестная команда: ${cmd}`);
    }
  };
  services.onRemoteCommand = async (cmd, value) => {
    const result = await dispatchRemoteCommand(cmd, value);
    syncPlaybackPresence(true);
    return result;
  };
  let lastNonZeroVolume = 1;
  return {
    hasRecovery: () => !!pending,
    resolveRecovery,
    transport: (command: string, value?: unknown) => {
      if (command === 'like' || command === 'dislike') {
        void toggleReaction(command).catch(console.error);
        return;
      }
      if (command === 'mute') {
        const cur = playback.snapshot().volume ?? 1;
        if (cur > 0.001) {
          lastNonZeroVolume = cur;
          void playback.settings({ userVolume: 0, volume: 0 }).catch(console.error);
        } else {
          const restored = lastNonZeroVolume > 0.05 ? lastNonZeroVolume : 0.75;
          void playback.settings({ userVolume: restored, volume: restored }).catch(console.error);
        }
        return;
      }
      const volMatch = /^vol-(100|75|50|25)$/.exec(command);
      if (volMatch) {
        const nextVol = Number(volMatch[1]) / 100;
        lastNonZeroVolume = nextVol;
        void playback.settings({ userVolume: nextVol, volume: nextVol }).catch(console.error);
        return;
      }
      if (command === 'mixnow') {
        void playback.command('mixnow', value as any).catch(console.error);
        return;
      }
      const actions: Record<string, string> = { toggle: playback.state().playing ? 'pause' : 'play', play: 'play', pause: 'pause', next: 'nexttrack', prev: 'previoustrack' };
      if (Object.hasOwn(actions, command)) void playback.command(actions[command]).catch(console.error);
    },
    suspend: () => {
      if (playback.state().active) void playback.command('pause').catch(console.error);
      else if (audio.process) void audio.command({ cmd: 'pause', paused: true }).catch(console.error);
    },
    joinRoom: (code: string, relayUrl = '') => {
      const clean = code.trim().toUpperCase();
      if (!clean) return;
      const hasControlClient = [...clients.values()].some((kind) => kind === 'control' || kind === 'all');
      if (hasControlClient) {
        emit({ type: 'discord-room-join', code: clean, relayUrl });
      } else {
        pendingRoomJoin = { code: clean, relayUrl };
      }
    },
    close: async (preserve = false) => {
      closing = true;
      services.onRemoteCommand = undefined;
      unsubscribeReactions(); clearTimeout(reactionTimer);
      clearInterval(timer);
      artworkAbort?.abort();
      for (const client of clients.keys()) client.end();
      if (preserve) {
        await checkpoint(true);
        if (playback.recoverySnapshot()) {
          fs.writeFileSync(`${restartFile}.tmp`, JSON.stringify({ paused: !playback.state().playing }));
          fs.renameSync(`${restartFile}.tmp`, restartFile);
        }
      }
      await Promise.allSettled([playback.stop(), media.stop(), discord.close()]);
      if (!preserve) {
        await checkpointTask;
        await recovery.clean(); try { fs.unlinkSync(restartFile); } catch { /* no pending restart */ }
      }
      for (const file of artworkFiles) { try { fs.unlinkSync(file); } catch { /* optional artwork */ } }
    },
  };
}
