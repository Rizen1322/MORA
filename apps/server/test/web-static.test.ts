import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.ts';

it('serves built-in CSS as CSS and never falls back to HTML for missing assets', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mora-web-static-'));
  try {
    const webDist = path.join(temp, 'web');
    await fs.mkdir(path.join(webDist, 'assets'), { recursive: true });
    await fs.writeFile(path.join(webDist, 'index.html'), '<!doctype html><link rel="stylesheet" href="/assets/mora.css">');
    await fs.writeFile(path.join(webDist, 'assets', 'mora.css'), 'body { color: white; }');
    const { app, close } = await createApp({ webDist, dataDir: path.join(temp, 'data') }, { startWorkers: false });
    try {
      for (const url of ['/', '/index.html', '/settings']) {
        const page = await app.inject(url);
        expect(page.statusCode).toBe(200);
        expect(page.headers['cache-control']).toBe('no-store');
      }
      const css = await app.inject('/assets/mora.css');
      expect(css.headers['content-type']).toMatch(/^text\/css/);
      expect(css.body).toContain('color: white');
      expect((await app.inject('/assets/previous-build.css')).statusCode).toBe(404);
    } finally { await close(); }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});
