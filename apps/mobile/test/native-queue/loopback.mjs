// A metadata response is not evidence that the audio body is arriving.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';

const binary = process.argv[2];
const pcm = Buffer.alloc(44 + 4800 * 2);
pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
pcm.writeUInt32LE(48000, 24); pcm.writeUInt32LE(96000, 28); pcm.writeUInt16LE(2, 32);
pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(pcm.length - 44, 40);
for (let i = 0; i < 4800; i++) pcm.writeInt16LE(Math.round(6000 * Math.sin(i * Math.PI / 60)), 44 + 2 * i);

let stalls = 0, closed = 0, audio = 0;
const server = createServer((req, res) => {
  if (req.url === '/metadata') { res.end('ready'); return; }
  if (req.url === '/stall') {
    stalls++;
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': pcm.length });
    res.flushHeaders();
    res.on('close', () => { closed++; });
    return;
  }
  if (req.url === '/audio') { audio++; res.writeHead(200, { 'Content-Type': 'audio/wav' }); res.end(pcm); return; }
  res.writeHead(404); res.end();
});
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (const scenario of ['media-next', 'media-stall', 'media-skip', 'pause-stall', 'change-stall']) {
    const home = join(dirname(binary), scenario);
    await mkdir(home, { recursive: true });
    const status = await new Promise((resolve, reject) => {
      const job = spawn(binary, [scenario], { stdio: 'inherit', timeout: 30000,
        env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), MORA_FIXTURE_PORT: String(server.address().port) } });
      job.on('error', reject); job.on('close', resolve);
    });
    assert.equal(status, 0, scenario);
    console.log('PASS', scenario);
  }
  assert.equal(stalls, 4);
  assert.equal(closed, 4);
  assert.ok(audio >= 14, 'Expected 13 starts and one staged recovery');
  console.log('loopback', { audio, stalls, closed });
} finally {
  server.closeAllConnections();
  server.close();
}
