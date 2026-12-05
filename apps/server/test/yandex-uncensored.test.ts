import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { YandexUncensored, validateUncensoredMediaUrl } from '../src/providers/yandex-uncensored.ts';

const OWN_URL = 'https://raw.githubusercontent.com/Iakovyt/Yandex-Music-UnCensored-Data/refs/heads/main/catalog.json';
const FCK_URL = 'https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/list_v2.json';
const FK_URL = 'https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json';
const ownTrack = (id: number) => `https://raw.githubusercontent.com/Iakovyt/Yandex-Music-UnCensored-Data/refs/heads/main/tracks/${id}`;
const fckTrack = (id: number) => `https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/${id}`;
const fkTrack = (id: number) => `https://raw.githubusercontent.com/fcensor-data/FkCensorData_02/refs/heads/main/tracks/${id}`;

const ownDoc = JSON.stringify({
  version: '0.2.0',
  tracks: [
    { id: 111, status: 'verified', url: ownTrack(111), durationMs: 3000 },
    { id: 222, status: 'pending_review', url: ownTrack(222) },
    { id: 666, status: 'verified', url: 'https://evil.example/tracks/666' },
  ],
});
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
const fkDoc = JSON.stringify({
  sources: [{
    tracks: {},
    tracksStorages: [
      { urlTemplate: 'raw.githubusercontent.com/fcensor-data/FkCensorData_02/refs/heads/main/tracks/%%', trackIds: [444, { id: 777 }] },
      { urlTemplate: 'evil.example/tracks/%%', trackIds: [999] },
    ],
  }],
});

describe('restored-audio catalog', () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automix-uncensored-'));
    dirs.push(dir);
    return dir;
  };
  afterAll(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

  const documents = (): Record<string, string> => ({ [OWN_URL]: ownDoc, [FCK_URL]: fckDoc, [FK_URL]: fkDoc });
  const fetchText = async (url: string) => {
    const text = documents()[url];
    if (!text) throw new Error('unexpected fixture URL');
    return text;
  };

  it('accepts only the audited repositories and exact numeric IDs', () => {
    expect(validateUncensoredMediaUrl(ownTrack(111), '111').hostname).toBe('raw.githubusercontent.com');
    expect(validateUncensoredMediaUrl(fckTrack(111), '111').pathname).toContain('/tracks/111');
    expect(validateUncensoredMediaUrl(fkTrack(111), '111').pathname).toContain('/tracks/111');
    for (const bad of [
      `https://evil.example/tracks/111`,
      `https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/111?x=1`,
      `https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/111/../../etc`,
      `http://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/111`,
      `https://raw.githubusercontent.com/fcensor-data/FkCensorData_999/refs/heads/main/tracks/111`,
    ]) expect(() => validateUncensoredMediaUrl(bad, '111')).toThrow();
    expect(() => validateUncensoredMediaUrl(ownTrack(111), '112')).toThrow();
  });

  it('orders candidates own → FckCensor → FkCensor and ignores unverified or foreign URLs', async () => {
    let now = Date.now();
    const catalog = new YandexUncensored({ dataDir: makeDir(), enabled: () => true, now: () => now, fetchText });
    const first = await catalog.candidates('111');
    expect(first[0]).toBe(ownTrack(111));
    expect(first).toContain(fckTrack(111));
    expect(first).not.toContain(fkTrack(111));
    expect(await catalog.candidates('222')).toEqual([]);
    expect(await catalog.candidates('333')).toEqual([fckTrack(333)]);
    expect(await catalog.candidates('444')).toEqual([fkTrack(444)]);
    expect(await catalog.candidates('666')).toEqual([fckTrack(666)]);
    expect(await catalog.candidates('999')).toEqual([]);
    expect(await catalog.candidates('not-a-track')).toEqual([]);
    expect(catalog.status()).toMatchObject({ ready: true, entries: 5, counts: { own: 1, fck: 3, fk: 2 }, error: null });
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

  it('verifies the first native candidate and keeps the rest as an unchecked fallback', async () => {
    const heads: Record<string, boolean> = { [ownTrack(111)]: true, [fckTrack(111)]: false };
    const catalog = new YandexUncensored({
      dataDir: makeDir(), enabled: () => true, fetchText,
      head: async (url) => heads[url] === true,
    });
    expect(await catalog.nativeCandidates('111')).toEqual([ownTrack(111), fckTrack(111)]);
  });

  it('reuses a valid disk cache when the network is unavailable', async () => {
    const dataDir = makeDir();
    const first = new YandexUncensored({ dataDir, enabled: () => true, fetchText });
    expect(await first.candidates('444')).toEqual([fkTrack(444)]);
    const second = new YandexUncensored({
      dataDir, enabled: () => true,
      fetchText: async () => { throw new Error('offline'); },
    });
    expect(await second.candidates('444')).toEqual([fkTrack(444)]);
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
    expect(await second.candidates('111')).toContain(ownTrack(111));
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
