import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUpRight, Pause, Play, ShareNetwork, VinylRecord, X } from '@phosphor-icons/react';
import { Cover, useDialogFocus, useReducedMotion } from '../components/common.tsx';
import CountUp from '../components/react-bits/CountUp.tsx';
import SplitText from '../components/SplitText.jsx';
import { api, type YearInReview } from '../lib/api.ts';
import { nativePlaybackControls } from '../lib/playback-trace.ts';
import { go } from '../lib/router.ts';
import { controller, useApp } from '../store/app.ts';
import './YearInReview.css';

const number = new Intl.NumberFormat('ru-RU');
const monthNames = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
const palettes = {
  mint: ['#92efc0', '#163d2e'],
  gold: ['#ffd298', '#4a301a'],
  violet: ['#d3c4ff', '#322752'],
  blue: ['#a4ddfa', '#17364c'],
} as const;

interface Scene {
  title: string;
  feature: string;
  counter?: { value: number; unit: string };
  detail?: string;
  palette: keyof typeof palettes;
  content?: ReactNode;
  shareLines?: string[];
  duration: number;
}

function timeLabel(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  return minutes ? number.format(minutes) + ' мин' : ms < 1000 ? '< 1 сек' : number.format(Math.floor(ms / 1000)) + ' сек';
}

function TrackRanks({ tracks }: { tracks: YearInReview['topTracks'] }) {
  return <ol className="year-review-ranks">
    {tracks.slice(0, 5).map((track) => (
      <li key={track.id}>
        <Cover url={track.coverUrl} seed={track.id} size={38} />
        <span><strong>{track.title}</strong><small>{track.artist || 'Неизвестный артист'}</small></span>
        <span className="year-review-count" aria-label={'Прослушиваний: ' + track.plays}>{number.format(track.plays)}</span>
      </li>
    ))}
  </ol>;
}

function stories(data: YearInReview): Scene[] {
  const peak = Math.max(...data.months);
  const minutes = Math.floor(data.playedMs / 60_000);
  const favorite = data.topTracks[0];
  const artist = data.topArtists[0];
  return [
    { title: 'Время с музыкой', feature: timeLabel(data.playedMs),
      counter: minutes ? { value: minutes, unit: 'мин' } : undefined,
      detail: 'Прослушиваний: ' + number.format(data.plays), palette: 'mint', duration: 7200 },
    { title: 'Трек на повторе', feature: favorite.title, detail: (favorite.artist || 'Неизвестный артист') + ' · ' + number.format(favorite.plays) + ' просл.',
      palette: 'gold', content: <Cover className="year-review-feature-cover" url={favorite.coverUrl} seed={favorite.id} />, duration: 7900 },
    { title: 'Топ треков', feature: '', palette: 'violet', content: <TrackRanks tracks={data.topTracks} />,
      shareLines: data.topTracks.slice(0, 5).map((track) => track.title + ' · ' + (track.artist || 'Неизвестный артист')), duration: 9600 },
    ...(artist ? [{
      title: 'Топ артистов', feature: artist.artist, palette: 'blue' as const, duration: 9500,
      content: <ol className="year-review-ranks year-review-artist-ranks">
        {data.topArtists.map((row) => <li key={row.artist}><strong>{row.artist}</strong><span className="year-review-count" aria-label={'Прослушиваний: ' + row.plays}>{number.format(row.plays)}</span></li>)}
      </ol>,
      shareLines: data.topArtists.map((row) => row.artist + ' · ' + number.format(row.plays) + ' просл.'),
    }] : []),
    { title: 'Ритм года', feature: monthNames[data.months.indexOf(peak)], detail: 'Самый музыкальный месяц · ' + timeLabel(peak),
      palette: 'mint', duration: 8400,
      content: <ol className="year-review-months" aria-label="Время прослушивания по месяцам">{data.months.map((ms, index) => (
        <li key={monthNames[index]} data-peak={ms === peak} aria-label={monthNames[index] + ': ' + (ms ? timeLabel(ms) : 'без прослушиваний')}>
          <span style={{ '--month': (ms / peak * 100) + '%' } as CSSProperties} /><small aria-hidden="true">{monthNames[index].slice(0, 3)}</small>
        </li>
      ))}</ol> },
    { title: 'Ваш год в MORA', feature: String(data.year), detail: 'Разных треков: ' + number.format(data.uniqueTracks),
      palette: 'gold', duration: 0,
      content: <dl className="year-review-summary"><div><dt>Дней с музыкой</dt><dd>{number.format(data.activeDays)}</dd></div><div><dt>Дней подряд</dt><dd>{number.format(data.longestStreak)}</dd></div></dl>,
      shareLines: ['Дней с музыкой: ' + number.format(data.activeDays), 'Дней подряд: ' + number.format(data.longestStreak), 'Время с музыкой: ' + timeLabel(data.playedMs)] },
  ];
}

