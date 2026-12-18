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
import { networkFetch } from '../rust-network.ts';
import { createLyricSearch, type LyricSearchDocument } from '../lyrics-search.ts';

const lyricKey = (hash: string) => hash.replace(/[^a-zA-Z0-9]/g, '_');

const NONE_TTL = 6 * 3600_000;

/** Lyrics per recording (content hash): a chosen alternative version has its own timing and offset. */
export function registerLyricsRoutes(app: FastifyInstance, s: Services): void {
  const { lib, db } = s;
  const dir = path.join(s.cfg.dataDir, 'cache', 'lyrics');
  const pending = new Map<string, Promise<Lyrics>>();
  let searchIndex: { value: ReturnType<typeof createLyricSearch>; expires: number } | undefined;
  let buildingIndex: Promise<ReturnType<typeof createLyricSearch>> | undefined;
  let searchRevision = 0;
  const invalidateSearch = () => { searchRevision++; searchIndex = undefined; };
  const unsubscribe = s.events?.on?.(event => {
    if (event.type === 'library' || event.type === 'lyrics') invalidateSearch();
  });
  if (unsubscribe) app.addHook('onClose', (_app, done) => { unsubscribe(); done(); });

  let localTags = new Map<string, { size: number; modified: number; text?: string }>();
  const buildLyricsSearch = async () => {
    const revision = searchRevision;
    const tracks = lib.all();
    const byId = new Map(tracks.map(track => [track.id, track]));
    const bindings = db.prepare('SELECT track_id, asset_id FROM track_bindings').all() as { track_id: string; asset_id: string }[];
    const assets = new Map(bindings.map(row => [row.track_id, row.asset_id]));
    const localSources = db.prepare("SELECT track_id, path FROM track_sources WHERE kind <> 'remote' AND path IS NOT NULL ORDER BY id").all() as { track_id: string; path: string }[];
    const localPaths = new Map(localSources.reverse().map(row => [row.track_id, row.path]));
    const reads = new Map<string, Promise<Lyrics | null>>();
    const newTags = new Map<string, { size: number; modified: number; text?: string }>();
    const readTag = async (local: string) => {
      const info = await fsp.stat(local).catch(() => null);
      if (!info?.isFile()) return undefined;
      const last = localTags.get(local);
      if (last?.size === info.size && last.modified === info.mtimeMs) {
        newTags.set(local, last);
        return last.text;
      }
      const text = await parseFile(local, { skipCovers: true })
        .then(result => result.common.lyrics?.find(item => !!item.text)?.text).catch(() => undefined);
      newTags.set(local, { size: info.size, modified: info.mtimeMs, text });
      return text;
    };
    const read = async (hash: string, local: string | undefined): Promise<Lyrics | null> => {
      const key = lyricKey(hash);
      const edit = kvGet<Lyrics | null>(db, `lyricsEdit:${key}`, null);
      if (edit) return edit;
      const sidecar = local ? await sidecarLyrics(local).catch(() => null) : null;
      if (sidecar) return sidecar;
      const cached = await fsp.readFile(path.join(dir, `${key}.json`), 'utf8')
        .then(raw => sanitizeLyrics((JSON.parse(raw) as { lyrics: Lyrics }).lyrics))
        .catch(() => null);
      if (cached?.status === 'synced') return cached;
      const lines = s.stems.wordLyrics(hash);
      if (lines?.length) return { status: 'synced', source: null, lines, plain: lines.map(line => line.text).join('\n') };
      const tag = local ? await readTag(local) : undefined;
      return tag ? lyricsFromText(tag, 'tag') : cached;
    };
    const documents: LyricSearchDocument[] = [];
    for (let i = 0; i < tracks.length; i += 8) {
      const batch = await Promise.all(tracks.slice(i, i + 8).map(async track => {
        const media = byId.get(assets.get(track.id) ?? track.id) ?? track;
        const hash = media.content_hash;
        if (!hash) return null;
        const local = localPaths.get(media.id);
        const readKey = JSON.stringify([hash, local]);
        let job = reads.get(readKey);
        if (!job) { job = read(hash, local); reads.set(readKey, job); }
        const lyrics = await job;
        return lyrics?.status && lyrics.status !== 'none'
          ? { trackId: track.id, recordingId: media.id, offsetMs: kvGet<number>(db, `lyricsOffset:${lyricKey(hash)}`, 0), lyrics }
          : null;
      }));
      documents.push(...batch.filter(document => document !== null));
    }
    const value = createLyricSearch(documents);
    localTags = newTags;
    if (revision === searchRevision) searchIndex = { value, expires: Date.now() + 60_000 };
    return value;
  };

  app.get<{ Querystring: { q?: string } }>('/api/lyrics/search', async (req, reply) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (query.length > 200) return reply.code(400).send({ error: 'Search query is too long' });
    if (!/[\p{L}\p{N}]/u.test(query)) return { items: [], indexedTracks: 0 };
    if (!searchIndex || searchIndex.expires <= Date.now()) {
      buildingIndex ??= buildLyricsSearch().finally(() => { buildingIndex = undefined; });
      const index = await buildingIndex;
      return { items: index.find(query), indexedTracks: index.indexedTracks };
    }
    return { items: searchIndex.value.find(query), indexedTracks: searchIndex.value.indexedTracks };
  });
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
      invalidateSearch();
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
    invalidateSearch();
    return { ok: true };
  });

  /** Translates lyrics line-by-line while preserving [mm:ss.xx] LRC timestamps and metadata tags. */
  app.post<{ Body: { text?: unknown; source?: unknown; target?: unknown } }>(
    '/api/lyrics/translate',
    { bodyLimit: 300_000 },
    async (req, reply) => {
      const text = typeof req.body?.text === 'string' ? req.body.text : '';
      const target = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
      const source = typeof req.body?.source === 'string' && req.body.source.trim() ? req.body.source.trim() : 'auto';
      if (!text.trim() || text.length > 180_000) {
        return reply.code(400).send({ error: 'Передайте текст песни для перевода' });
      }
      if (!/^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(target)) {
        return reply.code(400).send({ error: 'Укажите корректный язык перевода' });
      }
      if (source !== 'auto' && !/^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(source)) {
        return reply.code(400).send({ error: 'Укажите корректный исходный язык' });
      }

      const headerRe = /^\s*\[(?:ti|ar|al|au|by|offset|length|re|ve|la):[^\]]*\]\s*$/i;
      const lineStampRe = /^((?:\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+)\s*(.*)$/;
      const wordTagRe = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;
      const rawLines = text.split(/\r?\n/);

      interface LineEntry {
        rawIndex: number;
        prefix: string;
        cleanBody: string;
      }

      const outLines = [...rawLines];
      const toTranslate: LineEntry[] = [];

      rawLines.forEach((line, rawIndex) => {
        if (!line.trim() || headerRe.test(line)) return;
        const m = lineStampRe.exec(line);
        const prefix = m ? m[1] : '';
        const body = m ? m[2] : line;
        const cleanBody = body.replace(wordTagRe, '').replace(/\s+/g, ' ').trim();
        if (!cleanBody) {
          outLines[rawIndex] = prefix;
          return;
        }
        toTranslate.push({ rawIndex, prefix, cleanBody });
      });

      if (toTranslate.length === 0) {
        return { translated: outLines.join('\n') };
      }

      const gtxTranslate = async (q: string): Promise<{ text: string; detectedSource?: string }> => {
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(q)}`;
        const res = await networkFetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload = await res.json() as unknown[];
        const segments = Array.isArray(payload[0]) ? (payload[0] as unknown[][]) : [];
        const joined = segments.map((seg) => (typeof seg?.[0] === 'string' ? seg[0] : '')).join('');
        const detectedSource = typeof payload[2] === 'string' ? payload[2] : undefined;
        return { text: joined, detectedSource };
      };

      const chunks: LineEntry[][] = [];
      let current: LineEntry[] = [];
      let currentLen = 0;
      for (const entry of toTranslate) {
        const nextLen = currentLen + entry.cleanBody.length + 1;
        if (current.length > 0 && (nextLen > 1400 || current.length >= 30)) {
          chunks.push(current);
          current = [];
          currentLen = 0;
        }
        current.push(entry);
        currentLen += entry.cleanBody.length + 1;
      }
      if (current.length > 0) chunks.push(current);

      let detectedSource: string | undefined;
      try {
        for (const chunk of chunks) {
          const joined = chunk.map((item) => item.cleanBody).join('\n');
          const res = await gtxTranslate(joined);
          detectedSource ??= res.detectedSource;
          const translatedParts = res.text.split(/\r?\n/).map((s) => s.trim());

          if (translatedParts.length === chunk.length) {
            chunk.forEach((entry, i) => {
              const lineText = translatedParts[i] || entry.cleanBody;
              outLines[entry.rawIndex] = entry.prefix ? `${entry.prefix}${lineText}` : lineText;
            });
          } else {
            // Fallback per-line translation in small parallel slices if newline alignment shifted.
            for (let i = 0; i < chunk.length; i += 5) {
              const slice = chunk.slice(i, i + 5);
              const singleResults = await Promise.all(slice.map((item) => gtxTranslate(item.cleanBody)));
              slice.forEach((entry, offset) => {
                const lineText = singleResults[offset].text.replace(/\r?\n/g, ' ').trim() || entry.cleanBody;
                outLines[entry.rawIndex] = entry.prefix ? `${entry.prefix}${lineText}` : lineText;
              });
            }
          }
        }
        return { translated: outLines.join('\n'), ...(detectedSource ? { detectedSource } : {}) };
      } catch (error) {
        req.log.warn({ err: error }, 'Lyrics translate failed');
        return reply.code(502).send({ error: 'Сервис перевода временно недоступен. Попробуйте чуть позже или используйте локальный перевод.' });
      }
    },
  );
}
