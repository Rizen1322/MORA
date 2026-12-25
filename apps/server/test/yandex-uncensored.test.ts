import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { YandexUncensored, validateUncensoredMediaUrl } from '../src/providers/yandex-uncensored.ts';

const FCK_URL = 'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/list_v2.json';
const FK_URL = 'https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json';
const ownTrack = (id: number) => `https://raw.githubusercontent.com/Iakovyt/Yandex-Music-UnCensored-Data/refs/heads/main/tracks/${id}`;
const fckTrack = (id: number) => `https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/${id}`;
const fkTrack = (id: number) => `https://raw.githubusercontent.com/fcensor-data/FkCensorData_02/refs/heads/main/tracks/${id}`;

const fckDoc = JSON.stringify({
  sources: [{
    supportedVersions: '>=2.0.0',
    tracks: {},
    tracksStorages: [{
      urlTemplate: 'raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/%%',
      trackIds: [111, { id: 333, durationMs: 3000 }, 'bad-id', { id: 666 }],
    }],
  }],
});
const fkDoc = JSON.stringify({ sources: [{ tracksStorages: [
  { urlTemplate: fkTrack(111).slice(8, -3) + '%%', trackIds: [666, { id: 222 }, 222] },
  { urlTemplate: fckTrack(111).slice(8, -3) + '%%', trackIds: [999] },
] }] });
describe('restored-audio catalog', () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automix-uncensored-'));
    dirs.push(dir);
    return dir;
  };
  afterAll(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

  const fetchText = async (url: string) => {
    const text = url === FCK_URL ? fckDoc : url === FK_URL ? fkDoc : null;
    if (!text) throw new Error('unexpected fixture URL');
    return text;
  };

  it('accepts only the audited repositories and exact numeric IDs', () => {
    expect(() => validateUncensoredMediaUrl(ownTrack(111), '111')).toThrow();
    expect(validateUncensoredMediaUrl(fckTrack(111), '111').pathname).toContain('/tracks/111');
    expect(validateUncensoredMediaUrl(fkTrack(111), '111').href).toBe(fkTrack(111));
    expect(() => validateUncensoredMediaUrl(fkTrack(111), '112')).toThrow();
    for (const bad of [
      `https://evil.example/tracks/111`,
      `https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/111?x=1`,
      `https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/111/../../etc`,
      `http://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/111`,
      `https://raw.githubusercontent.com/fcensor-data/FkCensorData_999/refs/heads/main/tracks/111`,
    ]) expect(() => validateUncensoredMediaUrl(bad, '111')).toThrow();
    expect(() => validateUncensoredMediaUrl(fckTrack(111), '112')).toThrow();
  });

  it('combines both catalogs in priority order and rejects cross-catalog templates', async () => {
    let now = Date.now();
    const catalog = new YandexUncensored({ dataDir: makeDir(), enabled: () => true, now: () => now, fetchText });
    const first = await catalog.candidates('111');
    expect(first).toEqual([fckTrack(111)]);
    expect(first).toContain(fckTrack(111));
    expect(first).not.toContain(fkTrack(111));
    expect(await catalog.candidates('222')).toEqual([fkTrack(222)]);
    expect(await catalog.candidates('333')).toEqual([fckTrack(333)]);
    expect(await catalog.candidates('444')).toEqual([]);
    expect(await catalog.candidates('666')).toEqual([fckTrack(666), fkTrack(666)]);
    expect(await catalog.candidates('999')).toEqual([]);
    expect(await catalog.candidates('not-a-track')).toEqual([]);
    expect(catalog.status()).toMatchObject({ ready: true, entries: 4, counts: { own: 0, fck: 3, fk: 2 }, error: null });
    expect(now).toBeGreaterThan(0);
  });

  it('honours the toggle without touching the network', async () => {
    let calls = 0;
    const catalog = new YandexUncensored({ dataDir: makeDir(), enabled: () => false, fetchText: async (url) => { calls++; return fetchText(url); } });
    expect(await catalog.candidates('111')).toEqual([]);
    catalog.warm();
    await Promise.resolve();
    expect(calls).toBe(0);
  });

  it('skips a failed URL for ten minutes and then retries it', async () => {
    let now = Date.now();
    const catalog = new YandexUncensored({ dataDir: makeDir(), enabled: () => true, now: () => now, fetchText });
    const [own] = await catalog.candidates('111');
    catalog.failedUrl(own);
    expect(await catalog.candidates('111')).not.toContain(own);
    now += 11 * 60 * 1000;
    expect(await catalog.candidates('111')).toContain(own);
  });

  it('only probes matching recordings', async () => {
    const calls: string[] = [];
    const catalog = new YandexUncensored({
      dataDir: makeDir(), enabled: () => true,
      fetchText: async url => { calls.push(url); return fetchText(url); },
      head: async url => { calls.push(url); return false; },
    });
    expect(await catalog.nativeCandidates('111')).toEqual([]);
    expect(calls).toEqual([FCK_URL, FK_URL, fckTrack(111)]);
  });

  it('retries a transient HEAD failure immediately and reuses a positive probe', async () => {
    let attempts = 0;
    const catalog = new YandexUncensored({ dataDir: makeDir(), enabled: () => true, fetchText,
      head: async () => ++attempts > 1 });
    expect(await catalog.nativeCandidates('111')).toEqual([]);
    expect(await catalog.nativeCandidates('111')).toEqual([fckTrack(111)]);
    expect(await catalog.nativeCandidates('111')).toEqual([fckTrack(111)]);
    expect(attempts).toBe(2);
  });

  it('waits for a refresh on stale misses and ignores a probe superseded by a decode failure', async () => {
    let now = 100, loads = 0;
    const catalog = new YandexUncensored({ dataDir: makeDir(), enabled: () => true, now: () => now, cacheTtlMs: 10,
      fetchText: async () => ++loads === 1 ? fckDoc.replace('111', '112') : fckDoc,
      head: async url => { catalog.failedUrl(url); return true; } });
    expect(await catalog.candidates('111')).toEqual([]);
    now += 11;
    expect(await catalog.candidates('111')).toEqual([fckTrack(111)]);
    expect(await catalog.nativeCandidates('111')).toEqual([]);
  });

  it('honours a toggle change during a probe', async () => {
    let enabled = true;
    const catalog = new YandexUncensored({ dataDir: makeDir(), enabled: () => enabled, fetchText,
      head: async () => { enabled = false; return true; } });
    expect(await catalog.nativeCandidates('111')).toEqual([]);
  });

  it('uses the second source for native playback when the first is unreachable', async () => {
    const catalog = new YandexUncensored({ dataDir: makeDir(), enabled: () => true, fetchText,
      head: async url => url === fkTrack(666) });
    expect(await catalog.nativeCandidates('666')).toEqual([fkTrack(666)]);
  });

  it('keeps new matches when the first index fails and caches both origins independently', async () => {
    const dataDir = makeDir();
    const first = new YandexUncensored({ dataDir, enabled: () => true, fetchText });
    await first.candidates('111');
    const refreshed = new YandexUncensored({ dataDir, enabled: () => true, cacheTtlMs: 0,
      fetchText: async url => url === FK_URL ? fkDoc.replace('666', '777') : 'invalid' });
    expect(await refreshed.candidates('777')).toEqual([fkTrack(777)]);
    expect(await refreshed.candidates('666')).toEqual([fckTrack(666)]);
  });

  it('reuses a valid disk cache when the network is unavailable', async () => {
    const dataDir = makeDir();
    const first = new YandexUncensored({ dataDir, enabled: () => true, fetchText });
    expect(await first.candidates('333')).toEqual([fckTrack(333)]);
    const second = new YandexUncensored({
      dataDir, enabled: () => true,
      fetchText: async () => { throw new Error('offline'); },
    });
    expect(await second.candidates('222')).toEqual([fkTrack(222)]);
    expect(await second.candidates('333')).toEqual([fckTrack(333)]);
    expect(second.status().error).toBeNull();
  });

  it('falls back to the stale cache when a refresh fails', async () => {
    const dataDir = makeDir();
    let now = Date.now();
    const first = new YandexUncensored({ dataDir, enabled: () => true, now: () => now, fetchText });
    await first.candidates('111');
    now += 13 * 60 * 60 * 1000;
    const second = new YandexUncensored({
      dataDir, enabled: () => true, now: () => now,
      fetchText: async () => { throw new Error('offline'); },
    });
    expect(await second.candidates('111')).toContain(fckTrack(111));
    expect(second.status().error).toBe('offline');
  });

  it('returns no candidates when every catalogue is unavailable and no cache exists', async () => {
    const catalog = new YandexUncensored({
      dataDir: makeDir(), enabled: () => true,
      fetchText: async () => { throw new Error('offline'); },
    });
    expect(await catalog.candidates('111')).toEqual([]);
    expect(catalog.status().error).toBe('offline');
  });
});
