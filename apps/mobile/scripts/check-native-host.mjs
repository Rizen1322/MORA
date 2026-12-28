import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'mora-native-host-'));
const run = (command, args, timeout = 180000) => {
  console.log('[native-host]', command, args.slice(0, 4).join(' '));
  const result = spawnSync(command, args, { encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  assert.equal(result.status, 0, `${command}: ${result.error?.message || result.stderr || result.stdout}`); return result.stdout.trim();
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
let device, touchBuild;
const covers = new Set();
const listeners = new Set();
function reportPending() {
  for (const listener of listeners) listener.end(String(covers.size));
  listeners.clear();
}
const audio = new Set();
const wave = Buffer.alloc(44 + 48000 * 2 * 2);
wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(2, 22);
wave.writeUInt32LE(48000, 24); wave.writeUInt32LE(192000, 28); wave.writeUInt16LE(4, 32);
wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
// Hold the last four seconds until the running player has exhausted the first two.
const growingWave = Buffer.alloc(44 + 6 * 192000);
wave.copy(growingWave, 0, 0, 44);
growingWave.writeUInt32LE(growingWave.length - 8, 4);
growingWave.writeUInt32LE(growingWave.length - 44, 40);
const split = 44 + 2 * 192000;
// Name the fixture, never the recording. A late close or retry from the
// previous scenario must not steal the command intended for the next one.
const streaming = new Map(), disconnected = new Set();
const streamRoute = /^\/audio-(starved|resume|cut)\/(starved|in-flight|cut)$/;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.url.startsWith('/cover/')) { covers.add(res); reportPending(); res.on('close', () => covers.delete(res)); }
  else if (req.url === '/audio-wait') { audio.add(res); res.on('close', () => audio.delete(res)); }
  else if (req.url === '/audio-pending') { res.end(String(audio.size)); }
  else if (req.url === '/audio-release') { for (const pending of audio) { pending.writeHead(200, { 'Content-Type': 'audio/wav' }); pending.end(wave); } audio.clear(); res.end('released'); }
  else if (streamRoute.test(req.url)) {
    const [, action, fixture] = streamRoute.exec(req.url);
    const pending = streaming.get(fixture) ?? new Set();
    if (action === 'starved') {
      if (disconnected.has(fixture)) { res.writeHead(410); res.end(); return; }
      streaming.set(fixture, pending);
      pending.add(res);
      res.on('close', () => { pending.delete(res); });
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': growingWave.length });
      res.write(growingWave.subarray(0, split));
      return;
    }
    const open = [...pending].filter(response => !response.destroyed && !response.writableEnded);
    if (!open.length) { res.writeHead(409); res.end('no open transfer'); return; }
    if (action === 'cut') disconnected.add(fixture);
    for (const response of open) {
      pending.delete(response);
      if (action === 'cut') response.destroy();
      else response.end(growingWave.subarray(split));
    }
    res.end('released');
  }
  else if (req.url === '/pending') {
    // Synchronize on the actual request instead of racing a second status poll.
    listeners.add(res);
    const timer = setTimeout(reportPending, 15000);
    res.on('close', () => { clearTimeout(timer); listeners.delete(res); });
    if (covers.size) reportPending();
  }
  else if (req.url === '/release') { for (const cover of covers) { cover.writeHead(200, { 'Content-Type': 'image/png' }); cover.end(png); } covers.clear(); res.end('released'); }
  else { res.writeHead(404); res.end(); }
});
try {
  assert.equal(process.platform, 'darwin');
  const selectedSdk = process.env.DEVELOPER_DIR &&
    join(process.env.DEVELOPER_DIR, 'Platforms/iPhoneSimulator.platform/Developer/SDKs/iPhoneSimulator.sdk');
  const sdk = selectedSdk && existsSync(selectedSdk)
    ? selectedSdk : run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'], 300000);
  const app = join(dir, 'HostCheck.app'); await mkdir(join(app, 'public'), { recursive: true });
  const bundle = 'ru.mora.native-host-check';
  await writeFile(join(app, 'Info.plist'), `<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleExecutable</key><string>HostCheck</string><key>CFBundleName</key><string>HostCheck</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>CFBundleShortVersionString</key><string>1.0</string><key>UIBackgroundModes</key><array><string>audio</string></array><key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict><key>UILaunchScreen</key><dict/></dict></plist>`);
  await copyFile(resolve(root, 'apps/mobile/www/native-preparation.js'), join(app, 'public/native-preparation.js'));
  const files = ['NativeMixTimeline', 'NativeDSPRenderer', 'NativeMixHost', 'NativeArtworkImage', 'NativePCMDecoder',
    'NativeMediaHTTP', 'NativeMediaLoader', 'NativeStationFiles', 'NativeStationSnapshot', 'NativePreparationCore', 'NativeQueuePreparation', 'NativeProbeWave', 'NativeLevelMeter']
    .map(name => resolve(root, `apps/mobile/ios/App/App/${name}.swift`));
  run('xcrun', ['swiftc', '-sdk', sdk,
    '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios17.4-simulator`,
    ...files, resolve(root, 'apps/mobile/test/native-host/main.swift'), '-o', join(app, 'HostCheck')], 600000);
  run('codesign', ['--force', '--sign', '-', app]);
  // Compile before boot so a cold simulator does not compete with SDK discovery and swiftc.
  const devices = JSON.parse(run('xcrun', ['simctl', 'list', 'devices', 'available', '-j']));
  const candidates = Object.entries(devices.devices).filter(([runtime]) => runtime.includes('iOS'))
    .flatMap(([, list]) => list).filter(d => d.name.includes('iPhone'));
  device = candidates.find(d => d.state === 'Booted') ?? candidates[0];
  assert.ok(device, 'An available iPhone simulator is required');
  // Compile the standalone UI driver at low priority during simulator
  // warm-up. No UI test runs or app installs until background playback ends.
  if (process.env.GITHUB_ACTIONS === 'true') {
    const build = spawn('nice', ['-n', '10', 'bash', 'apps/mobile/scripts/check-native-touches.sh', device.udid, '--compile'],
      { cwd: root, stdio: 'inherit' });
    touchBuild = new Promise(resolve => {
      build.once('error', error => resolve(error.message));
      build.once('close', code => resolve(code));
    });
  }
  if (device.state !== 'Booted') run('xcrun', ['simctl', 'boot', device.udid]);
  run('xcrun', ['simctl', 'bootstatus', device.udid, '-b'], 600000);
  run('xcrun', ['simctl', 'install', device.udid, app], 300000);
  const container = run('xcrun', ['simctl', 'get_app_container', device.udid, bundle, 'data']);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (const mode of ['natural', 'skip', 'slow-analysis', 'slow-analysis-eof', 'retained-analysis', 'source-start']) {
    run('xcrun', ['simctl', 'launch', '--terminate-running-process', device.udid, bundle,
      '--fixture-base', `http://127.0.0.1:${server.address().port}`, ...(mode === 'natural' ? [] : [`--${mode}`])]);
    let report;
    // The app bounds itself by playback progress (up to 240 s on a slow runner); this only catches a hung app.
    for (let i = 0; i < 420; i++) {
      await sleep(1000);
      try { report = JSON.parse(await readFile(join(container, 'Documents', `${mode}.json`), 'utf8')); } catch { continue; }
      if (report.status === 'failed' || report.status === 'passed') break;
    }
    assert.equal(report?.status, 'passed', JSON.stringify({ mode, report }));
    if (!['retained-analysis', 'source-start'].includes(mode)) assert.equal(report.backgrounded, true, 'The iOS app must observe its own background state');
    const detail = mode === 'source-start' ? 'native first-source download/decode, Pause, Previous and cancellation'
      : mode === 'retained-analysis' ? 'retained MIR, cache reuse, settings and processing-policy changes'
      : mode.startsWith('slow-analysis') ? 'eight tracks with blocked MIR, PCM readiness and fresh paused diagnostics'
      : 'eight tracks, artwork leases, Previous boundary, speed, reset and configuration recovery';
    console.log(`Native iOS host ${mode}: ${detail} passed`);
  }
} finally {
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  assert.ok(resolve(dir).startsWith(resolve(tmpdir(), 'mora-native-host-')));
  await rm(dir, { recursive: true, force: true });
}

// In the iOS build job the full app has already been synced. Exercise the same
// native host through real gestures on its disposable simulator. Local host-only
// checks must never install a second app on a developer's booted phone.
if (process.env.GITHUB_ACTIONS === 'true') {
  assert.equal(await touchBuild, 0, 'Native player UI build failed');
  const touches = spawnSync('bash', ['apps/mobile/scripts/check-native-touches.sh', device.udid, '--run'],
    { cwd: root, stdio: 'inherit' });
  assert.equal(touches.status, 0, touches.error?.message ?? 'Native player XCUITest failed');
}
