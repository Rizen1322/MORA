import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  AudioPlayer,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnection,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioResource,
} from '@discordjs/voice';
import {
  ChannelType,
  Client,
  GatewayIntentBits,
  type REST,
  Routes,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type Interaction,
  type Message,
  type StringSelectMenuInteraction,
  type TextBasedChannel,
} from 'discord.js';
import type { Services } from '../app.ts';
import { kvGet, kvSet, q } from '../db.ts';
import type { RemoteQueueItem, RemoteState } from '../routes/lan-sync.ts';
import { buildSlashCommands, parseTimeToSec } from './commands.ts';
import { PcmCacheStream, openTrackPcm } from './pcm-stream.ts';
import { buildNowPlayingMessage, buildQueueMessage, formatDuration } from './player-ui.ts';
import type {
  DiscordBotConfig,
  DiscordBotConfigView,
  DiscordBotStatus,
  DiscordGuildInfo,
} from './types.ts';

const KV_KEY = 'discord.bot';

const DEFAULT_CONFIG: DiscordBotConfig = {
  enabled: false,
  token: '',
  clientId: '',
  guildId: '',
  syncWithMora: true,
  muteLocalInDiscord: false,
  stay247: false,
  volume: 100,
  idleDisconnectMin: 5,
};

interface StandaloneState {
  queue: RemoteQueueItem[];
  index: number;
  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
  waveActive: boolean;
  waveSource: 'own' | 'yandex' | 'online';
  waveSession: string[];
  yandexSessionId?: string;
  yandexBatchId?: string | null;
  contextLabel: string;
}

function discordNetworkError(error: unknown): boolean {
  const codes = ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'];
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    if (codes.includes((error as NodeJS.ErrnoException).code ?? '')) return true;
  }
  return false;
}

export class DiscordBotService {
  private config: DiscordBotConfig;
  private client: Client | null = null;
  private state: 'off' | 'starting' | 'ready' | 'error' = 'off';
  private error: string | null = null;
  private connection: VoiceConnection | null = null;
  private audioPlayer: AudioPlayer;
  private activeResource: AudioResource | null = null;
  private activeStream: PcmCacheStream | null = null;
  private connectedGuildId: string | null = null;
  private connectedChannelId: string | null = null;
  private textChannelId: string | null = null;
  private npMessage: Message | null = null;
  private npTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastNpEditAt = 0;

  // Current Discord playback tracking
  private currentTrackId: string | null = null;
  private currentTitle = '';
  private currentArtist = '';
  private currentDurationSec = 0;
  private currentPlaying = false;
  private playbackAnchorSec = 0;
  private playbackAnchorAt = 0;
  private replacingTrack = false;
  private playSeq = 0;
  private loadingTrackId: string | null = null;
  private lastPlayStartAt = 0;
  private pcmChunks = 0;
  private peakLevel = 0;
  private lastEvent: string | null = null;

  private standalone: StandaloneState = {
    queue: [],
    index: -1,
    shuffle: false,
    repeat: 'off',
    waveActive: false,
    waveSource: 'own',
    waveSession: [],
    contextLabel: 'MORA',
  };

  private unsubEvents: (() => void) | null = null;