function RecordSculpture() {
  return <div className="year-review-sculpture" aria-hidden="true"><div className="year-review-record">
    {Array.from({ length: 10 }, (_, index) => <i key={index} style={{ '--depth': index } as CSSProperties} />)}
    <div className="year-review-grooves"><VinylRecord weight="thin" /></div>
  </div></div>;
}

function shareCard(scene: Scene, year: number) {
  const [ink, glow] = palettes[scene.palette];
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1350;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('Canvas unavailable');
  const background = ctx.createRadialGradient(840, 380, 40, 740, 410, 820);
  background.addColorStop(0, glow);
  background.addColorStop(1, '#080d0c');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = ink;
  ctx.globalAlpha = 0.19;
  ctx.lineWidth = 3;
  for (let radius = 70; radius <= 600; radius += 18) {
    ctx.beginPath();
    ctx.ellipse(830, 450, radius, radius * 0.52, -0.5, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = ink;
  ctx.font = '700 35px system-ui';
  ctx.fillText('MORA / ' + year, 76, 115);
  ctx.fillStyle = '#f6fbf8';
  ctx.font = '650 54px system-ui';
  ctx.fillText(scene.title, 76, 675, 928);
  let y = 735;
  if (scene.feature) {
    ctx.fillStyle = ink;
    ctx.font = '800 90px system-ui';
    ctx.fillText(scene.feature, 76, 785, 928);
    y = 858;
  }
  ctx.fillStyle = '#f6fbf8';
  ctx.font = '500 37px system-ui';
  for (const line of [...(scene.detail ? [scene.detail] : []), ...(scene.shareLines ?? [])]) {
    ctx.fillText(line, 76, y, 928);
    y += 65;
  }
  return canvas.toDataURL('image/png');
}

export function YearInReviewPage({ back }: { back: string }) {
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [years, setYears] = useState([year]);
  const [data, setData] = useState<YearInReview>();
  const [failed, setFailed] = useState(false);
  const [request, retry] = useState(0);
  const [step, setStep] = useState(-1);
  const [paused, setPaused] = useState(false);
  const [actionError, setActionError] = useState('');
  const [starting, setStarting] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [started, setStarted] = useState(false);
  const reduced = useReducedMotion();
  const trackMap = useApp((state) => state.tracks);
  const native = nativePlaybackControls()?.yearInReview;
  const browserShare = typeof navigator.share === 'function';
  const canShare = !!native || browserShare;
  const dialog = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const progress = useRef<HTMLElement>(null);
  const elapsed = useRef(0);
  const touch = useRef<{ id: number; x: number; y: number } | null>(null);
  useDialogFocus(dialog, () => go(back));

  useEffect(() => {
    let current = true;
    setFailed(false);
    setData(undefined);
    api.yearInReview(year).then((result) => {
      if (!current) return;
      setData(result);
      setYears(result.years);
    }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [year, request]);

  useEffect(() => {
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const selectedData = data?.year === year ? data : undefined;
  const scenes = selectedData?.plays ? stories(selectedData) : [];
  const scene = scenes[step];
  const duration = scene?.duration ?? 0;
  const playable = data?.topTracks.filter((track) => trackMap.get(track.id)?.status === 'ok') ?? [];

  useLayoutEffect(() => {
    stage.current?.scrollTo(0, 0);
    if (document.activeElement === document.body) stage.current?.focus({ preventScroll: true });
  }, [step]);

  function move(next: number) {
    if (next === step || next < -1 || next >= scenes.length) return;
    elapsed.current = 0;
    setActionError('');
    setStep(next);
  }

  useEffect(() => {
    const bar = progress.current;
    if (!duration || paused || !visible || !bar) return;
    let previous: number | undefined;
    let frame = requestAnimationFrame(function tick(now) {
      if (previous !== undefined) elapsed.current += now - previous;
      previous = now;
      bar!.style.setProperty('--progress', String(Math.min(1, elapsed.current / duration)));
      if (elapsed.current < duration) frame = requestAnimationFrame(tick);
      else {
        elapsed.current = 0;
        setActionError('');
        setStep(step + 1);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [step, duration, paused, visible]);

  function start() {
    setStarted(true);
    setPaused(reduced);
    move(0);
  }

  async function share() {
    if (!scene) return;
    setPaused(true);
    setActionError('');
    const title = 'Итоги года MORA · ' + year;
    const caption = [title, scene.title, scene.feature, scene.detail, ...(scene.shareLines ?? [])].filter(Boolean).join('\n');
    try {
      const png = shareCard(scene, year);
      const filename = 'MORA-' + year + '-' + (step + 1) + '.png';
      if (native) {
        await native.share(png.split(',')[1]);
        return;
      }
      if (browserShare) {
        const bytes = Uint8Array.from(atob(png.split(',')[1]), (value) => value.charCodeAt(0));
        const files = [new File([bytes], filename, { type: 'image/png' })];
        try {
          await navigator.share(navigator.canShare?.({ files }) ? { title, files } : { title, text: caption });
          return;
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') return;
        }
      }
      const link = document.createElement('a');
      link.href = png;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
    } catch { setActionError('Не удалось поделиться карточкой'); }
  }

  async function playTop() {
    setStarting(true);
    setActionError('');
    const trackIds = playable.map((track) => track.id);
    try {
      const result = await native?.play(trackIds, year);
      if (!result?.handled) await controller.playTracks(trackIds, 0, { type: 'library', label: 'Итоги ' + year });
      if (dialog.current) go(back);
    } catch {
      setActionError('Не удалось запустить топ треков');
    } finally { setStarting(false); }
  }

  const [ink, glow] = palettes[scene?.palette ?? 'mint'];
  return <div ref={dialog} className="year-review" role="dialog" aria-modal="true" aria-label="Итоги года MORA"
    style={{ '--review-ink': ink, '--review-glow': glow } as CSSProperties}
    onKeyDown={(event) => {
      if (event.target instanceof HTMLSelectElement || step < 0) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        move(step + (event.key === 'ArrowRight' ? 1 : -1));
      }
    }}>
    <header className="year-review-top">
      <button className="year-review-icon" aria-label="Закрыть итоги года" onClick={() => go(back)}><X size={21} /></button>
      <span className="year-review-wordmark"><VinylRecord size={19} aria-hidden="true" /> MORA <span>{year}</span></span>
      {duration > 0 ? <button className="year-review-icon" aria-label={paused ? 'Продолжить истории' : 'Пауза историй'} onClick={() => setPaused(!paused)}>
        {paused ? <Play size={18} weight="fill" /> : <Pause size={18} weight="fill" />}
      </button> : <span className="year-review-icon-spacer" aria-hidden="true" />}
    </header>
    {scene && <nav className="year-review-segments" aria-label="Карточки итогов">
      {scenes.map((item, index) => <button key={item.title} onClick={() => move(index)} aria-label={item.title} aria-current={index === step ? 'step' : undefined}>
        <span><i key={index === step ? 'active' : 'idle'} ref={index === step ? progress : undefined}
          style={{ '--progress': index < step || index === step && !duration ? 1 : 0 } as CSSProperties} /></span>
      </button>)}
    </nav>}
    <div ref={stage} className="year-review-stage" tabIndex={-1} aria-label={scene?.title ?? 'Итоги года'} onPointerDown={(event) => {
      if (scene && event.pointerType !== 'mouse') touch.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }} onPointerCancel={() => { touch.current = null; }} onPointerUp={(event) => {
      const from = touch.current;
      touch.current = null;
      if (!from || from.id !== event.pointerId) return;
      const dx = event.clientX - from.x;
      if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(event.clientY - from.y) * 1.25) move(step + (dx < 0 ? 1 : -1));
    }}>
      <div className="year-review-scene" key={scene?.title ?? 'intro'} data-scene={step} data-paused={paused && step >= 0}>
        <RecordSculpture />
        <div className="year-review-copy">
          {scene ? <>
            <h1>{scene.title}</h1>
            {scene.feature && <p className="year-review-feature">
              {scene.counter && !reduced ? <>
                <span className="sr-only">{scene.feature}</span>
                <span aria-hidden="true">
                  <CountUp to={scene.counter.value} suffix={' ' + scene.counter.unit} separator={'\u00a0'}
                    trigger="load" duration={0.9} delay={0.15} respectSystemMotion={false} />
                </span>
              </> : scene.feature}
            </p>}
            {scene.detail && <p className="year-review-detail">{scene.detail}</p>}
            {scene.content}
          </> : <>
            <h1 className="year-review-intro-title">{reduced || started ? 'Итоги года' :
              <SplitText text="Итоги года" tag="span" splitType="words" textAlign="inherit" trigger="load"
                effect="fade" delay={95} duration={0.4} respectSystemMotion={false} />}
            </h1>
            <p className="year-review-feature">{year}</p>
            <p className="year-review-detail" role="status">{failed ? 'Не удалось загрузить статистику' : !selectedData ? 'Собираем историю прослушиваний…' :
              selectedData.plays ? 'Ваш музыкальный год в MORA' : 'За этот год пока нет прослушиваний в MORA'}</p>
            {years.length > 1 && <label className="year-review-year">Год <select value={year} onChange={(event) => setYear(Number(event.target.value))}>
              {years.map((option) => <option key={option}>{option}</option>)}
            </select></label>}
          </>}
        </div>
      </div>
    </div>
    <footer className="year-review-actions">
      {scene ? <>
        <button className="year-review-icon" aria-label="Предыдущая карточка" onClick={() => move(step - 1)}><ArrowLeft size={20} /></button>
        {step === scenes.length - 1 && playable.length > 0 && <button className="year-review-primary" disabled={starting} onClick={() => void playTop()}>
          <Play size={16} weight="fill" /> {starting ? 'Запускаем…' : 'Слушать топ'}
        </button>}
        <button className="year-review-secondary" onClick={() => void share()}>{canShare ? <ShareNetwork size={18} /> : <ArrowDown size={18} />}
          <span>{canShare ? 'Поделиться' : 'Сохранить'}</span>
        </button>
        {step < scenes.length - 1 && <button className="year-review-icon" aria-label="Следующая карточка" onClick={() => move(step + 1)}><ArrowRight size={20} /></button>}
        {actionError && <p className="year-review-action-error" role="alert">{actionError}</p>}
      </> : failed ? <button className="year-review-primary" onClick={() => retry(request + 1)}>Повторить</button> :
        !!selectedData?.plays && <button className="year-review-primary" onClick={start}>Смотреть итоги <ArrowUpRight size={19} /></button>}
    </footer>
  </div>;
}
