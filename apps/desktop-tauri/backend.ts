import { pruneCrashReports } from './crash-reports.mjs';
import { backupBeforeUpgrade, pruneUpgradeBackups } from './profile-backup.mjs';
// Standalone Node backend; the shell controls it through newline-delimited stdin.
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/src/app.ts';
import { kvGet, kvSet } from '../server/src/db.ts';
import { createRustNetwork, configureRustNetwork, type RustNetwork } from '../server/src/rust-network.ts';
import { setSoundCloudTransport } from '../server/src/public/soundcloud.ts';
import { setYtmTransport } from '../server/src/public/ytmusic.ts';
import { createPlaybackHost } from './playback.ts';
import { ResolverUpdater } from './lib/resolver-update.mjs';
import { AppUpdates } from './lib/app-update.mjs';
import { GithubNsisUpdater, pruneInstallers } from './app-updater.mjs';
import { startLanListener } from './lan.ts';
import { registerLanAudioRoutes } from './lan-audio.ts';
import { registerSpotify } from './spotify.ts';
import fs from 'node:fs';
import path from 'node:path';

declare const __MORA_BUNDLE_VERSION__: string | undefined;
const bundleVersion = typeof __MORA_BUNDLE_VERSION__ === 'string' && __MORA_BUNDLE_VERSION__
  ? __MORA_BUNDLE_VERSION__
  : (process.env.AUTOMIX_VERSION || '0.0.0');

const token = process.env.AUTOMIX_LAUNCH_TOKEN ?? '';
const desktopPlaybackToken = process.env.AUTOMIX_DESKTOP_PCM_TOKEN;
delete process.env.AUTOMIX_LAUNCH_TOKEN;
delete process.env.AUTOMIX_DESKTOP_PCM_TOKEN;
const wanted = Number(process.env.AUTOMIX_PORT || 0);
let close: ((preserve?: boolean) => Promise<void>) | undefined;
let network: RustNetwork | undefined;
let analysis: { setPower(p: { idle: boolean; onBattery: boolean }): void } | undefined;
let playback: { transport(command: string, value?: unknown): void; suspend(): void; joinRoom(code: string, relayUrl?: string): void; hasRecovery(): boolean; resolveRecovery(restore: boolean): Promise<void>; close(preserve?: boolean): Promise<void> } | undefined;
let pendingRoomJoin: { code: string; relayUrl: string } | null = null;
let closing: Promise<void> | undefined;
const send = (value: object) => process.stdout.write(`MORA_BACKEND ${JSON.stringify(value)}\n`);
const shutdown = (code = 0, preserve = false) => {
  closing ??= (async () => {
    try { await close?.(preserve); } finally { await network?.close(); }
  })().catch(e => console.error('shutdown', e)).finally(() => process.exit(code));
  return closing;
};
const input = createInterface({ input: process.stdin });
// The shell assigns the process to its Windows job before any helpers can launch.
let begin: (() => void) | undefined;
const launch = process.env.AUTOMIX_SHELL_HANDSHAKE === '1'
  ? new Promise<void>(resolve => { begin = resolve; })
  : Promise.resolve();
delete process.env.AUTOMIX_SHELL_HANDSHAKE;
input.on('line', line => {
  try {
    const message = JSON.parse(line);
    if (message.type === 'launch') { begin?.(); begin = undefined; }
    else if (message.type === 'shutdown') void shutdown();
    else if (message.type === 'restart') void shutdown(0, true);
    else if (message.type === 'power') analysis?.setPower({ idle: message.idle === true, onBattery: message.onBattery === true });
    else if (message.type === 'transport' && typeof message.command === 'string') playback?.transport(message.command, message.value);
    else if (message.type === 'suspend') playback?.suspend();
    else if (message.type === 'room-join' && typeof message.code === 'string') {
      const relayUrl = typeof message.relayUrl === 'string' ? message.relayUrl : '';
      if (playback) playback.joinRoom(message.code, relayUrl);
      else pendingRoomJoin = { code: message.code, relayUrl };
    }
    else if (message.type === 'recovery' && typeof message.restore === 'boolean') void playback?.resolveRecovery(message.restore).catch(e => console.error('recovery', e));
  } catch { /* malformed shell messages are ignored */ }
});
input.on('close', () => void shutdown());