  constructor(private readonly s: Services) {
    const saved = kvGet<Partial<DiscordBotConfig>>(s.db, KV_KEY, {});
    this.config = {
      ...DEFAULT_CONFIG,
      ...saved,
      token: typeof saved.token === 'string' ? saved.token : '',
      clientId: typeof saved.clientId === 'string' ? saved.clientId : (process.env.DISCORD_CLIENT_ID ?? ''),
      guildId: typeof saved.guildId === 'string' ? saved.guildId : (process.env.DISCORD_GUILD_ID ?? ''),
      volume: typeof saved.volume === 'number' && Number.isFinite(saved.volume) ? Math.max(0, Math.min(150, saved.volume)) : 100,
    };

    if (!this.config.token && process.env.DISCORD_BOT_TOKEN) {
      this.config.enabled = true;
    }

    this.audioPlayer = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
    });

    this.audioPlayer.on(AudioPlayerStatus.Idle, (_oldState, newState) => {
      if (newState.status !== AudioPlayerStatus.Idle) return;
      if (this.replacingTrack) return;
      this.currentPlaying = false;
      this.playbackAnchorSec = 0;
      if (!this.isMoraUiActive() && this.connectedChannelId) {
        void this.standaloneAdvance(1);
      } else {
        this.scheduleIdleLeave();
        void this.refreshNowPlayingMessage(true);
      }
      this.emitStatus();
    });

    this.audioPlayer.on('error', (err) => {
      this.error = `Ошибка аудиоплеера: ${err.message}`;
      this.emitStatus();
    });

    this.unsubEvents = s.events.on((e) => {
      if (e.type === 'remote-state') {
        void this.onRemoteState(e.state);
      }
    });
  }

  private effectiveToken(): { token: string; source: 'saved' | 'env' | 'none' } {
    if (this.config.token.trim()) return { token: this.config.token.trim(), source: 'saved' };
    const env = (process.env.DISCORD_BOT_TOKEN ?? '').trim();
    if (env) return { token: env, source: 'env' };
    return { token: '', source: 'none' };
  }

  isConnectedToVoice(): boolean {
    return !!(this.connection && this.connectedChannelId);
  }

  getConfigView(): DiscordBotConfigView {
    const { token: _t, ...rest } = this.config;
    const eff = this.effectiveToken();
    return {
      ...rest,
      hasToken: eff.source !== 'none',
      tokenSource: eff.source,
    };
  }

  private isMoraUiActive(): boolean {
    if (!this.config.syncWithMora) return false;
    const rs = this.s.getRemoteState?.();
    return !!rs && rs.updatedAt > 0 && Date.now() - rs.updatedAt < 25_000;
  }

  private getEstimatedPositionSec(): number {
    if (!this.currentTrackId) return 0;
    if (!this.currentPlaying || this.playbackAnchorAt <= 0) return this.playbackAnchorSec;
    const elapsed = Math.max(0, (Date.now() - this.playbackAnchorAt) / 1000);
    return this.currentDurationSec > 0
      ? Math.min(this.currentDurationSec, this.playbackAnchorSec + elapsed)
      : this.playbackAnchorSec + elapsed;
  }

  getStatus(): DiscordBotStatus {
    const user = this.client?.user;
    const guild = this.connectedGuildId ? this.client?.guilds.cache.get(this.connectedGuildId) : undefined;
    const channel = this.connectedChannelId ? guild?.channels.cache.get(this.connectedChannelId) : undefined;
    const listeners = channel && channel.isVoiceBased()
      ? channel.members.filter((m) => !m.user.bot).size
      : 0;
    const clientId = user?.id ?? (this.config.clientId.trim() || null);
    const inviteUrl = clientId
      ? `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&permissions=36752384&integration_type=0&scope=bot%20applications.commands`
      : null;

    const rs = this.s.getRemoteState?.();
    const syncActive = this.isMoraUiActive();
    const activeTrackId = syncActive ? (rs?.trackId ?? this.currentTrackId) : this.currentTrackId;

    return {
      enabled: this.config.enabled,
      state: this.state,
      error: this.error,
      botTag: user?.tag ?? null,
      botId: user?.id ?? null,
      botAvatar: user?.displayAvatarURL({ size: 128 }) ?? null,
      inviteUrl,
      connected: this.isConnectedToVoice(),
      guildId: this.connectedGuildId,
      guildName: guild?.name ?? null,
      channelId: this.connectedChannelId,
      channelName: channel?.name ?? null,
      listeners,
      syncWithMora: this.config.syncWithMora,
      muteLocalInDiscord: this.config.muteLocalInDiscord,
      stay247: this.config.stay247,
      volume: this.config.volume,
      mode: syncActive ? 'sync' : 'standalone',
      nowPlaying: activeTrackId
        ? {
            trackId: activeTrackId,
            title: (syncActive ? rs?.title : this.currentTitle) || this.currentTitle || 'Без названия',
            artist: (syncActive ? rs?.artist : this.currentArtist) || this.currentArtist || '',
            positionSec: syncActive && rs ? rs.positionSec : this.getEstimatedPositionSec(),
            durationSec: (syncActive && rs?.durationSec ? rs.durationSec : this.currentDurationSec) || 0,
            playing: syncActive && rs ? rs.playing : this.currentPlaying,
            sourceLabel: syncActive ? rs?.contextLabel : this.standalone.contextLabel,
          }
        : null,
      diagnostics: (() => {
        const connState = this.connection?.state as { status?: string; networking?: { state?: { dave?: { protocolVersion?: number; session?: { ready?: boolean } } } } } | undefined;
        const dave = connState?.networking?.state?.dave;
        return {
          voiceState: connState?.status ?? 'disconnected',
          playerState: this.audioPlayer.state.status,
          pcmChunks: this.pcmChunks,
          peakLevel: Math.round(this.peakLevel * 100),
          daveVersion: dave?.protocolVersion ?? 0,
          daveReady: !!dave?.session?.ready,
          udpPing: this.connection?.ping.udp ?? null,
          lastEvent: this.lastEvent,
        };
      })(),
    };
  }

  private emitStatus(): void {
    this.s.events.emit({ type: 'discord-bot', status: this.getStatus() });
  }

  async updateConfig(patch: Partial<DiscordBotConfig> & { clearToken?: boolean }): Promise<DiscordBotConfigView> {
    const prevToken = this.effectiveToken().token;
    const prevGuildId = this.config.guildId;
    const next: DiscordBotConfig = {
      ...this.config,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(patch.clearToken ? { token: '' } : typeof patch.token === 'string' && patch.token.trim() ? { token: patch.token.trim() } : {}),
      ...(typeof patch.clientId === 'string' ? { clientId: patch.clientId.trim() } : {}),
      ...(typeof patch.guildId === 'string' ? { guildId: patch.guildId.trim() } : {}),
      ...(typeof patch.syncWithMora === 'boolean' ? { syncWithMora: patch.syncWithMora } : {}),
      ...(typeof patch.muteLocalInDiscord === 'boolean' ? { muteLocalInDiscord: patch.muteLocalInDiscord } : {}),
      ...(typeof patch.stay247 === 'boolean' ? { stay247: patch.stay247 } : {}),
      ...(typeof patch.volume === 'number' && Number.isFinite(patch.volume)
        ? { volume: Math.max(0, Math.min(150, Math.round(patch.volume))) }
        : {}),
      ...(typeof patch.idleDisconnectMin === 'number' && Number.isFinite(patch.idleDisconnectMin)
        ? { idleDisconnectMin: Math.max(1, Math.min(120, Math.round(patch.idleDisconnectMin))) }
        : {}),
    };
    this.config = next;
    kvSet(this.s.db, KV_KEY, next);
    this.applyVolume(next.volume);

    const nextToken = this.effectiveToken().token;
    const needRestart = this.state === 'ready' || this.state === 'starting'
      ? nextToken !== prevToken || next.guildId !== prevGuildId || !next.enabled
      : next.enabled && !!nextToken;

    if (needRestart) {
      await this.stop();
      if (next.enabled && nextToken) {
        void this.start();
      }
    } else if (next.syncWithMora && this.isConnectedToVoice()) {
      const rs = this.s.getRemoteState?.();
      if (rs) void this.onRemoteState(rs);
    }

    this.emitStatus();
    return this.getConfigView();
  }

  shouldAutoStart(): boolean {
    return this.config.enabled && !!this.effectiveToken().token;
  }

  async start(): Promise<void> {
    if (this.state === 'starting' || this.state === 'ready') return;
    const { token } = this.effectiveToken();
    if (!token) {
      this.state = 'error';
      this.error = 'Укажите токен бота Discord в настройках или DISCORD_BOT_TOKEN в .env';
      this.emitStatus();
      return;
    }

    this.state = 'starting';
    this.error = null;
    this.emitStatus();

    await this.login(token, false);
  }

  private async login(token: string, usePtb: boolean): Promise<void> {
    const client = new Client({
      ...(usePtb ? { rest: { api: 'https://ptb.discord.com/api' } } : {}),
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });
    this.client = client;

    client.once('clientReady', async (readyClient) => {
      if (this.client !== client) return;
      this.state = 'ready';
      this.error = null;
      try {
        await this.registerCommands(readyClient.user.id, client.rest);
      } catch (err) {
        this.error = `Команды не зарегистрированы: ${(err as Error).message}`;
      }
      this.emitStatus();
    });

    client.on('interactionCreate', (interaction) => {
      void this.handleInteraction(interaction);
    });

    client.on('voiceStateUpdate', (oldState, newState) => {
      if (!this.connectedChannelId) return;
      const relevant = oldState.channelId === this.connectedChannelId || newState.channelId === this.connectedChannelId;
      if (!relevant) return;

      const botId = this.client?.user?.id;
      if (botId && newState.id === botId && !newState.channelId) {
        this.cleanupVoice();
        this.emitStatus();
        return;
      }

      if (!this.config.stay247) {
        const guild = this.connectedGuildId ? this.client?.guilds.cache.get(this.connectedGuildId) : undefined;
        const ch = guild?.channels.cache.get(this.connectedChannelId);
        if (ch && ch.isVoiceBased()) {
          const humans = ch.members.filter((m) => !m.user.bot).size;
          if (humans === 0) {
            this.scheduleIdleLeave(60_000);
          } else {
            this.clearIdleLeave();
          }
        }
      }
      this.emitStatus();
    });

    client.on('error', (err) => {
      if (this.client !== client) return;
      this.error = err.message;
      this.emitStatus();
    });

    try {
      await client.login(token);
    } catch (err) {
      if (this.client !== client) return;
      try {
        await client.destroy();
      } catch {
        // ignore
      }
      if (this.client !== client) return;
      this.client = null;
      const network = discordNetworkError(err);
      // Retry only transport failures, never invalid credentials, certificate errors or rate limits.
      if (network && !usePtb) return this.login(token, true);
      this.state = 'error';
      this.error = network
        ? 'Не удалось подключиться к Discord. Проверьте доступ к discord.com, ptb.discord.com и gateway.discord.gg через вашу сеть или VPN.'
        : 'Ошибка входа Discord: ' + (err as Error).message;
      this.emitStatus();
    }
  }

  async stop(): Promise<void> {
    this.clearTimers();
    this.cleanupVoice();
    const client = this.client;
    this.client = null;
    this.state = 'off';
    this.error = null;
    if (client) {
      try {
        await client.destroy();
      } catch {
        // ignore
      }
    }
    this.emitStatus();
  }

  async dispose(): Promise<void> {
    this.unsubEvents?.();
    this.unsubEvents = null;
    await this.stop();
  }

  private async registerCommands(applicationId: string, rest: REST): Promise<void> {

    const body = buildSlashCommands();
    const guildId = this.config.guildId.trim();
    if (guildId && /^\d{17,20}$/.test(guildId)) {
      await rest.put(Routes.applicationGuildCommands(applicationId, guildId), { body });
    } else {
      await rest.put(Routes.applicationCommands(applicationId), { body });
    }
  }

  listGuilds(): DiscordGuildInfo[] {
    if (!this.client || this.state !== 'ready') return [];
    return this.client.guilds.cache.map((g: Guild) => ({
      id: g.id,
      name: g.name,
      iconUrl: g.iconURL({ size: 64 }),
      channels: g.channels.cache
        .filter((ch) => ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice)
        .map((ch) => ({
          id: ch.id,
          name: ch.name,
          userCount: ch.isVoiceBased() ? ch.members.filter((m) => !m.user.bot).size : 0,
          isStage: ch.type === ChannelType.GuildStageVoice,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }));
  }

  async joinChannel(guildId: string, channelId: string, textChannelId?: string): Promise<DiscordBotStatus> {
    if (!this.client || this.state !== 'ready') {
      throw new Error('Бот Discord не запущен');
    }
    const guild = this.client.guilds.cache.get(guildId) ?? await this.client.guilds.fetch(guildId);
    if (!guild) throw new Error('Сервер Discord не найден');
    const channel = guild.channels.cache.get(channelId) ?? await guild.channels.fetch(channelId);
    if (!channel || !channel.isVoiceBased()) {
      throw new Error('Голосовой канал не найден');
    }

    if (this.connection && (this.connectedGuildId !== guildId || this.connectedChannelId !== channelId)) {
      this.cleanupVoice();
    }

    this.connectedGuildId = guild.id;
    this.connectedChannelId = channel.id;
    if (textChannelId) this.textChannelId = textChannelId;

    const conn = joinVoiceChannel({
      channelId: channel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false,
      debug: true,
    });
    this.connection = conn;

    conn.on('stateChange', (_oldState, newState) => {
      this.lastEvent = `Voice: ${newState.status}`;
      this.emitStatus();
    });

    conn.on('debug', (msg) => {
      if (msg.includes('error') || msg.includes('Error') || msg.includes('4017') || msg.includes('DAVE') || msg.includes('transition') || msg.includes('ready')) {
        this.lastEvent = msg.slice(0, 140);
      }
    });

    conn.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
          entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (this.connection === conn) {
          this.cleanupVoice();
          this.emitStatus();
        }
      }
    });

    conn.on('error', (err) => {
      this.error = `Ошибка голосового соединения: ${err.message}`;
      this.lastEvent = this.error;
      this.emitStatus();
    });

    conn.subscribe(this.audioPlayer);
    this.startNpTimer();
    this.clearIdleLeave();

    try {
      await entersState(conn, VoiceConnectionStatus.Ready, 15_000);
      this.lastEvent = 'Голосовое соединение готово';
    } catch {
      this.lastEvent = `Ожидание голоса (${conn.state.status})`;
    }

    if (this.config.syncWithMora) {
      const rs = this.s.getRemoteState?.();
      if (rs?.trackId) {
        void this.onRemoteState(rs);
      }
    }

    this.emitStatus();
    return this.getStatus();
  }

  leaveChannel(): DiscordBotStatus {
    this.cleanupVoice();
    this.emitStatus();
    return this.getStatus();
  }

  setVolume(percent: number): number {
    const clamped = Math.max(0, Math.min(150, Math.round(percent)));
    this.config.volume = clamped;
    kvSet(this.s.db, KV_KEY, this.config);
    this.applyVolume(clamped);
    this.emitStatus();
    return clamped;
  }

  private applyVolume(percent: number): void {
    if (this.activeResource?.volume) {
      this.activeResource.volume.setVolume(Math.max(0, Math.min(1.5, percent / 100)));
    }
  }

  private cleanupVoice(): void {
    this.clearTimers();
    this.replacingTrack = true;
    try {
      this.audioPlayer.stop(true);
    } catch {
      // ignore
    }
    this.replacingTrack = false;
    this.destroyActiveStream();
    if (this.connection) {
      try {
        this.connection.destroy();
      } catch {
        // ignore
      }
      this.connection = null;
    }
    this.connectedGuildId = null;
    this.connectedChannelId = null;
    this.currentTrackId = null;
    this.currentTitle = '';
    this.currentArtist = '';
    this.currentDurationSec = 0;
    this.currentPlaying = false;
    this.playbackAnchorSec = 0;
    this.playbackAnchorAt = 0;
    this.npMessage = null;
  }

  private destroyActiveStream(): void {
    if (this.activeStream) {
      try {
        this.activeStream.destroy();
      } catch {
        // ignore
      }
      this.activeStream = null;
    }
    this.activeResource = null;
  }

  private clearTimers(): void {
    if (this.npTimer) {
      clearInterval(this.npTimer);
      this.npTimer = null;
    }
    this.clearIdleLeave();
  }

  private startNpTimer(): void {
    if (this.npTimer) clearInterval(this.npTimer);
    this.npTimer = setInterval(() => {
      if (this.currentPlaying && this.npMessage) {
        void this.refreshNowPlayingMessage(false);
      }
    }, 12_000);
  }

  private clearIdleLeave(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleLeave(customMs?: number): void {
    if (this.config.stay247 || !this.connectedChannelId) return;
    this.clearIdleLeave();
    const delay = customMs ?? Math.max(1, this.config.idleDisconnectMin) * 60_000;
    this.idleTimer = setTimeout(() => {
      if (!this.currentPlaying && this.connectedChannelId) {
        this.cleanupVoice();
        this.emitStatus();
      }
    }, delay);
  }

  private async playTrackInDiscord(trackId: string, startSec = 0, autoPlay = true): Promise<void> {
    if (!this.connection || !this.connectedChannelId) return;
    const seq = ++this.playSeq;
    this.loadingTrackId = trackId;
    this.pcmChunks = 0;
    this.peakLevel = 0;
    this.lastEvent = `Загрузка аудио: ${trackId}`;
    let opened: Awaited<ReturnType<typeof openTrackPcm>>;
    try {
      opened = await openTrackPcm(this.s, trackId, 'current');
    } finally {
      if (this.loadingTrackId === trackId) this.loadingTrackId = null;
    }
    if (seq !== this.playSeq || !this.connection) return;

    if (this.connection.state.status !== VoiceConnectionStatus.Ready) {
      try {
        await entersState(this.connection, VoiceConnectionStatus.Ready, 10_000);
      } catch {
        this.lastEvent = `Канал не готов (${this.connection.state.status})`;
      }
    }
    if (seq !== this.playSeq || !this.connection) return;

    const stream = new PcmCacheStream(this.s.pcm, opened.entry, startSec, opened.gainLinear, ({ peak, chunkIndex }) => {
      this.pcmChunks = chunkIndex;
      this.peakLevel = Math.max(this.peakLevel * 0.85, peak);
      if (chunkIndex === 1) {
        this.playbackAnchorAt = Date.now();
        this.lastEvent = `Поток PCM запущен (пик ${Math.round(peak * 100)}%)`;
        this.emitStatus();
      } else if (chunkIndex % 25 === 0) {
        this.emitStatus();
      }
    });
    const resource = createAudioResource(stream, {
      inputType: StreamType.Raw,
      inlineVolume: true,
    });
    resource.volume?.setVolume(Math.max(0, Math.min(1.5, this.config.volume / 100)));

    this.replacingTrack = true;
    this.destroyActiveStream();
    this.activeStream = stream;
    this.activeResource = resource;
    this.currentTrackId = trackId;
    this.currentTitle = opened.track.title;
    this.currentArtist = opened.track.artist;
    this.currentDurationSec = opened.track.duration || 0;
    this.playbackAnchorSec = Math.max(0, startSec);
    this.playbackAnchorAt = Date.now();
    this.lastPlayStartAt = Date.now();
    this.currentPlaying = autoPlay;

    this.audioPlayer.play(resource);
    if (!autoPlay) {
      this.audioPlayer.pause();
    }
    this.replacingTrack = false;
    this.clearIdleLeave();

    // Pre-warm next track in queue
    const nextItem = this.getQueueSnapshot().queue[this.getQueueSnapshot().index + 1];
    if (nextItem && nextItem.trackId !== trackId) {
      void openTrackPcm(this.s, nextItem.trackId, 'next').catch(() => {});
    }

    this.emitStatus();
    void this.refreshNowPlayingMessage(true);
  }

  async playTestTone(): Promise<DiscordBotStatus> {
    if (!this.connection || !this.connectedChannelId) {
      throw new Error('Сначала подключите бота к голосовому каналу');
    }
    if (this.connection.state.status !== VoiceConnectionStatus.Ready) {
      await entersState(this.connection, VoiceConnectionStatus.Ready, 10_000);
    }
    const sampleRate = 48000;
    const totalFrames = Math.floor(sampleRate * 1.5);
    const buf = Buffer.allocUnsafe(totalFrames * 4);
    for (let i = 0; i < totalFrames; i++) {
      const env = Math.min(1, i / 2400) * Math.min(1, (totalFrames - i) / 2400);
      const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 14000 * env);
      buf.writeInt16LE(v, i * 4);
      buf.writeInt16LE(v, i * 4 + 2);
    }
    const resource = createAudioResource(Readable.from([buf]), {
      inputType: StreamType.Raw,
      inlineVolume: true,
    });
    resource.volume?.setVolume(Math.max(0, Math.min(1.5, this.config.volume / 100)));
    this.replacingTrack = true;
    this.destroyActiveStream();
    this.activeResource = resource;
    this.audioPlayer.play(resource);
    this.replacingTrack = false;
    this.pcmChunks = 1;
    this.peakLevel = 0.45;
    this.lastEvent = 'Тестовый сигнал 440 Гц';
    this.emitStatus();
    return this.getStatus();
  }

  private async onRemoteState(state: RemoteState): Promise<void> {
    if (!this.isConnectedToVoice() || !this.config.syncWithMora) return;

    if (!state.trackId) {
      if (this.currentTrackId) {
        this.replacingTrack = true;
        this.audioPlayer.stop(true);
        this.replacingTrack = false;
        this.destroyActiveStream();
        this.currentTrackId = null;
        this.currentPlaying = false;
        this.emitStatus();
        void this.refreshNowPlayingMessage(true);
      }
      return;
    }

    if (state.trackId !== this.currentTrackId) {
      if (state.trackId === this.loadingTrackId) return;
      try {
        await this.playTrackInDiscord(state.trackId, state.positionSec || 0, state.playing);
      } catch (err) {
        this.error = `Не удалось воспроизвести трек: ${(err as Error).message}`;
        this.lastEvent = this.error;
        this.emitStatus();
      }
      return;
    }

    if (state.playing !== this.currentPlaying) {
      this.currentPlaying = state.playing;
      if (state.playing) {
        this.playbackAnchorSec = state.positionSec;
        this.playbackAnchorAt = Date.now();
        this.audioPlayer.unpause();
        this.clearIdleLeave();
      } else {
        this.playbackAnchorSec = state.positionSec;
        this.playbackAnchorAt = 0;
        this.audioPlayer.pause();
      }
      this.emitStatus();
      void this.refreshNowPlayingMessage(true);
      return;
    }

    if (state.playing && Date.now() - this.lastPlayStartAt > 4_000 && Math.abs(state.positionSec - this.getEstimatedPositionSec()) > 5.0) {
      try {
        await this.playTrackInDiscord(state.trackId, state.positionSec, true);
      } catch {
        // ignore seek race
      }
      return;
    }

    void this.refreshNowPlayingMessage(false);
  }

  private getQueueSnapshot(): {
    queue: RemoteQueueItem[];
    index: number;
    shuffle: boolean;
    repeat: string;
    bpm: number | null;
    contextLabel: string;
    transitionMethod?: string;
  } {
    if (this.isMoraUiActive()) {
      const rs = this.s.getRemoteState!();
      return {
        queue: rs.queue ?? [],
        index: rs.queueIndex ?? 0,
        shuffle: !!rs.shuffle,
        repeat: rs.repeat ?? 'off',
        bpm: rs.bpm ?? null,
        contextLabel: rs.contextLabel ?? 'MORA',
        transitionMethod: rs.transitionActive ? rs.transitionMethod : undefined,
      };
    }
    return {
      queue: this.standalone.queue,
      index: this.standalone.index,
      shuffle: this.standalone.shuffle,
      repeat: this.standalone.repeat,
      bpm: null,
      contextLabel: this.standalone.contextLabel,
    };
  }

  private async resolveCoverFile(trackId: string | null): Promise<string | null> {
    if (!trackId) return null;
    const t = this.s.lib.get(trackId);
    if (!t) return null;
    try {
      return t.provider === 'yandex'
        ? await this.s.providers.yandex.ensureCover(t.id)
        : await this.s.publicMusic.ensureCover(t.id);
    } catch {
      return null;
    }
  }

  private async buildCurrentNpPayload() {
    const snap = this.getQueueSnapshot();
    const rs = this.isMoraUiActive() ? this.s.getRemoteState?.() : undefined;
    const trackId = rs?.trackId ?? this.currentTrackId;
    const title = rs?.title ?? this.currentTitle;
    const artist = rs?.artist ?? this.currentArtist;
    const positionSec = rs ? rs.positionSec : this.getEstimatedPositionSec();
    const durationSec = rs?.durationSec || this.currentDurationSec;
    const playing = rs ? rs.playing : this.currentPlaying;
    const liked = trackId
      ? ((q(this.s.db, 'SELECT value FROM reactions WHERE track_id = ?').get(trackId) as { value: number } | undefined)?.value ?? 0) > 0
      : false;
    const coverPath = await this.resolveCoverFile(trackId);

    return buildNowPlayingMessage({
      trackId,
      title,
      artist,
      playing,
      positionSec,
      durationSec,
      volume: this.config.volume,
      shuffle: snap.shuffle,
      repeat: snap.repeat,
      liked,
      bpm: snap.bpm,
      contextLabel: snap.contextLabel,
      mode: this.isMoraUiActive() ? 'sync' : 'standalone',
      transitionMethod: snap.transitionMethod,
      queue: snap.queue,
      queueIndex: snap.index,
      coverPath,
    });
  }

  private async refreshNowPlayingMessage(force: boolean): Promise<void> {
    if (!this.npMessage) return;
    const now = Date.now();
    if (!force && now - this.lastNpEditAt < 10_000) return;
    this.lastNpEditAt = now;
    try {
      const payload = await this.buildCurrentNpPayload();
      await this.npMessage.edit(payload);
    } catch {
      // Message may have been deleted or rate-limited
    }
  }

  // --- Standalone Headless Queue Helpers ---

  private trackToQueueItem(trackId: string): RemoteQueueItem | null {
    const t = this.s.lib.get(trackId);
    if (!t) return null;
    return {
      trackId: t.id,
      title: t.title,
      artist: t.artist,
      duration: t.duration || 0,
    };
  }

  private async standalonePlayAt(index: number): Promise<void> {
    if (index < 0 || index >= this.standalone.queue.length) {
      this.currentPlaying = false;
      this.audioPlayer.stop(true);
      this.scheduleIdleLeave();
      return;
    }
    this.standalone.index = index;
    const item = this.standalone.queue[index];
    await this.playTrackInDiscord(item.trackId, 0, true);
  }

  private async standaloneAdvance(delta: 1 | -1): Promise<void> {
    const st = this.standalone;
    if (st.queue.length === 0) {
      if (st.waveActive) await this.standaloneRefillWave();
      return;
    }
    if (delta === 1 && st.repeat === 'one' && st.index >= 0) {
      await this.standalonePlayAt(st.index);
      return;
    }

    let nextIdx = st.index + delta;
    if (delta === 1 && st.shuffle && st.queue.length > 1) {
      nextIdx = Math.floor(Math.random() * st.queue.length);
      if (nextIdx === st.index) nextIdx = (st.index + 1) % st.queue.length;
    }

    if (nextIdx >= st.queue.length) {
      if (st.waveActive) {
        const added = await this.standaloneRefillWave();
        if (added > 0) {
          await this.standalonePlayAt(st.index + 1);
          return;
        }
      }
      if (st.repeat === 'all') {
        await this.standalonePlayAt(0);
        return;
      }
      this.currentPlaying = false;
      this.scheduleIdleLeave();
      this.emitStatus();
      void this.refreshNowPlayingMessage(true);
      return;
    }

    if (nextIdx < 0) nextIdx = st.repeat === 'all' ? st.queue.length - 1 : 0;
    await this.standalonePlayAt(nextIdx);
  }

  private async standaloneRefillWave(): Promise<number> {
    const st = this.standalone;
    const currentId = st.queue[st.index]?.trackId ?? null;
    const exclude = st.queue.map((i) => i.trackId).slice(-200);
    if (st.waveSource === 'yandex') {
      try {
        const res = await this.s.providers.yandex.wave(st.yandexSessionId, [], {
          count: 3,
          exclude: [],
          batchId: st.yandexBatchId ?? null,
        });
        st.yandexSessionId = res.sessionId;
        st.yandexBatchId = res.batchId;
        let added = 0;
        for (const item of res.items) {
          if (!item.trackId || exclude.includes(item.trackId)) continue;
          const qi = this.trackToQueueItem(item.trackId);
          if (qi) {
            st.queue.push(qi);
            added++;
          }
        }
        return added;
      } catch {
        // Fallback to own wave
      }
    }

    const picks = this.s.wave.next({
      currentId,
      session: st.waveSession,
      exclude,
      mood: 'normal',
      diversity: 'balanced',
      count: 5,
    });
    let added = 0;
    for (const p of picks) {
      const qi = this.trackToQueueItem(p.id);
      if (qi) {
        st.queue.push(qi);
        st.waveSession.push(p.id);
        added++;
      }
    }
    return added;
  }

  private async resolvePlayQuery(query: string, source: string): Promise<string[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    // Direct URL
    if (/^https?:\/\//i.test(trimmed)) {
      const resolved = await this.s.publicMusic.resolveLink(trimmed);
      if (!resolved) throw new Error('Трек по ссылке не найден');
      const trackId = await this.s.publicMusic.prepareProgressive(resolved.audioProvider, resolved.externalId);
      return [trackId];
    }

    // Local library search first if auto or library
    if (source === 'auto' || source === 'library') {
      const needle = trimmed.toLowerCase();
      const hits = this.s.lib.all()
        .filter((t) => t.status === 'ok' && (`${t.artist} ${t.title}`.toLowerCase().includes(needle) || t.title.toLowerCase().includes(needle)))
        .slice(0, 5);
      if (hits.length > 0) return [hits[0].id];
      if (source === 'library') return [];
    }

    const pubSource = source === 'youtube' || source === 'soundcloud' ? source : 'ytmusic';
    const items = await this.s.publicMusic.search(pubSource, trimmed);
    const hit = items.find((i) => i.playable);
    if (!hit) return [];
    const trackId = await this.s.publicMusic.prepareProgressive(hit.audioProvider, hit.externalId);
    return [trackId];
  }

  private dispatchRemoteCommand(command: string, value?: unknown): void {
    this.s.events.emit({ type: 'remote', command, value });
  }

  private async ensureVoiceForInteraction(interaction: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction): Promise<boolean> {
    const member = interaction.member;
    const voiceChannel = member && 'voice' in member ? member.voice.channel : null;
    if (!voiceChannel) {
      await interaction.reply({ content: 'Зайдите в голосовой канал, чтобы управлять музыкой.', ephemeral: true });
      return false;
    }
    if (!this.isConnectedToVoice() || this.connectedChannelId !== voiceChannel.id) {
      await this.joinChannel(voiceChannel.guildId, voiceChannel.id, interaction.channelId);
    }
    return true;
  }

  private async handleInteraction(interaction: Interaction): Promise<void> {
    try {
      if (interaction.isAutocomplete()) {
        await this.handleAutocomplete(interaction);
      } else if (interaction.isChatInputCommand()) {
        await this.handleSlashCommand(interaction);
      } else if (interaction.isButton()) {
        await this.handleButton(interaction);
      } else if (interaction.isStringSelectMenu()) {
        await this.handleSelectMenu(interaction);
      }
    } catch (err) {
      const msg = `Ошибка: ${(err as Error).message}`;
      if (interaction.isRepliable()) {
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ content: msg }).catch(() => {});
        } else {
          await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
        }
      }
    }
  }

  private async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const focused = interaction.options.getFocused(true);
    const needle = String(focused.value ?? '').trim().toLowerCase();
    if (interaction.commandName === 'play' && focused.name === 'query') {
      const tracks = this.s.lib.all()
        .filter((t) => t.status === 'ok' && (!needle || `${t.artist} ${t.title}`.toLowerCase().includes(needle)))
        .slice(0, 20)
        .map((t) => ({
          name: `${t.title}${t.artist ? ` — ${t.artist}` : ''}`.slice(0, 100),
          value: `${t.artist ? `${t.artist} - ` : ''}${t.title}`.slice(0, 100),
        }));
      await interaction.respond(tracks);
      return;
    }
    if (interaction.commandName === 'playlist' && focused.name === 'name') {
      const rows = q(this.s.db, 'SELECT id, name FROM playlists ORDER BY updated_at DESC').all() as { id: string; name: string }[];
      const matches = rows
        .filter((p) => !needle || p.name.toLowerCase().includes(needle))
        .slice(0, 20)
        .map((p) => ({ name: p.name.slice(0, 100), value: p.id }));
      await interaction.respond(matches);
      return;
    }
    await interaction.respond([]);
  }

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const cmd = interaction.commandName;

    if (cmd === 'join') {
      const member = interaction.member;
      const vc = member && 'voice' in member ? member.voice.channel : null;
      if (!vc) {
        await interaction.reply({ content: 'Сначала зайдите в голосовой канал.', ephemeral: true });
        return;
      }
      await this.joinChannel(vc.guildId, vc.id, interaction.channelId);
      await interaction.reply({ content: `Подключился к **${vc.name}**. Режим: **${this.isMoraUiActive() ? 'Синхронизация с MORA' : 'Автономный'}**.` });
      return;
    }

    if (cmd === 'leave') {
      this.leaveChannel();
      await interaction.reply({ content: 'Отключился от голосового канала.' });
      return;
    }

    if (cmd === 'sync') {
      const enabled = interaction.options.getBoolean('enabled', true);
      await this.updateConfig({ syncWithMora: enabled });
      await interaction.reply({ content: enabled ? '2-сторонняя синхронизация с MORA **включена**.' : 'Синхронизация с MORA **выключена** (автономный режим).' });
      return;
    }

    if (cmd === '247') {
      const enabled = interaction.options.getBoolean('enabled', true);
      await this.updateConfig({ stay247: enabled });
      await interaction.reply({ content: enabled ? 'Режим **24/7 включён**.' : 'Режим **24/7 выключен**.' });
      return;
    }

    if (cmd === 'nowplaying' || cmd === 'np') {
      await interaction.deferReply();
      const payload = await this.buildCurrentNpPayload();
      const msg = await interaction.editReply(payload);
      this.npMessage = msg as Message;
      return;
    }

    if (cmd === 'queue') {
      const page = interaction.options.getInteger('page') ?? 1;
      const snap = this.getQueueSnapshot();
      await interaction.reply(buildQueueMessage(snap.queue, snap.index, page, snap.contextLabel));
      return;
    }

    if (!(await this.ensureVoiceForInteraction(interaction))) return;

    if (cmd === 'play') {
      await interaction.deferReply();
      const query = interaction.options.getString('query', true);
      const source = interaction.options.getString('source') ?? 'auto';
      const playNext = interaction.options.getBoolean('next') ?? false;
      const ids = await this.resolvePlayQuery(query, source);
      if (!ids.length) {
        await interaction.editReply({ content: `Ничего не найдено по запросу «${query}».` });
        return;
      }
      const track = this.s.lib.get(ids[0]);
      if (this.isMoraUiActive()) {
        this.dispatchRemoteCommand(playNext ? 'queue-play-next' : 'play-track', ids);
      } else {
        const qi = this.trackToQueueItem(ids[0]);
        if (qi) {
          this.standalone.waveActive = false;
          this.standalone.contextLabel = 'Поиск';
          if (playNext && this.standalone.index >= 0) {
            this.standalone.queue.splice(this.standalone.index + 1, 0, qi);
          } else if (this.standalone.queue.length === 0 || !this.currentPlaying) {
            this.standalone.queue = [qi];
            await this.standalonePlayAt(0);
          } else {
            this.standalone.queue.push(qi);
          }
        }
      }
      await interaction.editReply({
        content: playNext
          ? `⏭️ Добавлен следующим: **${track?.title ?? query}**${track?.artist ? ` — ${track.artist}` : ''}`
          : `▶️ Включаю: **${track?.title ?? query}**${track?.artist ? ` — ${track.artist}` : ''}`,
      });
      return;
    }

    if (cmd === 'wave') {
      await interaction.deferReply();
      const source = (interaction.options.getString('source') ?? 'own') as 'own' | 'yandex' | 'online';
      const mood = interaction.options.getString('mood') ?? undefined;
      const diversity = interaction.options.getString('diversity') ?? undefined;
      if (this.isMoraUiActive()) {
        this.dispatchRemoteCommand('start-wave', { source, mood, diversity });
        await interaction.editReply({ content: `🌊 Запускаю **Мою волну** (${source}) в MORA...` });
      } else {
        this.standalone = {
          ...this.standalone,
          queue: [],
          index: -1,
          waveActive: true,
          waveSource: source,
          waveSession: [],
          contextLabel: source === 'yandex' ? 'Волна Яндекса' : source === 'online' ? 'Онлайн-волна' : 'Моя волна',
        };
        const added = await this.standaloneRefillWave();
        if (!added) {
          await interaction.editReply({ content: 'Не удалось подобрать треки для Волны.' });
          return;
        }
        await this.standalonePlayAt(0);
        const payload = await this.buildCurrentNpPayload();
        const msg = await interaction.editReply(payload);
        this.npMessage = msg as Message;
      }
      return;
    }

    if (cmd === 'playlist') {
      await interaction.deferReply();
      const nameOrId = interaction.options.getString('name', true);
      const pl = (q(this.s.db, 'SELECT id, name FROM playlists WHERE id = ? OR lower(name) = lower(?) LIMIT 1').get(nameOrId, nameOrId) as { id: string; name: string } | undefined)
        ?? (q(this.s.db, 'SELECT id, name FROM playlists WHERE lower(name) LIKE lower(?) LIMIT 1').get(`%${nameOrId}%`) as { id: string; name: string } | undefined);
      if (!pl) {
        await interaction.editReply({ content: `Плейлист «${nameOrId}» не найден.` });
        return;
      }
      const rows = q(this.s.db, 'SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position, id').all(pl.id) as { track_id: string }[];
      if (!rows.length) {
        await interaction.editReply({ content: `Плейлист «${pl.name}» пуст.` });
        return;
      }
      if (this.isMoraUiActive()) {
        this.dispatchRemoteCommand('play-playlist', { playlistId: pl.id });
        await interaction.editReply({ content: `📀 Включаю плейлист **${pl.name}** (${rows.length} треков)` });
      } else {
        this.standalone.waveActive = false;
        this.standalone.contextLabel = pl.name;
        this.standalone.queue = rows.map((r) => this.trackToQueueItem(r.track_id)).filter((x): x is RemoteQueueItem => !!x);
        await this.standalonePlayAt(0);
        const payload = await this.buildCurrentNpPayload();
        const msg = await interaction.editReply(payload);
        this.npMessage = msg as Message;
      }
      return;
    }

    if (cmd === 'liked') {
      await interaction.deferReply();
      const rows = q(this.s.db, 'SELECT track_id FROM reactions WHERE value > 0 ORDER BY updated_at DESC LIMIT 200').all() as { track_id: string }[];
      if (!rows.length) {
        await interaction.editReply({ content: 'У вас пока нет лайкнутых треков в MORA.' });
        return;
      }
      if (this.isMoraUiActive()) {
        this.dispatchRemoteCommand('play-liked');
        await interaction.editReply({ content: `💖 Включаю любимые треки (${rows.length})` });
      } else {
        this.standalone.waveActive = false;
        this.standalone.contextLabel = 'Любимые треки';
        this.standalone.queue = rows.map((r) => this.trackToQueueItem(r.track_id)).filter((x): x is RemoteQueueItem => !!x);
        await this.standalonePlayAt(0);
        const payload = await this.buildCurrentNpPayload();
        const msg = await interaction.editReply(payload);
        this.npMessage = msg as Message;
      }
      return;
    }

    if (cmd === 'skip') {
      if (this.isMoraUiActive()) this.dispatchRemoteCommand('next');
      else await this.standaloneAdvance(1);
      await interaction.reply({ content: '⏭️ Пропускаю трек.' });
      return;
    }

    if (cmd === 'prev') {
      if (this.isMoraUiActive()) this.dispatchRemoteCommand('prev');
      else await this.standaloneAdvance(-1);
      await interaction.reply({ content: '⏮️ Предыдущий трек.' });
      return;
    }

    if (cmd === 'mix') {
      if (this.isMoraUiActive()) {
        this.dispatchRemoteCommand('mixnow');
        await interaction.reply({ content: '🎛️ Запускаю DJ-переход AutoMix!' });
      } else {
        await this.standaloneAdvance(1);
        await interaction.reply({ content: '⏭️ Переключаю на следующий трек.' });
      }
      return;
    }

    if (cmd === 'pause') {
      if (this.isMoraUiActive()) this.dispatchRemoteCommand('pause');
      else {
        this.playbackAnchorSec = this.getEstimatedPositionSec();
        this.playbackAnchorAt = 0;
        this.currentPlaying = false;
        this.audioPlayer.pause();
        this.emitStatus();
      }
      await interaction.reply({ content: '⏸️ Пауза.' });
      return;
    }

    if (cmd === 'resume') {
      if (this.isMoraUiActive()) this.dispatchRemoteCommand('resume');
      else {
        this.playbackAnchorAt = Date.now();
        this.currentPlaying = true;
        this.audioPlayer.unpause();
        this.emitStatus();
      }
      await interaction.reply({ content: '▶️ Продолжаю.' });
      return;
    }

    if (cmd === 'seek') {
      const raw = interaction.options.getString('time', true);
      const sec = parseTimeToSec(raw);
      if (sec === null) {
        await interaction.reply({ content: 'Некорректное время. Пример: `1:30` или `45`.', ephemeral: true });
        return;
      }
      if (this.isMoraUiActive()) {
        this.dispatchRemoteCommand('seek', sec);
      } else if (this.currentTrackId) {
        await this.playTrackInDiscord(this.currentTrackId, sec, this.currentPlaying);
      }
      await interaction.reply({ content: `⏩ Перемотка на \`${formatDuration(sec)}\`.` });
      return;
    }

    if (cmd === 'volume') {
      const pct = interaction.options.getInteger('percent', true);
      this.setVolume(pct);
      await interaction.reply({ content: `🔊 Громкость бота в Discord: **${pct}%**.` });
      return;
    }

    if (cmd === 'shuffle') {
      if (this.isMoraUiActive()) this.dispatchRemoteCommand('shuffle');
      else this.standalone.shuffle = !this.standalone.shuffle;
      await interaction.reply({ content: '🔀 Переключил Shuffle.' });
      return;
    }

    if (cmd === 'repeat') {
      const mode = interaction.options.getString('mode', true) as 'off' | 'all' | 'one';
      if (this.isMoraUiActive()) this.dispatchRemoteCommand('repeat', mode);
      else this.standalone.repeat = mode;
      await interaction.reply({ content: `🔁 Режим повтора: **${mode}**.` });
      return;
    }

    if (cmd === 'like' || cmd === 'dislike') {
      const value = cmd === 'like' ? 1 : -1;
      if (this.isMoraUiActive()) {
        this.dispatchRemoteCommand(cmd);
      } else if (this.currentTrackId) {
        q(this.s.db, `
          INSERT INTO reactions(track_id, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(track_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(this.currentTrackId, value, Date.now());
        if (cmd === 'dislike') await this.standaloneAdvance(1);
      }
      await interaction.reply({ content: cmd === 'like' ? '💖 Лайк поставлен.' : '👎 Дизлайк поставлен, пропускаю.' });
      return;
    }

    if (cmd === 'remove') {
      const pos = interaction.options.getInteger('position', true);
      if (this.isMoraUiActive()) {
        const rs = this.s.getRemoteState!();
        this.dispatchRemoteCommand('queue-remove', (rs.queueIndex ?? 0) + pos);
      } else {
        const idx = this.standalone.index + pos;
        if (idx >= 0 && idx < this.standalone.queue.length) {
          this.standalone.queue.splice(idx, 1);
        }
      }
      await interaction.reply({ content: `🗑️ Удалил трек #${pos} из очереди.` });
      return;
    }

    if (cmd === 'clear') {
      if (this.isMoraUiActive()) this.dispatchRemoteCommand('queue-clear');
      else this.standalone.queue = this.standalone.index >= 0 ? [this.standalone.queue[this.standalone.index]] : [];
      await interaction.reply({ content: '🧹 Предстоящая очередь очищена.' });
    }
  }

  private async handleButton(interaction: ButtonInteraction): Promise<void> {
    const id = interaction.customId;
    if (id.startsWith('mora:qpage:')) {
      const page = Number(id.split(':')[2]) || 1;
      const snap = this.getQueueSnapshot();
      await interaction.update(buildQueueMessage(snap.queue, snap.index, page, snap.contextLabel));
      return;
    }

    if (id === 'mora:queue') {
      const snap = this.getQueueSnapshot();
      await interaction.reply({ ...buildQueueMessage(snap.queue, snap.index, 1, snap.contextLabel), ephemeral: true });
      return;
    }

    if (!(await this.ensureVoiceForInteraction(interaction))) return;
    await interaction.deferUpdate();

    if (id === 'mora:stop') {
      this.leaveChannel();
      return;
    }
    if (id === 'mora:wave') {
      if (this.isMoraUiActive()) this.dispatchRemoteCommand('start-wave', { source: 'own' });
      else {
        this.standalone.waveActive = true;
        await this.standaloneRefillWave();
        await this.standaloneAdvance(1);
      }
      return;
    }

    if (this.isMoraUiActive()) {
      const map: Record<string, string> = {
        'mora:prev': 'prev',
        'mora:toggle': 'toggle',
        'mora:skip': 'next',
        'mora:mix': 'mixnow',
        'mora:shuffle': 'shuffle',
        'mora:repeat': 'repeat',
        'mora:like': 'like',
      };
      if (map[id]) this.dispatchRemoteCommand(map[id]);
    } else {
      switch (id) {
        case 'mora:prev': await this.standaloneAdvance(-1); break;
        case 'mora:skip': await this.standaloneAdvance(1); break;
        case 'mora:mix': await this.standaloneAdvance(1); break;
        case 'mora:toggle':
          if (this.currentPlaying) {
            this.playbackAnchorSec = this.getEstimatedPositionSec();
            this.playbackAnchorAt = 0;
            this.currentPlaying = false;
            this.audioPlayer.pause();
          } else {
            this.playbackAnchorAt = Date.now();
            this.currentPlaying = true;
            this.audioPlayer.unpause();
          }
          this.emitStatus();
          break;
        case 'mora:shuffle': this.standalone.shuffle = !this.standalone.shuffle; break;
        case 'mora:repeat':
          this.standalone.repeat = this.standalone.repeat === 'off' ? 'all' : this.standalone.repeat === 'all' ? 'one' : 'off';
          break;
        case 'mora:like':
          if (this.currentTrackId) {
            const cur = (q(this.s.db, 'SELECT value FROM reactions WHERE track_id = ?').get(this.currentTrackId) as { value: number } | undefined)?.value ?? 0;
            const nextVal = cur > 0 ? 0 : 1;
            q(this.s.db, `
              INSERT INTO reactions(track_id, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(track_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `).run(this.currentTrackId, nextVal, Date.now());
          }
          break;
      }
      await this.refreshNowPlayingMessage(true);
    }
  }

  private async handleSelectMenu(interaction: StringSelectMenuInteraction): Promise<void> {
    if (interaction.customId !== 'mora:jump') return;
    if (!(await this.ensureVoiceForInteraction(interaction))) return;
    await interaction.deferUpdate();

    const raw = interaction.values[0] ?? '';
    const colon = raw.indexOf(':');
    const index = Number(raw.slice(0, colon));
    const trackId = raw.slice(colon + 1);
    if (!Number.isInteger(index) || index < 0) return;

    if (this.isMoraUiActive()) {
      this.dispatchRemoteCommand('queue-jump', { index, trackId });
    } else {
      await this.standalonePlayAt(index);
    }
  }
}
