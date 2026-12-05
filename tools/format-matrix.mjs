#!/usr/bin/env node
/**
 * MORA format matrix: generate short synthetic fixtures with the repo's own FFmpeg,
 * import them through the real server Library, verify tags/probe/analysis and write
 * docs/format-matrix.json + docs/format-matrix.md.
 *
 *   node tools/format-matrix.mjs
 *   node tools/format-matrix.mjs --keep-temp --duration=2.5 --format=wav,flac,mp3
 *
 * The script re-executes itself with the tsx loader because the server sources are
 * TypeScript (and packages/core uses TS syntax that Node's strip-only mode rejects).
 * Only synthetic tones are created; no user media is read, copied or modified.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DOCS = path.join(ROOT, 'docs');
const SCRIPT = fileURLToPath(import.meta.url);
const TITLE_PREFIX = 'MORA format matrix';
const ARTIST = 'MORA format matrix';
const ALBUM = 'Synthetic fixtures';

// --- 1. re-exec with tsx so ../apps/server/src/*.ts and @automix/core load ------------------
if (!process.env.MORA_FORMAT_MATRIX_CHILD) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, ...process.argv.slice(2)], {
    stdio: 'inherit',
    cwd: ROOT,
    env: { ...process.env, MORA_FORMAT_MATRIX_CHILD: '1' },
  });
  process.exit(child.status ?? 1);
}

// --- 2. arguments -------------------------------------------------------------------------
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq === -1 ? true : hit.slice(eq + 1);
};
const keepTemp = arg('keep-temp', false) === true;
const durationSec = Number(arg('duration', '2.5'));
const analysisTimeoutMs = Number(arg('analysis-timeout', '120')) * 1000;
const onlyFormats = String(arg('format', '')).split(',').map((s) => s.trim()).filter(Boolean);

if (!Number.isFinite(durationSec) || durationSec < 1 || durationSec > 10) {
  console.error('--duration must be between 1 and 10 seconds');
  process.exit(2);
}

// --- 3. process helper -------------------------------------------------------------------
// Child stdout/stderr are redirected to temp files instead of pipes: some sandboxed
// environments deny piped stdio to child processes, while inherited file handles work.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mora-format-matrix-'));
process.on('exit', () => {
  // The normal path removes it explicitly; this covers failures before that point.
  if (!keepTemp) { try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {} }
});
let procSeq = 0;
function runProcess(file, args, { timeout = 60000 } = {}) {
  const outFile = path.join(tempRoot, `proc-${++procSeq}.out`);
  const errFile = path.join(tempRoot, `proc-${procSeq}.err`);
  const outFd = fs.openSync(outFile, 'w');
  const errFd = fs.openSync(errFile, 'w');
  try {
    const result = spawnSync(file, args, { stdio: ['ignore', outFd, errFd], windowsHide: true, timeout });
    return {
      ok: result.status === 0,
      status: result.status,
      error: result.error,
      out: fs.readFileSync(outFile, 'utf8'),
      err: fs.readFileSync(errFile, 'utf8'),
    };
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    fs.rmSync(outFile, { force: true });
    fs.rmSync(errFile, { force: true });
  }
}

// --- 4. locate and inspect FFmpeg ---------------------------------------------------------
function readDotEnv() {
  const file = path.join(ROOT, '.env');
  const values = {};
  if (!fs.existsSync(file)) return values;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#')) values[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
  }
  return values;
}
const dotEnv = readDotEnv();
const fmDir = (name) => path.join(ROOT, 'apps/desktop-tauri/build/ffmpeg', name);
const ffmpegCandidates = [
  ['--ffmpeg', arg('ffmpeg', '')],
  ['process.env.FFMPEG_PATH', process.env.FFMPEG_PATH || ''],
  ['.env FFMPEG_PATH', dotEnv.FFMPEG_PATH || ''],
  ['apps/desktop/vendor/ffmpeg', path.join(ROOT, 'apps/desktop/vendor/ffmpeg/ffmpeg.exe')],
  ['apps/desktop-tauri/build/ffmpeg', fmDir('ffmpeg.exe')],
  ['apps/desktop-tauri/build/resources/ffmpeg', path.join(ROOT, 'apps/desktop-tauri/build/resources/ffmpeg/ffmpeg.exe')],
  ['apps/desktop-tauri/src-tauri/target/release/resources/ffmpeg', path.join(ROOT, 'apps/desktop-tauri/src-tauri/target/release/resources/ffmpeg/ffmpeg.exe')],
  ['PATH', 'ffmpeg'],
].filter(([, value]) => value);
const ffprobeCandidates = [
  ['--ffprobe', arg('ffprobe', '')],
  ['process.env.FFPROBE_PATH', process.env.FFPROBE_PATH || ''],
  ['.env FFPROBE_PATH', dotEnv.FFPROBE_PATH || ''],
  ['apps/desktop/vendor/ffmpeg', path.join(ROOT, 'apps/desktop/vendor/ffmpeg/ffprobe.exe')],
  ['apps/desktop-tauri/build/ffmpeg', fmDir('ffprobe.exe')],
  ['apps/desktop-tauri/build/resources/ffmpeg', path.join(ROOT, 'apps/desktop-tauri/build/resources/ffmpeg/ffprobe.exe')],
  ['apps/desktop-tauri/src-tauri/target/release/resources/ffmpeg', path.join(ROOT, 'apps/desktop-tauri/src-tauri/target/release/resources/ffmpeg/ffprobe.exe')],
  ['PATH', 'ffprobe'],
].filter(([, value]) => value);

function firstWorking(candidates, args = ['-version']) {
  const checked = [];
  for (const [source, file] of candidates) {
    let exists = false;
    if (file !== 'ffmpeg' && file !== 'ffprobe') exists = fs.existsSync(file);
    else exists = true; // bare name: resolved through PATH by spawn
    if (!exists) { checked.push({ source, file, found: false, works: false }); continue; }
    const probe = runProcess(file, args, { timeout: 15000 });
    if (probe.ok) {
      checked.push({ source, file, found: true, works: true, firstLine: probe.out.split(/\r?\n/)[0] });
      return { file, source, checked, version: probe.out.split(/\r?\n/)[0] };
    }
    checked.push({ source, file, found: true, works: false,
      error: String(probe.error?.message ?? probe.err ?? 'spawn failed').slice(0, 200) });
  }
  return { file: null, source: null, checked };
}
const ffmpeg = firstWorking(ffmpegCandidates);
if (!ffmpeg.file) {
  console.error('FFmpeg not found. Checked:', JSON.stringify(ffmpeg.checked, null, 2));
  console.error('Install FFmpeg or set FFMPEG_PATH in .env.');
  process.exit(2);
}
const ffprobe = firstWorking(ffprobeCandidates);
if (!ffprobe.file) {
  console.error('FFprobe not found. This tool needs ffprobe from the same FFmpeg build (the server probe uses it).');
  process.exit(2);
}

const encodersRun = runProcess(ffmpeg.file, ['-hide_banner', '-encoders'], { timeout: 20000 });
const muxersRun = runProcess(ffmpeg.file, ['-hide_banner', '-muxers'], { timeout: 20000 });
const encoderList = new Set([...encodersRun.out.matchAll(/^\s*A[.A-Z]{5}\s+(\S+)/gm)].map((m) => m[1]));
const muxerList = new Set([...muxersRun.out.matchAll(/^\s*E\s+(\S+)/gm)].map((m) => m[1]));

// --- 5. formats ---------------------------------------------------------------------------
const FORMATS = [
  { id: 'wav', ext: '.wav', encoder: 'pcm_s16le', muxers: ['wav'], codecArgs: ['-c:a', 'pcm_s16le'], note: 'PCM 16 bit' },
  { id: 'flac', ext: '.flac', encoder: 'flac', muxers: ['flac'], codecArgs: ['-c:a', 'flac'], note: 'FLAC lossless' },
  { id: 'mp3', ext: '.mp3', encoder: 'libmp3lame', muxers: ['mp3'], codecArgs: ['-c:a', 'libmp3lame', '-b:a', '192k'], note: 'MP3 192 kbps' },
  { id: 'm4a', ext: '.m4a', encoder: 'aac', muxers: ['ipod', 'mp4', 'mov'], codecArgs: ['-c:a', 'aac', '-b:a', '192k'], note: 'AAC 192 kbps in MP4' },
  { id: 'ogg', ext: '.ogg', encoder: 'libvorbis', muxers: ['ogg'], codecArgs: ['-c:a', 'libvorbis', '-q:a', '4'], note: 'Vorbis' },
  // This libopus build accepts only 48/24/16/12/8 kHz; real Opus files are normally 48 kHz.
  { id: 'opus', ext: '.opus', encoder: 'libopus', muxers: ['opus', 'ogg'], codecArgs: ['-c:a', 'libopus', '-b:a', '96k'], sampleRate: 48000, note: 'Opus 96 kbps, 48 kHz (libopus rejects 44.1 kHz here)' },
];
const formats = FORMATS.filter((f) => !onlyFormats.length || onlyFormats.includes(f.id));

// --- 6. temp workspace --------------------------------------------------------------------
const fixtureDir = path.join(tempRoot, 'fixtures');
const dataDir = path.join(tempRoot, 'data');
fs.mkdirSync(fixtureDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
// Environment must be set before config.ts is imported: it loads the repo .env otherwise.
process.env.AUTOMIX_DATA_DIR = dataDir;
process.env.FFMPEG_PATH = ffmpeg.file;
process.env.FFPROBE_PATH = ffprobe.file ?? 'ffprobe';
process.env.ANALYSIS_WORKERS = '1';
process.env.AUTOMIX_WEB_DIST = path.join(tempRoot, 'no-web');

const { loadConfig, ensureDirs } = await import('../apps/server/src/config.ts');
const { openDb, q } = await import('../apps/server/src/db.ts');
const { EventHub } = await import('../apps/server/src/events.ts');
const { FfmpegTools } = await import('../apps/server/src/ffmpeg.ts');
const { Library } = await import('../apps/server/src/library.ts');
const { AnalysisService, PRIORITY } = await import('../apps/server/src/analysis.ts');
const { parseFile } = await import('music-metadata');

const cfg = loadConfig();
ensureDirs(cfg);
const db = openDb(cfg.dataDir);
const events = new EventHub();
const ff = new FfmpegTools(cfg.ffmpeg, cfg.ffprobe, cfg.decoderRust);
const ffmpegVersion = await ff.version();
const lib = new Library(db, cfg, ff, events);
const analysis = new AnalysisService(db, cfg, lib, events);
lib.onTrackAdded = (track) => analysis.ensure(track, PRIORITY.imported);
analysis.start();

// --- 7. run the matrix --------------------------------------------------------------------
const results = [];
const pad = (n) => String(n).padStart(2, '0');
const stamp = () => `${pad(new Date().getHours())}:${pad(new Date().getMinutes())}:${pad(new Date().getSeconds())}`;
const log = (line) => console.log(`[${stamp()}] ${line}`);

function generate(format, file) {
  const rate = format.sampleRate ?? 44100;
  const args = [
    '-hide_banner', '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${rate}:duration=${durationSec}`,
    '-ac', '2', '-ar', String(rate),
    '-metadata', `title=${TITLE_PREFIX} ${format.id}`,
    '-metadata', `artist=${ARTIST}`,
    '-metadata', `album=${ALBUM}`,
    '-metadata', 'comment=generated by tools/format-matrix.mjs',
    ...format.codecArgs, file,
  ];
  const run = runProcess(ffmpeg.file, args, { timeout: 60000 });
  if (!run.ok) {
    throw new Error(`ffmpeg exited ${run.status ?? run.error?.code ?? '?'}: ${(run.err || run.out).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
  }
  return `ffmpeg ${args.join(' ')}`.replace(file, `<temp>/fixtures/matrix${format.ext}`);
}

async function waitForAnalysis(track) {
  const states = [];
  const startedAt = Date.now();
  for (;;) {
    const status = analysis.statusOf(track.content_hash);
    const label = status.status;
    if (states.at(-1) !== label) states.push(label);
    if (label === 'done' || label === 'error') {
      const row = q(db, 'SELECT status, summary, data, error, elapsed_ms FROM analysis WHERE content_hash = ? AND version = (SELECT version FROM analysis WHERE content_hash = ? ORDER BY updated_at DESC LIMIT 1)')
        .get(track.content_hash, track.content_hash);
      let summary = null, warnings = [];
      try { summary = row?.summary ? JSON.parse(row.summary) : null; } catch {}
      try { warnings = row?.data ? (JSON.parse(row.data).warnings ?? []) : []; } catch {}
      return { started: states.includes('running') || states.includes('done'), states, finalStatus: label,
        error: status.error ?? row?.error ?? null, elapsedMs: Date.now() - startedAt,
        analyzerMs: row?.elapsed_ms ?? null, summary, warnings };
    }
    if (Date.now() - startedAt > analysisTimeoutMs) {
      return { started: states.includes('running'), states, finalStatus: 'timeout',
        error: `analysis did not finish within ${analysisTimeoutMs / 1000} s`, elapsedMs: Date.now() - startedAt };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

for (const format of formats) {
  const missing = [];
  if (!encoderList.has(format.encoder)) missing.push(`encoder ${format.encoder}`);
  if (!format.muxers.some((m) => muxerList.has(m))) missing.push(`muxer ${format.muxers.join('/')}`);
  if (missing.length) {
    results.push({ id: format.id, extension: format.ext, expectedEncoder: format.encoder, status: 'skipped', reason: `not in this FFmpeg build: ${missing.join(', ')}` });
    log(`${format.id}: skipped (${missing.join(', ')})`);
    continue;
  }
  const file = path.join(fixtureDir, `matrix${format.ext}`);
  const title = `${TITLE_PREFIX} ${format.id}`;
  try {
    const command = generate(format, file);
    const bytes = fs.statSync(file).size;
    log(`${format.id}: fixture ${bytes} bytes, importing...`);
    const { track, duplicate } = await lib.importFile(file, `matrix${format.ext}`, 'linked');
    const meta = await parseFile(file, { duration: false, skipCovers: true }).catch(() => null);
    const tagTitle = meta?.common?.title ?? null;
    const tagArtist = meta?.common?.artist ?? null;
    const tagDuration = meta?.format?.duration ?? null;
    const analysisResult = await waitForAnalysis(track);
    const durationDelta = Math.abs(track.duration - durationSec);
    const titleMatches = track.title === title;
    const artistMatches = track.artist === ARTIST;
    const durationMatches = durationDelta <= Math.max(0.15, durationSec * 0.05);
    const probeMatches = !!track.codec && track.sample_rate === (format.sampleRate ?? 44100) && track.channels === 2;
    // Analysis is reported separately: a restricted environment can block the decoder
    // process spawn, which says nothing about the format itself.
    const ok = !duplicate && titleMatches && artistMatches && durationMatches && probeMatches;
    results.push({
      id: format.id, extension: format.ext, expectedEncoder: format.encoder, note: format.note, status: ok ? 'done' : 'error',
      ...(ok ? {} : { reason: `verification failed: duplicate=${duplicate} title=${titleMatches} artist=${artistMatches} duration=${durationMatches} probe=${probeMatches}` }),
      fixture: { bytes, generationCommand: command, sampleRate: format.sampleRate ?? 44100 },
      import: { duplicate, trackId: track.id, title: track.title, artist: track.artist, album: track.album,
        durationSec: track.duration, sampleRate: track.sample_rate, channels: track.channels, codec: track.codec,
        bitrate: track.bitrate, storedBytes: track.size, cover: !!track.cover_id },
      metadataCheck: { tagTitle, tagArtist, tagDuration, titleMatches, artistMatches,
        durationMatches, durationDeltaSec: Number(durationDelta.toFixed(3)), probeMatches },
      analysis: analysisResult,
    });
    log(`${format.id}: ${ok ? 'OK' : 'FAILED'} — ${track.codec} ${track.duration.toFixed(3)} s ${track.sample_rate} Hz, analysis ${analysisResult.finalStatus}`);
  } catch (error) {
    results.push({ id: format.id, extension: format.ext, expectedEncoder: format.encoder, status: 'error',
      reason: String(error?.message ?? error).slice(0, 500) });
    log(`${format.id}: ERROR ${error?.message ?? error}`);
  }
}

await analysis.stop();
db.close();

const tested = results.filter((r) => r.status === 'done').map((r) => r.id);
const skipped = results.filter((r) => r.status === 'skipped').map((r) => ({ id: r.id, reason: r.reason }));
const failed = results.filter((r) => r.status === 'error').map((r) => ({ id: r.id, reason: r.reason }));
const analysisDone = results.filter((r) => r.analysis?.finalStatus === 'done').map((r) => r.id);
const analysisErrors = results
  .filter((r) => r.status !== 'skipped' && r.analysis && r.analysis.finalStatus !== 'done')
  .map((r) => ({ id: r.id, status: r.analysis.finalStatus, error: r.analysis.error }));
// Optional note about the run environment (e.g. a sandbox adapter for child stdio).
const runNote = process.env.MORA_FORMAT_MATRIX_NOTE || null;

const report = {
  title: 'MORA format matrix',
  generatedAt: new Date().toISOString(),
  date: new Date().toISOString().slice(0, 10),
  tool: 'tools/format-matrix.mjs',
  command: 'node tools/format-matrix.mjs',
  environment: {
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    repoRoot: '<repo>',
    note: 'fixtures and the library live in an OS temp directory and are deleted unless --keep-temp is passed',
  },
  method: [
    'Generate a synthetic 440 Hz stereo tone with the repository FFmpeg build (2.5 s by default), tagged title/artist/album.',
    'Import the fixture through apps/server/src/library.ts importFile(kind="linked") into a throwaway data directory (fresh SQLite, same schema as the app).',
    'Verify track title/artist/album/duration/sample rate/channels/codec from the library row, and independently re-read the tags with music-metadata.',
    'Queue real background analysis (AnalysisService with one worker thread) and wait for the analysis table to reach done/error.',
    'Record skips when the FFmpeg build lacks the encoder or muxer; nothing is fabricated.',
  ],
  ffmpeg: {
    path: ffmpeg.source === 'PATH' ? 'ffmpeg (PATH)' : path.relative(ROOT, ffmpeg.file).replace(/\\/g, '/'),
    source: ffmpeg.source,
    version: ffmpeg.version,
    ffprobe: ffprobe.file ? (ffprobe.source === 'PATH' ? 'ffprobe (PATH)' : path.relative(ROOT, ffprobe.file).replace(/\\/g, '/')) : null,
    serverReportedVersion: ffmpegVersion,
    encodersPresent: Object.fromEntries(FORMATS.map((f) => [f.encoder, encoderList.has(f.encoder)])),
    muxersPresent: Object.fromEntries(FORMATS.map((f) => [f.muxers.join('|'), f.muxers.some((m) => muxerList.has(m))])),
    discovery: ffmpeg.checked,
  },
  fixtures: { durationSec, sampleRate: 44100, channels: 2, frequencyHz: 440, titlePrefix: TITLE_PREFIX, artist: ARTIST, album: ALBUM,
    sampleRateOverrides: Object.fromEntries(FORMATS.filter((f) => f.sampleRate).map((f) => [f.id, f.sampleRate])) },
  ...(runNote ? { runNote } : {}),
  formats: results,
  summary: { tested, skipped, failed, analysisDone, analysisErrors, allGood: failed.length === 0 && tested.length > 0 },
  limitations: [
    'Фикстуры — чистый тон 440 Гц, а не музыка: BPM, тональность и энергия доказывают только то, что анализатор запускается, и ничего не говорят о качестве анализа или переходов.',
    'Покрыт только путь импорта локального файла: HTTP-API импорта, загрузки из источников, воспроизведение, gapless и извлечение обложек не проверялись.',
    'Анализ файла 2.5 с по устройству получает предупреждение "short" (анализатор считает короткими всё, что меньше 30 с).',
    'Пользовательские файлы не читались и не копировались: всё сгенерировано во временной папке и удалено.',
    'Opus сгенерирован на 48 кГц: libopus в этой сборке FFmpeg принимает только 48/24/16/12/8 кГц и отклоняет 44.1 кГц, что для Opus нормально.',
    ...(analysisErrors.length
      ? [`Фоновый анализ не дошёл до done для: ${analysisErrors.map((e) => `${e.id} (${e.status}: ${e.error ?? 'нет текста ошибки'})`).join('; ')}. Проверки импорта и метаданных выше от этого не зависят. Если в ошибке есть spawn/EPERM, окружение запрещает piped stdio дочерних процессов декодера — запустите в обычном терминале.`]
      : []),
  ],
};

fs.mkdirSync(DOCS, { recursive: true });
fs.writeFileSync(path.join(DOCS, 'format-matrix.json'), `${JSON.stringify(report, null, 2)}\n`);

// --- 7. readable summary ------------------------------------------------------------------
const cell = (v) => (v === null || v === undefined ? '—' : String(v));
const md = [];
md.push('# Матрица форматов MORA');
md.push('');
md.push(`Дата: ${report.date}. Сгенерировано \`${report.tool}\` (${report.generatedAt}).`);
md.push('');
md.push(`Проверка: синтетический тон 440 Гц, ${durationSec} с, стерео, с тегами title/artist/album (44.1 кГц; opus — 48 кГц, потому что libopus в этой сборке не принимает 44.1 кГц). Файл создаётся FFmpeg из репозитория, импортируется через настоящий \`apps/server/src/library.ts\` во временную медиатеку, затем проверяются теги, probe-метаданные и запуск фонового анализа. Пользовательские файлы не читаются и не копируются.`);
md.push('');
md.push('## Окружение');
md.push('');
md.push(`- Платформа: \`${report.environment.platform}\`, Node \`${report.environment.node}\`.`);
md.push(`- FFmpeg: \`${report.ffmpeg.path}\` (${report.ffmpeg.source}), \`${report.ffmpeg.version}\`.`);
md.push(`- FFprobe: \`${report.ffmpeg.ffprobe ?? 'не найден'}\`. Server видит: \`${report.ffmpeg.serverReportedVersion ?? 'нет'}\`.`);
if (runNote) md.push(`- Замечание о запуске: ${runNote}`);
md.push('');
md.push('Наличие кодеков в этой сборке FFmpeg (не в системе):');
md.push('');
md.push('| Формат | Кодек | Кодек есть | Контейнер есть |');
md.push('| --- | --- | --- | --- |');
for (const f of FORMATS) {
  md.push(`| ${f.id} | ${f.encoder} | ${report.ffmpeg.encodersPresent[f.encoder] ? 'да' : 'нет'} | ${report.ffmpeg.muxersPresent[f.muxers.join('|')] ? 'да' : 'нет'} |`);
}
md.push('');
md.push('## Результаты');
md.push('');
md.push('| Формат | Статус | Размер | Кодек (probe) | Длительность | Теги (title/artist) | Анализ | BPM/ключ | Заметки |');
md.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const r of results) {
  if (r.status === 'skipped') {
    md.push(`| ${r.id} | пропущен | — | — | — | — | — | — | ${r.reason} |`);
    continue;
  }
  if (r.status === 'error' && !r.import) {
    md.push(`| ${r.id} | ошибка | — | — | — | — | — | — | ${r.reason} |`);
    continue;
  }
  const i = r.import ?? {};
  const m = r.metadataCheck ?? {};
  const a = r.analysis ?? {};
  const key = a.summary ? `${cell(a.summary.bpm)} / ${cell(a.summary.keyName ?? a.summary.camelot)}` : '—';
  md.push(`| ${r.id} | ${r.status === 'done' ? 'OK' : 'ошибка'} | ${cell(r.fixture?.bytes)} Б | ${cell(i.codec)} ${cell(i.sampleRate)} Гц/${cell(i.channels)} канала | ${cell(i.durationSec?.toFixed(3))} с | ${m.titleMatches ? 'совпали' : 'НЕ совпали'} (${cell(m.tagTitle)} / ${cell(m.tagArtist)}) | ${cell(a.finalStatus)} (${cell(a.elapsedMs)} мс) | ${key} | ${r.status === 'done' ? (r.note ?? '') : (r.reason ?? '')} |`);
}
md.push('');
md.push('## Что проверено и что нет');
md.push('');
md.push(`- Импорт и метаданные прошли: ${tested.length ? tested.join(', ') : 'ни один формат'}.`);
md.push(`- Пропущены: ${skipped.length ? skipped.map((s) => `${s.id} (${s.reason})`).join('; ') : 'нет'}.`);
md.push(`- Ошибки импорта/метаданных: ${failed.length ? failed.map((f) => `${f.id} (${f.reason})`).join('; ') : 'нет'}.`);
md.push(`- Фоновый анализ дошёл до done: ${analysisDone.length ? analysisDone.join(', ') : 'ни один формат'}.`);
md.push(`- Фоновый анализ не дошёл до done: ${analysisErrors.length ? analysisErrors.map((e) => `${e.id} (${e.status}: ${e.error ?? 'нет текста ошибки'})`).join('; ') : 'нет'}.`);
md.push('');
for (const limitation of report.limitations) md.push(`- ${limitation}`);
md.push('');
md.push('## Воспроизведение');
md.push('');
md.push('```powershell');
md.push('node tools/format-matrix.mjs');
md.push('node tools/format-matrix.mjs --keep-temp --duration=2.5 --format=wav,flac,mp3,m4a,ogg,opus');
md.push('```');
md.push('');
md.push(`Полные данные: [format-matrix.json](format-matrix.json).`);
md.push('');
fs.writeFileSync(path.join(DOCS, 'format-matrix.md'), `${md.join('\n')}\n`);

if (!keepTemp) fs.rmSync(tempRoot, { recursive: true, force: true });
else console.log(`temp workspace kept: ${tempRoot}`);

console.log(`\ntested: ${tested.join(', ') || 'none'}`);
console.log(`skipped: ${skipped.map((s) => s.id).join(', ') || 'none'}`);
console.log(`failed: ${failed.map((f) => f.id).join(', ') || 'none'}`);
console.log(`analysis done: ${analysisDone.join(', ') || 'none'}`);
console.log(`analysis errors: ${analysisErrors.map((e) => `${e.id} (${e.status})`).join(', ') || 'none'}`);
console.log(`wrote docs/format-matrix.json and docs/format-matrix.md`);
process.exit(tested.length ? 0 : 1);
