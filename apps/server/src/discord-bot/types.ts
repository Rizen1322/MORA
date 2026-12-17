export interface DiscordBotConfig {
  enabled: boolean;
  token: string;
  clientId: string;
  guildId: string;
  syncWithMora: boolean;
  muteLocalInDiscord: boolean;
  stay247: boolean;
  volume: number;
  idleDisconnectMin: number;
}

export interface DiscordBotConfigView extends Omit<DiscordBotConfig, 'token'> {
  hasToken: boolean;
  tokenSource: 'saved' | 'env' | 'none';
}

export interface DiscordNowPlayingInfo {
  trackId: string;
  title: string;
  artist: string;
  positionSec: number;
  durationSec: number;
  playing: boolean;
  sourceLabel?: string;
}

export interface DiscordBotStatus {
  enabled: boolean;
  state: 'off' | 'starting' | 'ready' | 'error';
  error: string | null;
  botTag: string | null;
  botId: string | null;
  botAvatar: string | null;
  inviteUrl: string | null;
  connected: boolean;
  guildId: string | null;
  guildName: string | null;
  channelId: string | null;
  channelName: string | null;
  listeners: number;
  syncWithMora: boolean;
  muteLocalInDiscord: boolean;
  stay247: boolean;
  volume: number;
  mode: 'sync' | 'standalone';
  nowPlaying: DiscordNowPlayingInfo | null;
  diagnostics?: {
    voiceState: string;
    playerState: string;
    pcmChunks: number;
    peakLevel: number;
    daveVersion?: number;
    daveReady?: boolean;
    udpPing?: number | null;
    lastEvent: string | null;
  };
}

export interface DiscordVoiceChannelInfo {
  id: string;
  name: string;
  userCount: number;
  isStage: boolean;
}

export interface DiscordGuildInfo {
  id: string;
  name: string;
  iconUrl: string | null;
  channels: DiscordVoiceChannelInfo[];
}
