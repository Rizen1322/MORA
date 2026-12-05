import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LAB_HOST = '127.0.0.1';
const LAB_PORT = Number(process.env.LAB_PORT || 4780);
const BACKEND_HOST = '127.0.0.1';
const BACKEND_PORT = Number(process.env.BACKEND_PORT || 4730);
const BACKEND_URL = `http://${BACKEND_HOST}:${BACKEND_PORT}`;

function resolveDataDir() {
  if (process.env.MORA_DATA_DIR && fs.existsSync(process.env.MORA_DATA_DIR)) return process.env.MORA_DATA_DIR;
  if (process.env.AUTOMIX_DATA_DIR && fs.existsSync(process.env.AUTOMIX_DATA_DIR)) return process.env.AUTOMIX_DATA_DIR;
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const live = path.join(localAppData, 'MORA', 'data');
    if (fs.existsSync(path.join(live, 'automix.sqlite'))) return live;
  }
  for (const rel of ['data-dev', 'data']) {
    const p = path.join(ROOT, rel);
    if (fs.existsSync(p)) return p;
  }
  return path.join(ROOT, 'data-dev');
}

function firstExisting(candidates) {
  for (const rel of candidates) {
    const full = path.join(ROOT, rel);
    if (fs.existsSync(full)) return full;
  }
  return undefined;
}

function canRun(bin, args = ['--help']) {
  if (!bin) return false;
  try {
    const res = spawnSync(bin, args, { timeout: 2000, windowsHide: true });
    return res.status === 0;
  } catch {
    return false;
  }
}