try {
  await launch;
  if (token.length < 32 || !desktopPlaybackToken || desktopPlaybackToken.length < 32) throw new Error('launch token missing');
  if (!Number.isInteger(wanted) || wanted < 0 || wanted > 65535) throw new Error('invalid port');
  const executable = process.env.AUTOMIX_NETWORK_RUST;
  if (!executable) throw new Error('Rust network helper missing');
  network = await createRustNetwork(executable, { youtube: process.env.AUTOMIX_YOUTUBE_PROXY, soundcloud: process.env.AUTOMIX_SOUNDCLOUD_PROXY });
  configureRustNetwork(network);
  setYtmTransport(network.fetch);
  setSoundCloudTransport(network.fetch);
  const profile = process.env.AUTOMIX_PROFILE_DIR;
  const resources = process.env.AUTOMIX_ROOT;
  if (!profile || !resources) throw new Error('desktop profile or resources missing');
  const dataDir = process.env.AUTOMIX_DATA_DIR || path.join(profile, 'data');
  const snapshot = await backupBeforeUpgrade(profile, dataDir, bundleVersion,
    () => send({ type: 'backup' }));
  send({ type: 'starting' });
  const resolver = new ResolverUpdater({
    directory: path.join(profile, 'resolver-updates'),
    bundled: path.join(resources, 'yt-dlp/yt-dlp.exe'),
    fetcher: network.fetch,
    fallbackFetcher: globalThis.fetch,
  });
  process.env.YTDLP_PATH = resolver.executable();
  const created = await createApp({ host: '127.0.0.1', port: wanted, accessToken: token, desktopPlaybackToken }, { deferVerifySources: true });
  let port = 0;
  registerSpotify(created.app, created.services.providers.store, () => port, created.services);
  registerLanAudioRoutes(created.app, created.services);
  let lan: Awaited<ReturnType<typeof startLanListener>> | undefined;
  let lanChange = Promise.resolve();
  const stopLan = async () => {
    await lanChange;
    await lan?.close();
    lan = undefined;
  };
  close = async () => { try { await stopLan(); } finally { await created.close(); } };
  created.app.get('/api/desktop/lan', async () => ({ info: lan?.info() ?? null }));
  created.app.post<{ Body: { enabled?: boolean } }>('/api/desktop/lan', async (request, reply) => {
    const enabled = request.body?.enabled;
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'Укажите состояние локальной сети' });
    const change = lanChange.then(async () => {
      if (enabled && !lan) {
        const previous = kvGet<{ token: string; port: number } | undefined>(created.services.db, 'desktop.lanPairing', undefined);
        lan = await startLanListener(created.app, token, previous);
        const { token: pairingToken, port } = lan.info();
        kvSet(created.services.db, 'desktop.lanPairing', { token: pairingToken, port });
      }
      else if (!enabled && lan) {
        await lan.close();
        lan = undefined;
      }
      return { info: lan?.info() ?? null };
    });
    lanChange = change.then(() => {}, () => {});
    return change;
  });
  const unsafePluginFile = path.join(profile, 'plugin-unsafe-mode.json');
  let unsafePluginScripts = false;
  try {
    const raw = JSON.parse(fs.readFileSync(unsafePluginFile, 'utf8')) as { enabled?: unknown };
    if (typeof raw?.enabled === 'boolean') unsafePluginScripts = raw.enabled;
  } catch { /* defaults to strict CSP */ }
  created.app.get('/api/desktop/plugin-unsafe-mode', async () => ({ enabled: unsafePluginScripts }));
  created.app.post<{ Body: { enabled?: unknown } }>('/api/desktop/plugin-unsafe-mode', async (request, reply) => {
    const enabled = request.body?.enabled;
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'Укажите состояние небезопасного режима' });
    unsafePluginScripts = enabled;
    try {
      fs.writeFileSync(unsafePluginFile, JSON.stringify({ enabled }), 'utf8');
    } catch { /* best-effort persistence */ }
    return { enabled: unsafePluginScripts };
  });
  created.app.addHook('onSend', async (_request, reply, payload) => {
    const scriptSrc = `script-src 'self' https://sdk.scdn.co${unsafePluginScripts ? " 'unsafe-eval'" : ''}`;
    reply.header('Content-Security-Policy', `default-src 'self'; ${scriptSrc}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; media-src 'self' blob: https://*.scdn.co; connect-src 'self' https://*.spotify.com wss://*.spotify.com https://*.scdn.co; frame-src https://sdk.scdn.co; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
    return payload;
  });
  analysis = created.services.analysis;
  created.app.get('/api/desktop/resolver', async () => resolver.status());
  created.app.post<{ Params: { action: string } }>('/api/desktop/resolver/:action', async (request, reply) => {
    if (request.params.action === 'check') return resolver.check();
    if (request.params.action === 'install') return resolver.install();
    if (request.params.action === 'rollback') return resolver.rollback();
    return reply.code(400).send({ error: 'Некорректная команда' });
  });
  const version = bundleVersion;
  const updates = new AppUpdates({ currentVersion: version, enabled: !process.env.AUTOMIX_TEST && version !== '0.0.0',
    updater: new GithubNsisUpdater({ directory: path.join(profile, 'app-updates'), currentVersion: version, fetcher: network.fetch, fallbackFetcher: globalThis.fetch }) });
  updates.start();
  created.app.get('/api/desktop/app-update', async () => updates.status());
  created.app.post<{ Params: { action: string } }>('/api/desktop/app-update/:action', async (request, reply) => {
    const action = request.params.action;
    if (action === 'install-failed') return updates.installFailed();
    if (action === 'download') {
      void updates.download();
      return updates.status();
    }
    if (action === 'check' || action === 'cancel' || action === 'install') return updates[action]();
    return reply.code(400).send({ error: 'Некорректная команда' });
  });
  playback = await createPlaybackHost(created.app, profile, resources, () => ({
    origin: `http://127.0.0.1:${port}`, accessToken: token, pcmToken: desktopPlaybackToken,
  }), created.services);
  if (pendingRoomJoin) {
    const queuedRoomJoin = pendingRoomJoin as { code: string; relayUrl: string };
    playback.joinRoom(queuedRoomJoin.code, queuedRoomJoin.relayUrl);
    pendingRoomJoin = null;
  }
  const closeBackend = close;
  close = async (preserve = false) => {
    try { await playback?.close(preserve); } finally { await closeBackend(); }
  };
  try { await created.app.listen({ host: '127.0.0.1', port: wanted }); }
  catch (e) {
    if (!wanted || process.env.AUTOMIX_KEEP_PORT === '1' || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    await created.app.listen({ host: '127.0.0.1', port: 0 });
  }
  port = (created.app.server.address() as AddressInfo).port;
  send({ type: 'ready', port, ffmpeg: created.services.ffmpegVersion, recovery: playback.hasRecovery() });
  void pruneUpgradeBackups(profile, dataDir, version, snapshot).catch(e => console.warn('backup cleanup', e));
  void pruneCrashReports(profile).catch(e => console.warn('crash report cleanup', e));
  void pruneInstallers(profile, version).catch(e => console.warn('installer cleanup', e));
  // The shell opens the window on "ready": verify local files afterwards so a large
  // library does not sit between the user and the first paint.
  void created.services.lib.verifySources().catch(error => console.error('verify sources', error));
} catch (e) {
  console.error('backend start failed', e);
  send({ type: 'error', message: (e as Error).message });
  await shutdown(1);
}
