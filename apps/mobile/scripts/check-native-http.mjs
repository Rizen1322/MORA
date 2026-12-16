import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as bundle } from 'esbuild';
import { runInNewContext } from 'node:vm';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const folder = await mkdtemp(join(tmpdir(), 'mora-native-http-'));
const payload = Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256));
const interrupted = new Set();
const wave = Buffer.alloc(44 + 22050);
wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(22050, 24); wave.writeUInt32LE(44100, 28);
wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(22050, 40);
for (let i = 0; i < 11025; i++) wave.writeInt16LE(Math.round(Math.sin(i * .05) * 4000), 44 + i * 2);
const progressiveWave = Buffer.alloc(44 + 6 * 48000 * 2);
wave.copy(progressiveWave, 0, 0, 44);
progressiveWave.writeUInt32LE(progressiveWave.length - 8, 4); progressiveWave.writeUInt32LE(progressiveWave.length - 44, 40);
progressiveWave.writeUInt32LE(48000, 24); progressiveWave.writeUInt32LE(96000, 28);
for (let i = 0; i < 6 * 48000; i++) progressiveWave.writeInt16LE(Math.round(Math.sin(i * .05) * 4000), 44 + i * 2);
let slowSegmentReleased = false;
let waitingSegment, failingSegment, siblingCancelled = false;
let progressiveRelease, releasedProgressively = false;
function failHlsSegment() {
  if (waitingSegment && failingSegment) { failingSegment.writeHead(404); failingSegment.end('missing'); }
}
let coverAccepted = false, coverReleased = false;
let imagesInFlight = 0;
const server = createServer((req, res) => {
  // Avoid a macOS runner race reusing a loopback socket that the fixture just closed.
  res.setHeader('Connection', 'close');
  console.log(`fixture request ${req.method} ${req.url} header=${req.headers['x-mora-test'] ?? '-'}`);
  if (req.url === '/redirect') {
    assert.equal(req.headers.authorization, 'Bearer fixture');
    res.writeHead(302, { Location: `http://localhost:${server.address().port}/body` }); res.end();
  } else if (req.url === '/body') {
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length }); res.end(payload);
  } else if (req.url === '/prefix' || req.url === '/changed') {
    if (req.headers.range === 'bytes=0-65535') {
      res.writeHead(206, { 'Content-Range': 'bytes 0-65535/65540', 'Content-Length': 65536, ETag: '"v1"' });
      res.end(Buffer.alloc(65536, 1));
    } else {
      assert.equal(req.headers.range, 'bytes=65536-');
      assert.equal(req.headers['if-range'], '"v1"');
      if (req.url === '/changed') res.writeHead(200, { 'Content-Length': 4, ETag: '"v2"' });
      else res.writeHead(206, { 'Content-Range': 'bytes 65536-65539/65540', 'Content-Length': 4, ETag: '"v1"' });
      res.end(Buffer.alloc(4, 2));
    }
  } else if (req.url === '/range') {
    assert.equal(req.headers.range, 'bytes=8-15');
    res.writeHead(206, { 'Content-Range': 'bytes 8-15/1024', 'Content-Length': 8 });
    res.end(payload.subarray(8, 16));
  } else if (['/no-tag', '/ignored-range', '/different-bytes'].includes(req.url)) {
    const tagged = req.url === '/ignored-range';
    res.writeHead(200, { 'Content-Length': payload.length, ...(tagged ? { ETag: '"v1"' } : {}) });
    if (!interrupted.has(req.url)) {
      interrupted.add(req.url);
      res.write(payload.subarray(0, 512));
      setTimeout(() => res.destroy(), 100);
    } else {
      assert.equal(req.headers.range, tagged ? 'bytes=512-' : undefined);
      const body = Buffer.from(payload);
      if (req.url === '/different-bytes') body[400] ^= 1;
      res.write(body.subarray(0, 128));
      setTimeout(() => res.end(body.subarray(128)), 50);
    }
  } else if (req.url === '/resume') {
    const etag = '"audio-v1"';
    const received = 512;
    if (req.headers.range === `bytes=${received}-`) {
      assert.equal(req.headers['if-range'], etag);
      res.writeHead(206, { 'Content-Range': `bytes ${received}-1023/1024`, 'Content-Length': received, ETag: etag });
      res.end(payload.subarray(received));
    } else {
      res.writeHead(200, { 'Content-Length': payload.length, ETag: etag });
      res.write(payload.subarray(0, received));
      setTimeout(() => res.destroy(), 100);
    }
  } else if (req.url === '/list.m3u8') { assert.equal(req.headers['x-mora-test'], 'required'); res.end('#EXTM3U\n#EXTINF:1,\nfirst.aac\n#EXTINF:1,\nsecond.aac\n#EXT-X-ENDLIST\n'); }
  else if (req.url === '/list-window.m3u8') {
    res.end('#EXTM3U\n' + Array.from({ length: 12 }, (_, i) => `#EXTINF:1,\nwindow-${i}.aac\n`).join('') + '#EXT-X-ENDLIST\n');
  }
  else if (req.url.startsWith('/window-')) {
    const i = Number(/^\/window-(\d+)\.aac$/.exec(req.url)[1]);
    assert.ok(slowSegmentReleased || i < 6, 'A blocked segment allowed the entire HLS playlist to start');
    if (i === 0) setTimeout(() => { slowSegmentReleased = true; res.end(Buffer.from([i])); }, 400);
    else res.end(Buffer.from([i]));
  }
  else if (req.url === '/list-cancel.m3u8') { res.end('#EXTM3U\n#EXTINF:1,\nwait.aac\n#EXTINF:1,\nfail.aac\n#EXT-X-ENDLIST\n'); }
  else if (req.url === '/wait.aac') {
    waitingSegment = res;
    const timer = setTimeout(() => res.end(Buffer.from([0])), 4000);
    res.on('close', () => { clearTimeout(timer); siblingCancelled = !res.writableEnded; });
    failHlsSegment();
  }
  else if (req.url === '/fail.aac') { failingSegment = res; failHlsSegment(); }
  else if (req.url === '/wave-progressive') {
    const split = 44 + 5 * 48000 * 2;
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': progressiveWave.length });
    res.write(progressiveWave.subarray(0, 5));
    const rest = setTimeout(() => res.write(progressiveWave.subarray(5, split)), 150);
    const timeout = setTimeout(() => { progressiveRelease = undefined; res.end(progressiveWave.subarray(split)); }, 6000);
    res.on('close', () => { clearTimeout(rest); clearTimeout(timeout); });
    progressiveRelease = () => { res.end(progressiveWave.subarray(split)); progressiveRelease = undefined; };
  }
  else if (req.url === '/progressive-release') {
    releasedProgressively = Boolean(progressiveRelease);
    progressiveRelease?.();
    res.end(releasedProgressively ? 'early' : 'late');
  }
  else if (req.url === '/wave') { res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wave.length }); res.end(wave); }
  else if (req.url === '/slow-cover') {
    // Old code waits for this optional resource before accepting ready PCM.
    setTimeout(() => { coverReleased = true; res.end('optional-cover'); }, 2000);
  }
  else if (req.url === '/cover-accepted') { coverAccepted = true; res.end(coverReleased ? 'late' : 'before-cover'); }
  else if (req.url === '/cover-window') {
    assert.ok(++imagesInFlight <= 2, 'Optional artwork concurrency must be bounded');
    setTimeout(() => { imagesInFlight--; res.end('cover'); }, 150);
  }
  else if (req.url === '/first.aac') { res.end(Buffer.from([1, 2, 3])); }
  else if (req.url === '/second.aac') { res.end(Buffer.from([4, 5, 6])); }
  else if (req.url === '/chunked') { res.writeHead(200); res.write(payload.subarray(0, 20)); res.end(payload.subarray(20)); }
  else { res.writeHead(404); res.end('missing'); }
});
try {
  assert.equal(process.platform, 'darwin', 'Native HTTP checks need macOS');
  const binary = join(folder, 'check');
  await bundle({ entryPoints: [resolve(root, 'apps/mobile/src/native-preparation-core.ts')], outfile: join(folder, 'preparation.js'),
    bundle: true, format: 'iife', platform: 'neutral', globalName: 'MoraPreparation', target: 'es2022' });
  await bundle({ entryPoints: [resolve(root, 'packages/core/test/reference/decimator-v1.ts')], outfile: join(folder, 'decimator-reference.js'),
    bundle: true, format: 'iife', platform: 'neutral', globalName: 'MoraDecimatorReference', target: 'es2022' });
  const seconds = process.argv.includes('--long-analysis') ? 180 : 4;
  const frames = 44100 * seconds, input = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const beat = Math.exp(-(i % 22050) / 600) * Math.sin(i * 2 * Math.PI * 80 / 44100) * .25;
    input[i * 2] = beat + Math.sin(i * 2 * Math.PI * 261.63 / 44100) * .08;
    input[i * 2 + 1] = input[i * 2] * .8;
  }
  const inputBytes = Buffer.from(input.buffer);
  await writeFile(join(folder, 'analysis-input.f32le'), inputBytes);
  const source = await readFile(join(folder, 'preparation.js'), 'utf8');
  const referenceStart = performance.now();
  const expected = JSON.parse(runInNewContext(`${source}\nMoraPreparation.analyzeJSON(JSON.stringify({ frames: ${frames} }))`, {
    moraPreparationRead: (offset, frames) => inputBytes.subarray(offset * 8, (offset + frames) * 8).toString('base64'),
    moraPreparationCancelled: () => false,
    moraPreparationProgress: () => {},
  }, { timeout: seconds > 4 ? 300000 : 120000 }));
  console.log(`Node MIR reference: ${seconds}s audio, ${Math.round(performance.now() - referenceStart)}ms wall time`);
  const station = join(folder, 'station-check');
  const stationBuild = spawnSync('swiftc', [resolve(root, 'apps/mobile/ios/App/App/NativeYandexStation.swift'),
    resolve(root, 'apps/mobile/test/native-yandex-station/main.swift'), '-o', station], { stdio: 'inherit' });
  assert.equal(stationBuild.status, 0, 'Station transport did not compile');
  assert.equal(spawnSync(station, [], { stdio: 'inherit', timeout: 30000 }).status, 0, 'Station handoff failed');
  const build = spawnSync('swiftc', [...(seconds > 4 ? ['-O'] : []), resolve(root, 'apps/mobile/ios/App/App/NativeMediaHTTP.swift'),
    resolve(root, 'apps/mobile/ios/App/App/NativeMediaLoader.swift'),
    resolve(root, 'apps/mobile/ios/App/App/NativeStationFiles.swift'),
    resolve(root, 'apps/mobile/ios/App/App/NativeStationSnapshot.swift'),
    resolve(root, 'apps/mobile/ios/App/App/NativePCMDecoder.swift'),
    resolve(root, 'apps/mobile/ios/App/App/NativePreparationCore.swift'),
    resolve(root, 'apps/mobile/ios/App/App/NativeQueuePreparation.swift'),
    resolve(root, 'apps/mobile/ios/App/App/NativeMixTimeline.swift'),
    resolve(root, 'apps/mobile/test/native-http/main.swift'), '-o', binary], { stdio: 'inherit' });
  assert.equal(build.status, 0, `swiftc failed: exit=${build.status}, signal=${build.signal}, error=${build.error?.stack ?? 'none'}`);
  await new Promise(resolve => server.listen(0, '::', resolve));
  const files = join(folder, 'files'); await mkdir(files);
  const result = await new Promise((resolve, reject) => {
    const hash = createHash('md5').update('XGRlBW9FXlekgbPrRHuSiAtest/audio.mp3salt123').digest('hex');
    // The macOS simulator JIT has trapped with SIGILL on some CI hosts; the interpreter keeps the fixture deterministic.
    const child = spawn(binary, [`http://127.0.0.1:${server.address().port}`, files,
      `https://edge.storage.yandex.net/get-mp3/${hash}/1a/test/audio.mp3`, String(frames)],
      { stdio: 'inherit', env: { ...process.env, JSC_useJIT: '0' } });
    child.on('error', error => reject(new Error('Native HTTP executable could not start', { cause: error })));
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  if (result.code !== 0) {
    console.log(`Native HTTP crash: exit=${result.code}, signal=${result.signal}; rerunning under lldb for a backtrace`);
    spawnSync('lldb', ['-batch', '-o', 'run', '-o', 'thread backtrace all', '--', binary, `http://127.0.0.1:${server.address().port}`, files,
      `https://edge.storage.yandex.net/get-mp3/${createHash('md5').update('XGRlBW9FXlekgbPrRHuSiAtest/audio.mp3salt123').digest('hex')}/1a/test/audio.mp3`, String(frames)],
      { stdio: 'inherit', env: { ...process.env, JSC_useJIT: '0' } });
  }
  assert.equal(result.code, 0, `Native HTTP executable failed: exit=${result.code}, signal=${result.signal}`);
  assert.equal(siblingCancelled, true, 'A failed HLS segment let its sibling finish');
  assert.equal(releasedProgressively, true, 'A fragmented audio header prevented streaming before EOF');
  assert.equal(coverAccepted, true, 'The artwork regression must accept its audio fixture');
  const actual = JSON.parse(await readFile(join(folder, 'analysis-actual.json'), 'utf8'));
  function compare(a, b, path = 'analysis') {
    if (typeof a === 'number') assert.ok(Number.isFinite(b) && Math.abs(a - b) <= 2e-5 * Math.max(1, Math.abs(a)), `${path}: ${a} != ${b}`);
    else if (a && typeof a === 'object') {
      assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
      for (const key of Object.keys(a)) compare(a[key], b[key], `${path}.${key}`);
    } else assert.equal(a, b, path);
  }
  // This field measures execution wall time; all acoustic fields still compare.
  assert.ok(Number.isFinite(actual.elapsedMs) && actual.elapsedMs >= 0);
  delete expected.elapsedMs; delete actual.elapsedMs;
  compare(expected, actual);
  console.log('App-process MIR analysis agrees with Node on the streamed fixture');
} finally {
  await new Promise(resolve => server.close(resolve));
  assert.ok(resolve(folder).startsWith(resolve(tmpdir(), 'mora-native-http-')));
  await rm(folder, { recursive: true, force: true });
}