async function isBackendAlive() {
  try {
    const res = await fetch(`${BACKEND_URL}/api/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

let backendChild = null;

async function ensureBackend() {
  if (await isBackendAlive()) {
    console.log(`[Transition Lab] Подключен к работающему серверу MORA на ${BACKEND_URL}`);
    return;
  }
  const dataDir = resolveDataDir();
  console.log(`[Transition Lab] Запускаем backend MORA с медиатекой: ${dataDir}`);
  const tsxBin = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const serverEntry = path.join(ROOT, 'apps', 'server', 'src', 'index.ts');
  const env = {
    ...process.env,
    HOST: BACKEND_HOST,
    PORT: String(BACKEND_PORT),
    AUTOMIX_DATA_DIR: dataDir,
    AUTOMIX_DESKTOP: '1',
  };
  const ffmpeg = firstExisting(['apps/desktop/build/ffmpeg/ffmpeg.exe', 'apps/desktop-tauri/build/ffmpeg/ffmpeg.exe']);
  const ffprobe = firstExisting(['apps/desktop/build/ffmpeg/ffprobe.exe', 'apps/desktop-tauri/build/ffmpeg/ffprobe.exe']);
  const decoder = firstExisting(['apps/desktop/build/decoder/mora-decode.exe', 'apps/desktop-tauri/build/decoder/mora-decode.exe']);
  const ytdlp = firstExisting(['apps/desktop/build/yt-dlp/yt-dlp.exe', 'apps/desktop/vendor/yt-dlp/yt-dlp.exe']);
  const rustCore = firstExisting(['packages/audio-rust/target/release/mora-audio.exe', 'apps/desktop/build/audio/mora-audio.exe']);
  if (canRun(ffmpeg, ['-version'])) env.FFMPEG_PATH = ffmpeg;
  if (canRun(ffprobe, ['-version'])) env.FFPROBE_PATH = ffprobe;
  if (decoder) env.AUTOMIX_DECODER_RUST = decoder;
  if (ytdlp) env.YTDLP_PATH = ytdlp;
  if (canRun(rustCore, ['--help'])) env.AUTOMIX_RUST_CORE = rustCore;

  backendChild = spawn(process.execPath, [tsxBin, serverEntry], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  backendChild.stdout.on('data', (d) => process.stdout.write(`[backend] ${d}`));
  backendChild.stderr.on('data', (d) => process.stderr.write(`[backend] ${d}`));

  for (let i = 0; i < 60; i++) {
    if (await isBackendAlive()) {
      console.log(`[Transition Lab] Backend готов на ${BACKEND_URL}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error('Не удалось дождаться старта MORA backend');
}

const HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>MORA · Лаборатория переходов</title>
<style>
  :root {
    --bg: #08120e;
    --surface: #0f1d17;
    --surface-2: #152820;
    --line: rgba(196, 240, 214, 0.12);
    --text: #eef7f1;
    --muted: rgba(238, 247, 241, 0.58);
    --mint: #57e8a8;
    --gold: #f5c86e;
    --danger: #ff7a7a;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: radial-gradient(900px 500px at 15% -10%, rgba(87, 232, 168, 0.14), transparent 60%),
                radial-gradient(700px 500px at 90% 10%, rgba(245, 200, 110, 0.09), transparent 60%),
                var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    line-height: 1.45;
  }
  .wrap { max-width: 1220px; margin: 0 auto; padding: 28px 20px 64px; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px; margin-bottom: 24px; }
  .title h1 { margin: 0; font-size: 26px; letter-spacing: -0.03em; }
  .title p { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
  .pill { display: inline-flex; align-items: center; gap: 8px; padding: 7px 13px; border-radius: 999px; background: var(--surface); border: 1px solid var(--line); font-size: 12px; color: var(--muted); }
  .pill strong { color: var(--mint); }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 20px; }
  @media (max-width: 820px) { .grid { grid-template-columns: 1fr; } }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: 18px; padding: 16px; }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
  .badge { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; padding: 3px 9px; border-radius: 999px; background: rgba(87,232,168,0.14); color: var(--mint); }
  .badge.b { background: rgba(245,200,110,0.14); color: var(--gold); }
  .search { width: 100%; padding: 10px 12px; border-radius: 11px; border: 1px solid var(--line); background: var(--surface-2); color: var(--text); font-size: 14px; outline: none; margin-bottom: 10px; }
  .search:focus { border-color: var(--mint); }
  .track-list { max-height: 240px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; }
  .t-item { display: flex; align-items: center; gap: 10px; width: 100%; text-align: left; padding: 7px 9px; border-radius: 11px; border: 1px solid transparent; background: transparent; color: var(--text); cursor: pointer; }
  .t-item:hover { background: rgba(255,255,255,0.04); }
  .t-item.active { background: rgba(87,232,168,0.13); border-color: rgba(87,232,168,0.4); }
  .t-item img { width: 38px; height: 38px; border-radius: 8px; object-fit: cover; background: #0c1612; flex: none; }
  .t-meta { min-width: 0; flex: 1; }
  .t-title { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .t-sub { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .t-tags { font-size: 11px; font-variant-numeric: tabular-nums; color: var(--muted); text-align: right; flex: none; }
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 18px; }
  .btn { display: inline-flex; align-items: center; gap: 8px; padding: 10px 16px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface-2); color: var(--text); font-size: 13px; font-weight: 600; cursor: pointer; }
  .btn:hover { border-color: rgba(196,240,214,0.35); }
  .btn.primary { background: var(--mint); color: #06110c; border-color: transparent; }
  .btn.primary:disabled { opacity: 0.45; cursor: not-allowed; }
  .player-card { background: var(--surface); border: 1px solid var(--line); border-radius: 18px; padding: 18px; margin-bottom: 22px; }
  .wave-box { position: relative; height: 74px; background: var(--surface-2); border-radius: 12px; overflow: hidden; margin: 12px 0; cursor: pointer; }
  canvas { width: 100%; height: 100%; display: block; }
  .stats { display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; color: var(--muted); }
  .stats span strong { color: var(--text); font-variant-numeric: tabular-nums; }
  .styles-head { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 12px; }
  .styles-head h2 { margin: 0; font-size: 18px; }
  .styles-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 10px; }
  .style-card { text-align: left; padding: 12px 14px; border-radius: 14px; border: 1px solid var(--line); background: var(--surface); color: var(--text); cursor: pointer; transition: border-color 140ms, background 140ms, transform 120ms; }
  .style-card:hover { border-color: rgba(87,232,168,0.45); transform: translateY(-1px); }
  .style-card.selected { background: rgba(87,232,168,0.14); border-color: var(--mint); }
  .style-card strong { display: block; font-size: 13px; margin-bottom: 4px; }
  .style-card span { display: block; font-size: 11px; color: var(--muted); line-height: 1.35; }
  .error { color: var(--danger); font-size: 13px; margin-top: 8px; }
  audio { width: 100%; margin-top: 8px; height: 36px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="title">
      <h1>MORA · Лаборатория переходов</h1>
      <p>Прослушивание новых DJ-переходов прямо на треках из вашей медиатеки</p>
    </div>
    <div class="pill">Медиатека: <strong id="lib-count">загрузка…</strong></div>
  </header>

  <div class="grid">
    <section class="card">
      <div class="card-head">
        <span class="badge">Трек A (исходящий)</span>
        <span class="t-tags" id="sel-a-info">не выбран</span>
      </div>
      <input id="q-a" class="search" placeholder="Поиск трека A по названию или артисту…" />
      <div id="list-a" class="track-list"></div>
    </section>

    <section class="card">
      <div class="card-head">
        <span class="badge b">Трек B (входящий)</span>
        <span class="t-tags" id="sel-b-info">не выбран</span>
      </div>
      <input id="q-b" class="search" placeholder="Поиск трека B по названию или артисту…" />
      <div id="list-b" class="track-list"></div>
    </section>
  </div>

  <div class="toolbar">
    <button id="rand-btn" class="btn">Случайная пара (подходящий BPM)</button>
    <button id="swap-btn" class="btn">Поменять A ↔ B</button>
    <button id="render-btn" class="btn primary">Свести и послушать</button>
  </div>

  <section class="player-card">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
      <strong id="status-line">Выберите треки A и B и нажмите на любой стиль ниже</strong>
      <span class="t-tags" id="chosen-style-badge"></span>
    </div>
    <div class="wave-box" id="wave-box" title="Клик для перемотки">
      <canvas id="wave-canvas"></canvas>
    </div>
    <audio id="audio" controls></audio>
    <div class="stats" id="plan-stats" style="margin-top:10px"></div>
    <div class="error" id="err-box"></div>
  </section>

  <div class="styles-head">
    <h2>Стили переходов (<span id="style-count">0</span>)</h2>
    <span class="t-tags">Клик по карточке сразу рендерит и включает переход</span>
  </div>
  <div id="styles-grid" class="styles-grid"></div>
</div>

<script>
const state = { tracks: [], styles: [], a: null, b: null, style: 'auto', wavePeaks: null, mixStart: 0, mixDur: 0 };
const $ = (id) => document.getElementById(id);
const fmt = (s) => {
  if (!Number.isFinite(s) || s < 0) return '—';
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
};

function renderTrackList(el, query, selectedId, onPick) {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? state.tracks.filter(t => (t.title + ' ' + t.artist + ' ' + (t.album || '')).toLowerCase().includes(q))
    : state.tracks;
  el.innerHTML = '';
  for (const t of filtered.slice(0, 80)) {
    const btn = document.createElement('button');
    btn.className = 't-item' + (t.id === selectedId ? ' active' : '');
    const bpm = t.analysis?.bpm ? Math.round(t.analysis.bpm) + ' BPM' : '';
    const key = t.analysis?.camelot || '';
    btn.innerHTML =
      '<img src="' + (t.coverUrl || '') + '" alt="" onerror="this.style.visibility=\\'hidden\\'">' +
      '<div class="t-meta"><div class="t-title"></div><div class="t-sub"></div></div>' +
      '<div class="t-tags">' + [bpm, key, fmt(t.duration)].filter(Boolean).join(' · ') + '</div>';
    btn.querySelector('.t-title').textContent = t.title;
    btn.querySelector('.t-sub').textContent = t.artist + (t.album ? ' · ' + t.album : '');
    btn.onclick = () => onPick(t);
    el.appendChild(btn);
  }
}

function updateSelectedLabels() {
  $('sel-a-info').textContent = state.a ? state.a.artist + ' — ' + state.a.title : 'не выбран';
  $('sel-b-info').textContent = state.b ? state.b.artist + ' — ' + state.b.title : 'не выбран';
  renderTrackList($('list-a'), $('q-a').value, state.a?.id, (t) => { state.a = t; updateSelectedLabels(); });
  renderTrackList($('list-b'), $('q-b').value, state.b?.id, (t) => { state.b = t; updateSelectedLabels(); });
  $('render-btn').disabled = !(state.a && state.b);
}

function renderStyles() {
  const grid = $('styles-grid');
  const all = [{ id: 'auto', name: 'Авто (DJ Director)', description: 'Движок сам выбирает лучший стиль под пару треков' }, ...state.styles];
  $('style-count').textContent = String(state.styles.length);
  grid.innerHTML = '';
  for (const st of all) {
    const card = document.createElement('button');
    card.className = 'style-card' + (state.style === st.id ? ' selected' : '');
    card.innerHTML = '<strong></strong><span></span>';
    card.querySelector('strong').textContent = st.name;
    card.querySelector('span').textContent = st.description || st.id;
    card.onclick = () => {
      state.style = st.id;
      renderStyles();
      if (state.a && state.b) void audition();
    };
    grid.appendChild(card);
  }
}

function pickRandomPair() {
  const ready = state.tracks.filter(t => t.analysis?.status === 'done' && t.duration > 40);
  const pool = ready.length >= 2 ? ready : state.tracks;
  if (pool.length < 2) return;
  const a = pool[Math.floor(Math.random() * pool.length)];
  const bpmA = a.analysis?.bpm || 0;
  let cands = pool.filter(t => t.id !== a.id);
  if (bpmA) {
    const close = cands.filter(t => t.analysis?.bpm && Math.abs(t.analysis.bpm - bpmA) <= 10);
    if (close.length) cands = close;
  }
  const b = cands[Math.floor(Math.random() * cands.length)];
  state.a = a; state.b = b;
  updateSelectedLabels();
}

function drawWave() {
  const canvas = $('wave-canvas');
  const box = $('wave-box');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = box.clientWidth, h = box.clientHeight;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const peaks = state.wavePeaks;
  if (!peaks) return;
  const audio = $('audio');
  const dur = audio.duration || 1;
  const progress = audio.currentTime / dur;
  const zL = (state.mixStart / dur) * w;
  const zW = Math.max(4, (state.mixDur / dur) * w);
  ctx.fillStyle = 'rgba(245, 200, 110, 0.14)';
  ctx.fillRect(zL, 0, zW, h);
  const step = w / peaks.length;
  for (let i = 0; i < peaks.length; i++) {
    const frac = i / peaks.length;
    const bh = Math.max(3, peaks[i] * (h - 12));
    const inZone = (i * step) >= zL && (i * step) <= zL + zW;
    ctx.fillStyle = inZone ? '#f5c86e' : frac <= progress ? '#57e8a8' : 'rgba(238,247,241,0.2)';
    ctx.fillRect(i * step, (h - bh) / 2, Math.max(1.5, step - 1.5), bh);
  }
}

async function audition() {
  if (!state.a || !state.b) return;
  $('err-box').textContent = '';
  $('status-line').textContent = 'Рендерим переход «' + state.a.title + '» → «' + state.b.title + '»…';
  $('render-btn').disabled = true;
  try {
    const url = '/api/automix/preview?from=' + encodeURIComponent(state.a.id) + '&to=' + encodeURIComponent(state.b.id) + '&style=' + encodeURIComponent(state.style);
    const res = await fetch(url);
    if (!res.ok) {
      let msg = 'Ошибка ' + res.status;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch {}
      throw new Error(msg);
    }
    const method = res.headers.get('X-Transition-Method') || '—';
    const style = res.headers.get('X-Transition-Style') || state.style;
    const dur = Number(res.headers.get('X-Transition-Duration') || 0);
    const aExit = Number(res.headers.get('X-Transition-AExit') || 0);
    const bEntry = Number(res.headers.get('X-Transition-BEntry') || 0);
    const mixStart = Number(res.headers.get('X-Transition-Start-Seconds') || 4);
    state.mixStart = mixStart;
    state.mixDur = dur;

    const buf = await res.arrayBuffer();
    const view = new DataView(buf, 44);
    const totalSamples = Math.floor((buf.byteLength - 44) / 4);
    const bins = 140;
    const block = Math.max(1, Math.floor(totalSamples / bins));
    const peaks = new Array(bins);
    for (let i = 0; i < bins; i++) {
      let pk = 0;
      const start = i * block;
      const end = Math.min(totalSamples, start + block);
      for (let j = start; j < end; j += 4) {
        const l = Math.abs(view.getInt16(j * 4, true)) / 32768;
        const r = Math.abs(view.getInt16(j * 4 + 2, true)) / 32768;
        if (l > pk) pk = l;
        if (r > pk) pk = r;
      }
      peaks[i] = pk;
    }
    state.wavePeaks = peaks;

    const blob = new Blob([buf], { type: 'audio/wav' });
    const audio = $('audio');
    if (audio.dataset.blobUrl) URL.revokeObjectURL(audio.dataset.blobUrl);
    const blobUrl = URL.createObjectURL(blob);
    audio.dataset.blobUrl = blobUrl;
    audio.src = blobUrl;
    await audio.play().catch(() => {});

    $('status-line').textContent = state.a.title + ' → ' + state.b.title;
    $('chosen-style-badge').textContent = style;
    $('plan-stats').innerHTML =
      '<span>Стиль: <strong>' + style + '</strong></span>' +
      '<span>Метод: <strong>' + method + '</strong></span>' +
      '<span>Длина перехода: <strong>' + dur.toFixed(1) + ' с</strong></span>' +
      '<span>Выход A: <strong>' + fmt(aExit) + ' / ' + fmt(state.a.duration) + '</strong></span>' +
      '<span>Вход B: <strong>' + fmt(bEntry) + '</strong></span>';
    drawWave();
  } catch (e) {
    $('err-box').textContent = e.message || String(e);
    $('status-line').textContent = 'Не удалось отрендерить переход';
  } finally {
    $('render-btn').disabled = !(state.a && state.b);
  }
}

$('q-a').oninput = updateSelectedLabels;
$('q-b').oninput = updateSelectedLabels;
$('rand-btn').onclick = () => { pickRandomPair(); if (state.a && state.b) void audition(); };
$('swap-btn').onclick = () => { const tmp = state.a; state.a = state.b; state.b = tmp; updateSelectedLabels(); };
$('render-btn').onclick = () => void audition();
$('audio').ontimeupdate = drawWave;
$('wave-box').onclick = (e) => {
  const audio = $('audio');
  if (!audio.duration) return;
  const r = e.currentTarget.getBoundingClientRect();
  audio.currentTime = ((e.clientX - r.left) / r.width) * audio.duration;
};

async function init() {
  const [libRes, stRes] = await Promise.all([fetch('/api/library'), fetch('/api/automix/dj-styles')]);
  const lib = await libRes.json();
  const st = await stRes.json();
  state.tracks = (lib.tracks || []).filter(t => t.duration > 20);
  state.styles = st.styles || [];
  $('lib-count').textContent = state.tracks.length + ' треков';
  renderStyles();
  pickRandomPair();
}
void init();
</script>
</body>
</html>`;

async function proxyApi(req, res) {
  const target = new URL(req.url, BACKEND_URL);
  const headers = { ...req.headers, host: `${BACKEND_HOST}:${BACKEND_PORT}` };
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
  const upstream = await fetch(target, { method: req.method, headers, body });
  const outHeaders = {};
  upstream.headers.forEach((v, k) => {
    if (!['transfer-encoding', 'content-encoding'].includes(k.toLowerCase())) outHeaders[k] = v;
  });
  res.writeHead(upstream.status, outHeaders);
  const buf = Buffer.from(await upstream.arrayBuffer());
  res.end(buf);
}

await ensureBackend();

const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/api/')) {
    void proxyApi(req, res).catch((e) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HTML);
});

server.listen(LAB_PORT, LAB_HOST, () => {
  console.log(`[Transition Lab] Сайт для прослушивания переходов открыт: http://${LAB_HOST}:${LAB_PORT}`);
});

const shutdown = () => {
  server.close();
  if (backendChild) backendChild.kill();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
