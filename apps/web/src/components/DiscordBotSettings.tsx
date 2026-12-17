import { useEffect, useState, type CSSProperties } from 'react';
import { ArrowClockwise, Copy, DiscordLogo, LinkSimple, Plugs, PlugsConnected } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { api, type DiscordBotConfigView, type DiscordBotStatus, type DiscordGuildInfo } from '../lib/api.ts';
import { useApp } from '../store/app.ts';
import { Switch } from './common.tsx';

export function DiscordBotSettings() {
  const { tr } = useT();
  const toast = useApp((s) => s.toast);
  const storeStatus = useApp((s) => s.discordBot);

  const [config, setConfig] = useState<DiscordBotConfigView | null>(null);
  const [status, setStatus] = useState<DiscordBotStatus | null>(storeStatus);
  const [tokenInput, setTokenInput] = useState('');
  const [guildIdInput, setGuildIdInput] = useState('');
  const [guilds, setGuilds] = useState<DiscordGuildInfo[]>([]);
  const [selectedGuildId, setSelectedGuildId] = useState('');
  const [selectedChannelId, setSelectedChannelId] = useState('');
  const [busy, setBusy] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  const refresh = async () => {
    try {
      const res = await api.discordBotStatus();
      setConfig(res.config);
      setStatus(res.status);
      setGuildIdInput(res.config.guildId ?? '');
      useApp.setState({ discordBot: res.status });
      if (res.status.state === 'ready') {
        const gRes = await api.discordBotGuilds();
        setGuilds(gRes.guilds);
        if (gRes.guilds.length > 0 && !selectedGuildId) {
          const g = gRes.guilds.find((x) => x.id === res.status.guildId) ?? gRes.guilds[0];
          setSelectedGuildId(g.id);
          if (g.channels.length > 0) {
            const ch = g.channels.find((c) => c.id === res.status.channelId) ?? g.channels[0];
            setSelectedChannelId(ch.id);
          }
        }
      } else {
        setGuilds([]);
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (storeStatus) setStatus(storeStatus);
  }, [storeStatus]);

  const activeGuild = guilds.find((g) => g.id === selectedGuildId) ?? guilds[0];
  const channels = activeGuild?.channels ?? [];

  const saveTokenAndStart = async () => {
    setBusy(true);
    try {
      const res = await api.discordBotSaveConfig({
        enabled: true,
        ...(tokenInput.trim() ? { token: tokenInput.trim() } : {}),
        guildId: guildIdInput.trim(),
      });
      setConfig(res.config);
      setStatus(res.status);
      setTokenInput('');
      useApp.setState({ discordBot: res.status });
      toast(tr('Настройки бота Discord сохранены', 'Discord bot settings saved'), 'success');
      setTimeout(() => void refresh(), 1200);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = async (enabled: boolean) => {
    setBusy(true);
    try {
      const res = enabled ? await api.discordBotStart() : await api.discordBotStop();
      setStatus(res.status);
      useApp.setState({ discordBot: res.status });
      setTimeout(() => void refresh(), 800);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const patchOption = async (patch: Partial<DiscordBotConfigView> & { clearToken?: boolean }) => {
    try {
      const res = await api.discordBotSaveConfig(patch);
      setConfig(res.config);
      setStatus(res.status);
      useApp.setState({ discordBot: res.status });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const joinVoice = async () => {
    const gId = activeGuild?.id ?? selectedGuildId;
    const cId = selectedChannelId || channels[0]?.id;
    if (!gId || !cId) {
      toast(tr('Выберите сервер и голосовой канал', 'Select a server and voice channel'), 'error');
      return;
    }
    setBusy(true);
    try {
      const res = await api.discordBotJoin(gId, cId);
      setStatus(res.status);
      useApp.setState({ discordBot: res.status });
      toast(tr('Бот подключился к голосовому каналу', 'Bot joined voice channel'), 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const leaveVoice = async () => {
    setBusy(true);
    try {
      const res = await api.discordBotLeave();
      setStatus(res.status);
      useApp.setState({ discordBot: res.status });
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const stateLabel = status?.state === 'ready'
    ? tr(`Онлайн: ${status.botTag ?? 'Discord Bot'}`, `Online: ${status.botTag ?? 'Discord Bot'}`)
    : status?.state === 'starting'
      ? tr('Подключение к Discord…', 'Connecting to Discord…')
      : status?.state === 'error'
        ? (status.error ?? tr('Ошибка подключения', 'Connection error'))
        : tr('Бот выключен', 'Bot is off');

  return (
    <section className="pref-group" aria-label={tr('Музыкальный бот Discord', 'Discord Music Bot')} id="prefs-discord-bot">
      <h2 className="pref-group-title">{tr('Музыкальный бот Discord (как Rythm)', 'Discord Music Bot (Rythm-style)')}</h2>
      <div className="pref-card">
        <div className="pref-row">
          <div className="pref-text">
            <div className="pref-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <DiscordLogo size={18} weight="fill" />
              <span>{tr('Включить Discord-бота', 'Enable Discord Bot')}</span>
            </div>
            <div className="pref-desc" style={{ color: status?.state === 'error' ? 'var(--danger, #ef4444)' : undefined }}>
              {stateLabel}
              {status?.connected && status.channelName ? ` · 🔊 ${status.guildName ?? ''} / ${status.channelName} (${status.listeners})` : ''}
            </div>
          </div>
          <div className="pref-control">
            <Switch
              checked={!!status?.enabled}
              disabled={busy}
              onChange={(v) => void toggleEnabled(v)}
              label={tr('Включить Discord-бота', 'Enable Discord Bot')}
            />
          </div>
        </div>

        <div className="pref-row wide">
          <div className="pref-text">
            <div className="pref-title">{tr('Токен бота Discord', 'Discord Bot Token')}</div>
            <div className="pref-desc">
              {config?.hasToken
                ? tr(
                    `Токен сохранён (${config.tokenSource === 'env' ? 'из .env' : 'в базе MORA'}). Введите новый, чтобы заменить.`,
                    `Token saved (${config.tokenSource === 'env' ? 'from .env' : 'in MORA DB'}). Enter a new one to replace.`,
                  )
                : tr('Создайте приложение в Discord Developer Portal и вставьте Bot Token.', 'Create an app in Discord Developer Portal and paste the Bot Token.')}
            </div>
          </div>
          <div className="pref-control" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, width: '100%' }}>
            <input
              type="password"
              className="input"
              style={{ flex: '1 1 220px', minWidth: 180 }}
              placeholder={config?.hasToken ? '••••••••••••••••••••••••' : 'Bot Token'}
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
            />
            <input
              type="text"
              className="input"
              style={{ width: 170 }}
              placeholder={tr('Guild ID (необязат.)', 'Guild ID (optional)')}
              value={guildIdInput}
              onChange={(e) => setGuildIdInput(e.target.value)}
              title={tr('ID вашего сервера для мгновенной регистрации slash-команд', 'Your server ID for instant slash command registration')}
            />
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void saveTokenAndStart()}>
              {tr('Сохранить и запустить', 'Save & Start')}
            </button>
            {config?.tokenSource === 'saved' && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy}
                onClick={() => void patchOption({ clearToken: true, enabled: false })}
              >
                {tr('Очистить', 'Clear')}
              </button>
            )}
          </div>
        </div>

        {status?.inviteUrl && (
          <div className="pref-row">
            <div className="pref-text">
              <div className="pref-title">{tr('Пригласить бота на сервер', 'Invite bot to server')}</div>
              <div className="pref-desc">{tr('Откроет окно добавления бота с правами на голос и команды.', 'Opens Discord OAuth2 with voice and slash command permissions.')}</div>
            </div>
            <div className="pref-control" style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  void api.discordBotOpenInvite().catch(() => {
                    if (status.inviteUrl) window.open(status.inviteUrl, '_blank', 'noopener,noreferrer');
                  });
                }}
              >
                <LinkSimple size={15} /> {tr('Пригласить', 'Invite')}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  if (!status.inviteUrl) return;
                  void navigator.clipboard.writeText(status.inviteUrl).then(() => {
                    toast(tr('Ссылка приглашения скопирована', 'Invite link copied'), 'success');
                  }).catch(() => {});
                }}
              >
                <Copy size={15} /> {tr('Копировать', 'Copy')}
              </button>
            </div>
          </div>
        )}

        {status?.state === 'ready' && (
          <div className="pref-row wide">
            <div className="pref-text">
              <div className="pref-title">{tr('Голосовой канал', 'Voice Channel')}</div>
              <div className="pref-desc">
                {status.connected
                  ? tr(`Подключён к «${status.channelName}» (${status.mode === 'sync' ? 'синхронизация с MORA' : 'автономный режим'}).`, `Connected to "${status.channelName}" (${status.mode === 'sync' ? 'synced with MORA' : 'standalone'}).`)
                  : tr('Выберите канал или напишите /join в Discord.', 'Pick a channel or type /join in Discord.')}
              </div>
            </div>
            <div className="pref-control" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, width: '100%', alignItems: 'center' }}>
              <select
                className="input"
                style={{ flex: '1 1 160px' }}
                value={selectedGuildId}
                onChange={(e) => {
                  const nextGid = e.target.value;
                  setSelectedGuildId(nextGid);
                  const g = guilds.find((x) => x.id === nextGid);
                  setSelectedChannelId(g?.channels[0]?.id ?? '');
                }}
              >
                {guilds.length === 0 && <option value="">{tr('Нет серверов', 'No servers')}</option>}
                {guilds.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </select>
              <select
                className="input"
                style={{ flex: '1 1 160px' }}
                value={selectedChannelId}
                onChange={(e) => setSelectedChannelId(e.target.value)}
              >
                {channels.length === 0 && <option value="">{tr('Нет голосовых каналов', 'No voice channels')}</option>}
                {channels.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {ch.name}{ch.userCount > 0 ? ` (${ch.userCount})` : ''}
                  </option>
                ))}
              </select>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refresh()} title={tr('Обновить список', 'Refresh')}>
                <ArrowClockwise size={15} />
              </button>
              {status.connected ? (
                <>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy}
                    onClick={() => void api.discordBotTestTone().then((r) => {
                      setStatus(r.status);
                      useApp.setState({ discordBot: r.status });
                      toast(tr('Отправлен тестовый сигнал 440 Гц в Discord', 'Sent 440 Hz test tone to Discord'), 'info');
                    }).catch((e) => toast((e as Error).message, 'error'))}
                  >
                    {tr('Тест звука', 'Test Sound')}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void leaveVoice()}>
                    <Plugs size={15} /> {tr('Выйти', 'Leave')}
                  </button>
                </>
              ) : (
                <button type="button" className="btn btn-primary btn-sm" disabled={busy || !channels.length} onClick={() => void joinVoice()}>
                  <PlugsConnected size={15} /> {tr('Войти в канал', 'Join Channel')}
                </button>
              )}
            </div>
            {status.connected && status.diagnostics && (
              <div className="caption muted" style={{ marginTop: 6 }}>
                Voice: <b>{status.diagnostics.voiceState}</b> · Player: <b>{status.diagnostics.playerState}</b> · PCM: <b>{status.diagnostics.pcmChunks}</b> · Peak: <b>{status.diagnostics.peakLevel}%</b>
                {status.diagnostics.daveVersion !== undefined ? <> · DAVE: <b>v{status.diagnostics.daveVersion} ({status.diagnostics.daveReady ? 'OK' : 'wait'})</b></> : null}
                {status.diagnostics.udpPing !== undefined && status.diagnostics.udpPing !== null ? <> · UDP: <b>{status.diagnostics.udpPing}ms</b></> : null}
                {status.diagnostics.lastEvent ? ` · ${status.diagnostics.lastEvent}` : ''}
              </div>
            )}
          </div>
        )}

        <div className="pref-row">
          <div className="pref-text">
            <div className="pref-title">{tr('Синхронизация с плеером MORA', 'Sync with MORA player')}</div>
            <div className="pref-desc">{tr('Всё, что вы включаете в MORA (Моя волна, Яндекс, плейлисты), играет в Discord, а кнопки в Discord управляют MORA.', 'Everything you play in MORA (My Wave, Yandex, playlists) plays in Discord, and Discord controls MORA.')}</div>
          </div>
          <div className="pref-control">
            <Switch
              checked={config?.syncWithMora ?? true}
              onChange={(v) => void patchOption({ syncWithMora: v })}
              label={tr('Синхронизация с MORA', 'Sync with MORA')}
            />
          </div>
        </div>

        <div className="pref-row">
          <div className="pref-text">
            <div className="pref-title">{tr('Только в Discord (выключать звук в MORA)', 'Discord only (mute local MORA)')}</div>
            <div className="pref-desc">{tr('Автоматически отключает звук в окне MORA, пока бот в голосовом канале, чтобы не слышать эхо.', 'Automatically mutes local MORA playback while the bot is in a voice channel.')}</div>
          </div>
          <div className="pref-control">
            <Switch
              checked={config?.muteLocalInDiscord ?? false}
              onChange={(v) => void patchOption({ muteLocalInDiscord: v })}
              label={tr('Только в Discord', 'Discord only')}
            />
          </div>
        </div>

        <div className="pref-row">
          <div className="pref-text">
            <div className="pref-title">{tr('Режим 24/7', '24/7 Mode')}</div>
            <div className="pref-desc">{tr('Бот остаётся в голосовом канале, даже если все вышли или очередь закончилась.', 'Keep the bot in the voice channel even when everyone leaves or the queue ends.')}</div>
          </div>
          <div className="pref-control">
            <Switch
              checked={config?.stay247 ?? false}
              onChange={(v) => void patchOption({ stay247: v })}
              label={tr('Режим 24/7', '24/7 Mode')}
            />
          </div>
        </div>

        <div className="pref-row wide">
          <div className="pref-text">
            <div className="pref-title">{tr('Громкость в Discord', 'Discord Volume')}</div>
            <div className="pref-desc">{tr('Независимая громкость потока для участников голосового канала (0–150%).', 'Independent stream volume for voice channel listeners (0–150%).')}</div>
          </div>
          <div className="pref-control" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <input
              className="range"
              type="range"
              min={0}
              max={150}
              step={5}
              value={status?.volume ?? config?.volume ?? 100}
              style={{ '--fill': `${((status?.volume ?? config?.volume ?? 100) / 150) * 100}%` } as CSSProperties}
              onChange={(e) => {
                const vol = Number(e.target.value);
                setStatus((prev) => (prev ? { ...prev, volume: vol } : prev));
                void api.discordBotVolume(vol).catch(() => {});
              }}
            />
            <span className="small tnum muted" style={{ minWidth: 42 }}>{status?.volume ?? config?.volume ?? 100}%</span>
          </div>
        </div>
      </div>

      <p className="pref-footer">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setGuideOpen((v) => !v)}>
          {guideOpen ? tr('Скрыть инструкцию', 'Hide setup guide') : tr('Как создать бота в Discord?', 'How to create a Discord bot?')}
        </button>
      </p>

      {guideOpen && (
        <div className="pref-card" style={{ marginTop: 8, padding: 14, fontSize: 13, lineHeight: 1.5 }}>
          <div>1. Откройте <b>discord.com/developers/applications</b> → <b>New Application</b>.</div>
          <div>2. Перейдите в раздел <b>Bot</b> → нажмите <b>Reset Token</b> и скопируйте токен сюда.</div>
          <div>3. Нажмите <b>Сохранить и запустить</b>, затем перейдите по кнопке <b>Пригласить</b>, чтобы добавить бота на ваш сервер.</div>
          <div>4. Используйте <code>/join</code>, <code>/wave</code>, <code>/play</code>, <code>/playlist</code>, <code>/liked</code>, <code>/mix</code> в Discord или просто включайте треки в MORA!</div>
        </div>
      )}
    </section>
  );
}
