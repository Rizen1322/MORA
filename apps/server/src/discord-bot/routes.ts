import { spawn } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';

export function registerDiscordBotRoutes(app: FastifyInstance, s: Services): void {
  const bot = s.discordBot;
  if (!bot) return;

  app.get('/api/discord-bot/status', async () => ({
    status: bot.getStatus(),
    config: bot.getConfigView(),
  }));

  app.post<{
    Body: {
      enabled?: boolean;
      token?: string;
      clearToken?: boolean;
      clientId?: string;
      guildId?: string;
      syncWithMora?: boolean;
      muteLocalInDiscord?: boolean;
      stay247?: boolean;
      volume?: number;
      idleDisconnectMin?: number;
    };
  }>('/api/discord-bot/config', async (req) => {
    const b = req.body ?? {};
    const config = await bot.updateConfig(b);
    return { ok: true, config, status: bot.getStatus() };
  });

  app.post('/api/discord-bot/start', async () => {
    await bot.updateConfig({ enabled: true });
    await bot.start();
    return { ok: true, status: bot.getStatus() };
  });

  app.post('/api/discord-bot/stop', async () => {
    await bot.updateConfig({ enabled: false });
    await bot.stop();
    return { ok: true, status: bot.getStatus() };
  });

  app.get('/api/discord-bot/guilds', async () => ({
    guilds: bot.listGuilds(),
  }));

  app.post<{ Body: { guildId?: string; channelId?: string } }>('/api/discord-bot/join', async (req, reply) => {
    const guildId = typeof req.body?.guildId === 'string' ? req.body.guildId.trim() : '';
    const channelId = typeof req.body?.channelId === 'string' ? req.body.channelId.trim() : '';
    if (!guildId || !channelId) {
      return reply.code(400).send({ error: 'Укажите guildId и channelId' });
    }
    try {
      const status = await bot.joinChannel(guildId, channelId);
      return { ok: true, status };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.post('/api/discord-bot/leave', async () => ({
    ok: true,
    status: bot.leaveChannel(),
  }));

  app.post<{ Body: { volume?: number } }>('/api/discord-bot/volume', async (req, reply) => {
    const volume = req.body?.volume;
    if (typeof volume !== 'number' || !Number.isFinite(volume)) {
      return reply.code(400).send({ error: 'Укажите громкость (0-150)' });
    }
    const next = bot.setVolume(volume);
    return { ok: true, volume: next, status: bot.getStatus() };
  });

  app.post('/api/discord-bot/test-tone', async (_req, reply) => {
    try {
      const status = await bot.playTestTone();
      return { ok: true, status };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.post('/api/discord-bot/open-invite', async (_req, reply) => {
    const url = bot.getStatus().inviteUrl;
    if (!url || !url.startsWith('https://discord.com/oauth2/authorize?')) {
      return reply.code(400).send({ error: 'Ссылка приглашения пока недоступна. Сначала запустите бота.' });
    }
    if (process.platform === 'win32') {
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return { ok: true, url };
  });
}
