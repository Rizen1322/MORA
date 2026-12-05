import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseFile } from 'music-metadata';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../app.ts';
import { kvGet, kvSet } from '../db.ts';
import { findLyrics, lyricsFromText, sanitizeLyrics, sidecarLyrics, type Lyrics, type TimedLyricLine } from '../lyrics.ts';
import { YandexProvider } from '../providers/yandex.ts';

const lyricKey = (hash: string) => hash.replace(/[^a-zA-Z0-9]/g, '_');

const NONE_TTL = 6 * 3600_000;

/** Lyrics per recording (content hash): a chosen alternative version has its own timing and offset. */
export function registerLyricsRoutes(app: FastifyInstance, s: Services): void {
  const { lib, db } = s;
  const dir = path.join(s.cfg.dataDir, 'cache', 'lyrics');
  const pending = new Map<string, Promise<Lyrics>>();
  const present = (rawLyrics: Lyrics, hash: string, offsetMs: number) => {
    const lyrics = sanitizeLyrics(rawLyrics);
    const wordLines: TimedLyricLine[] | null = lyrics.source === 'edit' || lyrics.lines.some(line => line.words?.length)
      ? null : s.stems.wordLyrics(hash);
    return { ...lyrics, ...(wordLines?.length ? { wordLines } : {}), offsetMs };
  };

  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>('/api/tracks/:id/lyrics', async (req, reply) => {
    const t = lib.get(req.params.id);
    const media = lib.media(req.params.id);
    if (!t || !media) return reply.code(404).send({ error: 'трек не найден' });
    const key = lyricKey(media.content_hash);
    const file = path.join(dir, `${key}.json`);
    const offsetMs = kvGet<number>(db, `lyricsOffset:${key}`, 0);
    const edit = kvGet<Lyrics | null>(db, `lyricsEdit:${key}`, null);
    if (edit) return present(edit, media.content_hash, offsetMs);
    const sources = lib.sources(media.id);
    const local = sources.find(src => src.kind !== 'remote' && src.path)?.path;
    if (local) {
      const sidecar = await sidecarLyrics(local).catch(() => null);
      if (sidecar) return present(sidecar, media.content_hash, offsetMs);
    }
    let cached: Lyrics | undefined;
    if (req.query.refresh !== '1' && fs.existsSync(file)) {
      try {
        const c = JSON.parse(await fsp.readFile(file, 'utf8')) as { at: number; lyrics: Lyrics; version?: number };
        const oldWordTags = (c.version ?? 0) < 2 && c.lyrics.lines.some(line => /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/.test(line.text));
        const hasNeteaseJson = (c.version ?? 0) < 4 && (c.lyrics.plain.includes('{"t":') || c.lyrics.lines.some(line => line.text.includes('{"t":')));
        if (!oldWordTags && !hasNeteaseJson && (c.lyrics.status === 'synced' || ((c.version ?? 0) >= 3 && Date.now() - c.at < NONE_TTL)))
          return present(c.lyrics, media.content_hash, offsetMs);
        if (c.lyrics.status === 'plain') cached = sanitizeLyrics(c.lyrics);
      } catch { /* rebuilt below */ }
    }
    // Ready local words must not wait behind a cold/offline LRCLIB lookup.
    const wordLines=s.stems.wordLyrics(media.content_hash);
    if(wordLines?.length)return {status:'synced',source:null,lines:wordLines.map(({t,text})=>({t,text})),
      plain:wordLines.map(l=>l.text).join('\n'),wordLines,offsetMs};
    const lookup = async (): Promise<Lyrics> => {
      let lyrics: Lyrics | null = null;
      if (local) {
        const tag = await parseFile(local, { skipCovers: true }).then(result => result.common.lyrics?.find(item => !!item.text)?.text).catch(() => undefined);
        if (tag) lyrics = lyricsFromText(tag, 'tag');
      }
      const yandex = s.providers?.get('yandex');
      const remote = sources.find(src => src.provider === 'yandex' && src.kind === 'remote' && src.external_id);
      let restored = false;
      try { restored = !!remote && JSON.parse(remote.meta).audioOrigin === 'uncensored'; } catch { /* older source */ }
      lyrics ??= await findLyrics({ title: media.title ?? t.title, artist: media.artist ?? t.artist,
        album: media.album ?? t.album, duration: media.duration }, undefined,
      yandex instanceof YandexProvider && remote?.external_id && !restored ? async signal => {
        const text = await yandex.lyrics(remote.external_id!, signal);
        return text ? lyricsFromText(text, 'yandex') : null;
      } : undefined);
      await fsp.mkdir(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      if (lyrics.status === 'none' && cached && cached.status !== 'none') lyrics = cached;
      await fsp.writeFile(tmp, JSON.stringify({ at: Date.now(), version: 4, lyrics }));
      await fsp.rename(tmp, file);
      return lyrics;
    };
    // Full-screen and sidebar panels may request the same recording together.
    // Share both lookup and cache write, avoiding duplicate requests/temp-file races.
    let job = pending.get(key);
    if (!job) {
      job = lookup().finally(() => pending.delete(key));
      pending.set(key, job);
    }
    let lyrics: Lyrics;
    try { lyrics = await job; }
    catch (e) {
      if (cached) return present(cached, media.content_hash, offsetMs);
      req.log.warn({ err: e }, 'Lyrics lookup failed');
      return reply.code(502).send({ error: (e as Error).name === 'TimeoutError' ? 'Сервис текстов не ответил. Попробуйте чуть позже.' : 'Сервис текстов временно недоступен. Попробуйте чуть позже.', kind: 'network' });
    }
    return present(lyrics, media.content_hash, offsetMs);
  });

  app.put<{ Params: { id: string }; Body: { text?: unknown; translation?: unknown; romanized?: unknown; target?: unknown } }>
    ('/api/tracks/:id/lyrics/edit', { bodyLimit: 700_000 }, async (req, reply) => {
    let media = lib.media(req.params.id);
    if (!media) return reply.code(404).send({ error: 'трек не найден' });
    const { text, translation, romanized, target } = req.body ?? {};
    if (typeof text !== 'string' || text.length > 200_000 || [translation, romanized].some(value =>
      value !== undefined && (typeof value !== 'string' || value.length > 180_000)) || !['library', 'sidecar', 'tags'].includes(String(target)))
      return reply.code(400).send({ error: 'Не удалось прочитать редакцию текста' });
    try {
      if (target === 'sidecar') {
        const file = lib.sources(media.id).find(src => src.kind !== 'remote' && src.path)?.path;
        if (!file) throw Error('Файл LRC можно сохранить рядом со своим локальным аудио');
        const dest = file.slice(0, -path.extname(file).length) + '.lrc';
        const temp = dest + '.' + crypto.randomUUID() + '.tmp';
        try {
          await fsp.writeFile(temp, text, { flag: 'wx' });
          await fsp.rename(temp, dest);
        } finally { await fsp.unlink(temp).catch(() => {}); }
      } else if (target === 'tags') {
        await lib.writeTags(media.id, { lyrics: text });
        media = lib.media(req.params.id)!;
      }
      const key = lyricKey(media.content_hash);
      const edited = { ...lyricsFromText(text, 'edit'),
        ...(typeof translation === 'string' && translation.trim() ? { translation } : {}),
        ...(typeof romanized === 'string' && romanized.trim() ? { romanized } : {}) };
      kvSet(db, `lyricsEdit:${key}`, edited);
      s.events.emit({ type: 'lyrics', trackId: req.params.id, hash: media.content_hash });
      return present(edited, media.content_hash, kvGet<number>(db, `lyricsOffset:${key}`, 0));
    } catch (error) { return reply.code(422).send({ error: (error as Error).message }); }
  });

  app.put<{ Params: { id: string }; Body: { offsetMs?: number } }>('/api/tracks/:id/lyrics/offset', async (req, reply) => {
    const media = lib.media(req.params.id);
    const ms = Number(req.body?.offsetMs);
    if (!media) return reply.code(404).send({ error: 'трек не найден' });
    if (!Number.isFinite(ms) || Math.abs(ms) > 30000) return reply.code(400).send({ error: 'сдвиг вне диапазона ±30 с' });
    kvSet(db, `lyricsOffset:${media.content_hash.replace(/[^a-zA-Z0-9]/g, '_')}`, Math.round(ms));
    return { ok: true };
  });
}
