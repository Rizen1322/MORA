import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { q } from '../src/db.ts';
import { readMusicPassport } from '../src/music-passport.ts';

it('builds a passport from meaningful plays, preserving the first and last listen across periods', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mora-passport-'));
  const app = await createApp({ dataDir: dir, port: 0, accessToken: null, stemsPython: null }, { startWorkers: false });
  try {
    const { db, lib } = app.services;
    const url = '/api/library/music-passport';
    const empty = await app.app.inject(url);
    expect(empty.statusCode, empty.body).toBe(200);
    expect(empty.json()).toMatchObject({ recent: { playedMs: 0, discoveries: [] }, forgotten: [] });
    expect(empty.json().periods).toHaveLength(12);

    const now = new Date(2026, 5, 15, 12);
    const addTrack = (key: string, genre: string, year: number | null, reaction = 0) => {
      const track = lib.addRemote({ provider: 'youtube', externalId: key, title: key, artist: 'Artist', duration: 180, meta: {} });
      q(db, 'UPDATE tracks SET genre=?,year=? WHERE id=?').run(genre, year, track.id);
      if (reaction) q(db, 'INSERT INTO reactions(track_id,value,updated_at) VALUES(?,?,?)').run(track.id, reaction, now.getTime());
      return track.id;
    };
    const reused = addTrack('passport-reused', 'Jazz', 1999);
    const discovery = addTrack('passport-discovery', ' jazz ', 2010);
    const unknown = addTrack('passport-unknown', '', null);
    const short = addTrack('passport-short', 'Metal', 1980);
    const skipped = addTrack('passport-skipped', 'R&B', 2000, -1);
    const repeat = addTrack('passport-repeat', 'Folk', 1986);
    const liked = addTrack('passport-liked', 'Disco', 1979, 1);

    const insert = q(db, 'INSERT INTO plays(track_id,started_at,played_ms) VALUES(?,?,?)');
    const old = new Date(2024, 10, 4, 12).getTime();
    const may = new Date(2026, 4, 8, 12).getTime();
    const june = new Date(2026, 5, 3, 12).getTime();
    insert.run(reused, old, 60_000);
    insert.run(reused, may, 60_000);
    insert.run(reused, june, 120_000);
    insert.run(discovery, old, 29_999);
    insert.run(discovery, june, 60_000);
    insert.run(discovery, new Date(2026, 5, 20, 12).getTime(), 120_000);
    insert.run(unknown, june, 60_000);
    insert.run(short, june, 29_999);
    insert.run(liked, old, 30_000);
    for (let i = 0; i < 3; i++) {
      insert.run(repeat, old + i * 86_400_000, 120_000);
      insert.run(skipped, old + i * 86_400_000, 120_000);
    }

    const passport = readMusicPassport(db, now);
    expect(passport.recent).toMatchObject({
      playedMs: 300_000, uniqueTracks: 3, discoveryCount: 2,
      genres: [{ label: 'Jazz', share: 80 }],
      epochs: [{ label: '1990', share: 60 }, { label: '2010', share: 20 }],
      genreCoverage: 80, epochCoverage: 80,
    });
    expect(passport.recent.discoveries.map(track => track.id).sort()).toEqual([discovery, unknown].sort());
    expect(passport.periods.at(-2)).toMatchObject({ key: '2026-05', playedMs: 60_000, discoveryCount: 0 });
    expect(passport.periods.at(-1)).toMatchObject({ key: '2026-06', playedMs: 240_000, discoveryCount: 2 });
    expect(passport.forgotten).toMatchObject([{ id: liked, lastAt: old }, { id: repeat, lastAt: old + 2 * 86_400_000 }]);
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
