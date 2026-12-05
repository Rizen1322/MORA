import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { checkAudition, decode, loadTracks, prepareAudition, render, verified, wav, type Candidate, type Track } from './audition-creative-transitions.ts';
import { assertOutputOutsideProfile } from './audition-output-path.ts';
import { backspinLength, djStyles, planDjAudition, spinAuditionPcm, type DjCue } from './full-mix-dj.ts';
import { matchVersions } from './audition-version-match.ts';
import { renderRust } from '../apps/server/src/rust-render.ts';
import { stopRustCompute } from '../apps/server/src/rust-core.ts';

type Style = keyof typeof djStyles;
interface Example {
  style: Style;
  from: string;
  to: string;
  cue?: DjCue;
  anchors?: number[];
}
const esc = (input: string) => input.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const preSeconds = 3;
const listenFor: Record<Style, string> = {
  fill: 'В первом треке продолжает звучать хвост фразы, пока сбивка и бас второго выходят вперёд.',
  cuts: 'Длинные и короткие срезы образуют рисунок. Второй трек отвечает в паузах, затем забирает весь грув.',
  double: 'Два разгона сходятся на сильной доле. Сначала меняется бас, на следующем такте — ведущий рифф.',
  three: 'Три повтора ведут в новый темп. Второй трек слышен до смены, а первый уходит поверх его первой доли.',
  version: 'Бит продолжается в той же фазе, после подмены на него входит вокал из другой записи.',
  sample: 'Короткий фрагмент первого трека становится петлёй и ещё звучит, когда вступает второй.',
  backspin: 'Второй трек слышен под концом прокрутки и раскрывается после своего затакта.',
  blend: 'Треки встречаются на границе фразы. Сначала слышны детали второго трека, затем он плавно забирает бас.',
  relay: 'Первый трек заканчивает фразу. Второй набирает силу на своей естественной точке входа.',
};

const { values } = parseArgs({ options: {
  library: { type: 'string', multiple: true }, fixtures: { type: 'string' },
  source: { type: 'string', multiple: true },
  native: { type: 'string' },
  out: { type: 'string' }, ffmpeg: { type: 'string', default: 'ffmpeg' },
} });
if (!values.library?.length || !values.fixtures || !values.out) throw new Error('Pass --library, --fixtures and --out');
if (values.native) process.env.AUTOMIX_RUST_CORE = path.resolve(values.native);
const out = path.resolve(values.out);
for (const profile of values.library) assertOutputOutsideProfile(path.resolve(profile), out);
const extraFiles = new Map((values.source ?? []).map(file => [
  createHash('sha256').update(fs.readFileSync(file)).digest('hex'), path.resolve(file),
]));
const tracks = new Map(values.library.flatMap(profile => loadTracks(profile, extraFiles)).map(track => [track.hash, track]));
const examples = JSON.parse(fs.readFileSync(values.fixtures, 'utf8')) as Example[];
if (!Array.isArray(examples) || !examples.length) throw new Error('Expected an array of audition examples');
fs.mkdirSync(out, { recursive: true });

function findTrack(hash: string): Track {
  const matches = [...tracks.entries()].filter(([candidate]) => candidate.startsWith(hash));
  if (matches.length !== 1) throw new Error(`Ambiguous or missing track: ${hash}`);
  const track = matches[0][1];
  if (!verified(track)) throw new Error(`Source changed: ${track.title}`);
  return track;
}

async function renderClip(candidate: Candidate, pre: number, prepare?: Parameters<typeof render>[3]) {
  if (!values.native) return render(candidate, values.ffmpeg, undefined, prepare, pre);
  const { a, b, shifted, postSeconds } = prepareAudition(candidate, values.ffmpeg, undefined, prepare, pre);
  return checkAudition(candidate.plan, await renderRust(a, b, shifted, pre, postSeconds));
}

async function renderExamples() {
  const reports = [];
  for (const [index, example] of examples.entries()) {
    const { style } = example;
    if (!Object.hasOwn(djStyles, style)) throw new Error(`Unknown style: ${style}`);
    const a = findTrack(example.from), b = findTrack(example.to);
    if (a.hash === b.hash) throw new Error('Distinct library recordings are required');
    let cue = example.cue;
    let shared;
    if (style === 'version') {
      if (a.assetTitle.trim().toLowerCase() === b.assetTitle.trim().toLowerCase()
        && a.assetArtist.trim().toLowerCase() === b.assetArtist.trim().toLowerCase()) throw new Error('Pick recognizably distinct versions');
      const signalA = decode(a.file, 0, a.duration, values.ffmpeg, 4500);
      const signalB = decode(b.file, 0, b.duration, values.ffmpeg, 4500);
      shared = matchVersions(signalA, signalB, example.anchors ?? [])
        .find(match => match.after < .72 && match.a < a.duration - 7 && match.b < b.duration - 7);
      cue = shared;
    }
    if (!cue) throw new Error(`No verified cue for ${style}`);
    const candidate = { a, b, score: 0, reasons: [], plan: planDjAudition(style, a, b, cue) };
    const prefix = String(index + 1).padStart(2, '0') + '-' + style;
    const spinLength = backspinLength(a.analysis.beat?.period ?? 0);
    const prepare: Parameters<typeof render>[3] = style === 'backspin' ?
      (pcm, offset) => spinAuditionPcm(pcm, candidate.plan.aExit - offset, spinLength) : undefined;
    const controlB = style === 'version' ? a : b;
    const controlCue = { a: candidate.plan.aExit + candidate.plan.swapAt, b: style === 'version' ? cue.a + candidate.plan.swapAt : cue.b };
    const variants = [
      { label: 'Переход', file: prefix + '.wav', result: await renderClip(candidate, preSeconds, prepare) },
      { label: style === 'version' ? 'Та же запись без подмены' : 'Прямой стык', file: prefix + '-control.wav',
        result: await renderClip({ ...candidate, b: controlB, plan: planDjAudition('plain', a, controlB, controlCue) },
          preSeconds + candidate.plan.swapAt) },
    ];
    for (const variant of variants) fs.writeFileSync(path.join(out, variant.file), wav(variant.result.r.L, variant.result.r.R));
    reports.push({
      style, title: djStyles[style], from: `${a.assetArtist} — ${a.assetTitle}`, to: `${b.assetArtist} — ${b.assetTitle}`,
      engine: values.native ? 'rust' : 'typescript', cue, shared,
      variants: variants.map(({ label, file, result: { r, check, plan } }) => ({
        label, file, transitionStart: r.transitionStartFrame / r.sampleRate,
        duration: r.L.length / r.sampleRate, metrics: { ...r.metrics, ...check }, plan,
      })),
    });
    console.log(`${djStyles[style]} — ${a.title} → ${b.title}`);
  }
  return reports;
}

const reports = await renderExamples().finally(() => { if (values.native) stopRustCompute(); });

fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(reports, null, 2));
const cards = reports.map(({ style, title, from, to, variants }, index) => `<section id="${style}-${index + 1}">
<h2>${esc(title)}</h2><p>${esc(from)} → ${esc(to)}</p>
<p>${listenFor[style]}</p>
${variants.map(({label, file, transitionStart, plan}) => `<label>${label} <small> · начало ${transitionStart.toFixed(1)} с · смена ${(transitionStart + plan.swapAt).toFixed(1)} с</small><audio controls preload="none" aria-label="${esc(title + ' — ' + label)}" src="${file}"></audio></label>`).join('')}
</section>`).join('');
fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html>
<html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MORA · Прослушивание переходов</title>
<style>body{margin:0;background:#171b21;color:#eef1f6;font:16px/1.5 system-ui}main{max-width:49rem;margin:auto;padding:2rem 1rem 3rem}section{padding:1.2rem 0;border-top:1px solid #4b5564}h2{margin:0}p{color:#c8d0db}label,audio{display:block}audio{width:min(100%,32rem);margin:.35rem 0 1rem}small{color:#b7c1cf}</style>
<main><h1>Переходы MORA</h1><p>Клипы из медиатеки. Сравните каждый приём с контрольным вариантом.</p>${cards}</main>
<script>document.addEventListener('play', event => { for (const player of document.querySelectorAll('audio')) if (player !== event.target) player.pause(); }, true);</script></html>`);
