import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, ArrowUpRight, Check, Copy, FolderOpen, LockKey, Waveform } from '@phosphor-icons/react';
import { ApiError, api, type Track, type UiTheme } from '../../lib/api.ts';
import { desktop, YANDEX_TOKEN_URL } from '../../lib/desktop.ts';
import { useT } from '../../i18n/index.ts';
import { useApp } from '../../store/app.ts';
import { WindowControls } from '../WindowControls.tsx';
import { AlbumRail } from './AlbumRail.tsx';
import { crate, saveRecord } from './records.ts';
import { CoverWall, StippleGradient, StippleType } from './effects.tsx';
import './onboarding.css';

type MixMode = 'dj' | 'crossfade' | 'off';
const mixModes: MixMode[] = ['dj', 'crossfade', 'off'];
const themes = ['dark', 'amoled', 'dynamic', 'light'] as const;
const totalSteps = 6;

type Branch = 'choice' | 'token' | 'connected' | 'folder';
const waveBars = [7, 17, 12, 26, 19, 34, 24, 40, 31, 16, 29, 22, 38, 29, 44, 34, 25, 30, 16, 25, 18, 12, 17, 8];

// A silent A/B example: keep both tracks mounted so the handoff itself changes.
function MixDiagram({ mode }: { mode: MixMode }) {
  const { tr } = useT();
  return <figure className="ob-mix-diagram" data-mix={mode}>
    <div className="ob-mix-labels" aria-hidden="true"><span>{tr('Текущий трек', 'Current track')}</span><span>{tr('Следующий трек', 'Next track')}</span></div>
    <svg viewBox="0 0 360 112" aria-hidden="true" focusable="false">
      <path className="ob-mix-grid" d="M0 56h360 M90 0v112 M180 0v112 M270 0v112" />
      <g className="ob-wave-a">{waveBars.map((amp, i) => <rect key={i} x={i * 7 + 4} y={56 - amp} width="3" height={amp * 2} />)}</g>
      <path className="ob-mix-cue" d="M145 13v86 M166 13v86 M187 13v86 M208 13v86" />
      <g className="ob-wave-b">{waveBars.map((amp, i) => <rect key={i} x={i * 7 + 4} y={56 - amp} width="3" height={amp * 2} />)}</g>
    </svg>
    <figcaption role="status">{mode === 'dj' ? tr('MORA подбирает DJ-приём и точку перехода по ритму и структуре треков.', 'MORA chooses a DJ technique and a transition point based on the tracks’ rhythm and structure.') : mode === 'crossfade' ? tr('Один трек затихает, пока другой набирает громкость. Темп не меняется.', 'One track fades out while the other fades in. Tempo stays unchanged.') : tr('Следующий трек начинается после текущего.', 'The next track starts after the current one ends.')}</figcaption>
  </figure>;
}

function ThemePicker({ theme, choose, disabled }: { theme: UiTheme; choose: (theme: UiTheme) => void; disabled: boolean }) {
  const { tr } = useT();
  const labels = {
    dark: tr('Тёмная', 'Dark'), amoled: 'AMOLED',
    dynamic: tr('По обложке', 'From artwork'), light: tr('Светлая', 'Light'),
  };
  return <fieldset className="ob-themes"><legend className="ob-sr">{tr('Тема плеера', 'Player theme')}</legend>
    {themes.map(option => <label key={option} className="ob-theme" data-preview={option}>
      <input type="radio" name="ob-theme" checked={theme === option} onChange={() => choose(option)} disabled={disabled} />
      <span className="ob-theme-sample" aria-hidden="true"><i /><b /><em /></span>
      <span className="ob-theme-name">{labels[option]}</span>
    </label>)}
  </fieldset>;
}

export default function Onboarding({ onFinish, review = false }: { onFinish: () => void; review?: boolean }) {
  const { tr, language, setLanguage } = useT();
  const [step, setStep] = useState(0);
  const [branch, setBranch] = useState<Branch>('choice');
  const [connected, setConnected] = useState(false);
  const [transfer, setTransfer] = useState(!review);
  const [transferStarted, setTransferStarted] = useState(false);
  const [folderCount, setFolderCount] = useState(0);
  const [theme, setTheme] = useState<UiTheme>('dark');
  const [tokenLinkStatus, setTokenLinkStatus] = useState<'opened' | 'copied' | 'manual' | null>(null);
  const [mixMode, setMixMode] = useState<MixMode>('dj');
  const [library, setLibrary] = useState<Track[]>([]);
  const [own, setOwn] = useState(false);
  const [selected, setSelected] = useState(() => new Set<string>());
  const [saved, setSaved] = useState(() => new Set<string>());
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [leaving, setLeaving] = useState(false);
  const [motion, setMotion] = useState<'system' | 'full' | 'reduced'>('system');
  const [systemReduced, setSystemReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  const reduced = motion === 'reduced' || systemReduced;
  const stage = useRef<HTMLElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    const mq = matchMedia('(prefers-reduced-motion: reduce)');
    const changed = () => setSystemReduced(mq.matches);
    mq.addEventListener('change', changed);
    let live = true;
    void api.settings().then(s => { if (live) { setMixMode(s.automix.enabled ? 'dj' : s.automix.crossfadeEnabled !== false ? 'crossfade' : 'off'); setMotion(s.ui.motion ?? 'system'); setTheme(s.ui.theme ?? 'dark'); } }).catch(() => {});
    void api.providers().then(({ providers }) => {
      if (live && providers.some(p => p.id === 'yandex' && p.status === 'connected')) setConnected(true);
    }).catch(() => {});
    return () => { live = false; mq.removeEventListener('change', changed); clearTimeout(timer.current); };
  }, []);
  useEffect(() => {
    const el = stage.current;
    el?.querySelector<HTMLElement>('[data-ob-heading]')?.focus({ preventScroll: true });
    if (el) el.scrollTop = 0;
  }, [step, branch]);
  useEffect(() => {
    if (step !== 3) return;
    let live = true;
    const refresh = () => void api.library().then(({ tracks }) => { if (live) setLibrary(tracks); }).catch(() => {});
    refresh();
    const interval = setInterval(refresh, 3000);
    return () => { live = false; clearInterval(interval); };
  }, [step]);

  function go(next: number) { setError(''); setStep(next); }
  function chooseBranch(next: Branch) { setError(''); setBranch(next); }
  async function run(work: () => Promise<void>, fallback: string, status = tr('Сохраняем настройки…', 'Saving settings…')) {
    setBusy(status); setError('');
    try { await work(); } catch { setError(fallback); }
    finally { setBusy(''); }
  }
  async function openTokenPage() {
    if (!desktop) { window.open(YANDEX_TOKEN_URL, '_blank', 'noopener,noreferrer'); return; }
    try {
      if (!desktop.openYandexToken) { setTokenLinkStatus('manual'); return; }
      await desktop.openYandexToken();
      setTokenLinkStatus('opened');
    } catch { setTokenLinkStatus('manual'); }
  }
  async function copyTokenLink() {
    try { await navigator.clipboard.writeText(YANDEX_TOKEN_URL); setTokenLinkStatus('copied'); }
    catch { setTokenLinkStatus('manual'); }
  }
  function saveTheme() {
    void run(async () => {
      const settings = await api.settings();
      await api.saveSettings({ ui: { ...settings.ui, theme } });
      if (review) await useApp.getState().loadSettings();
      go(5);
    }, tr('Не удалось сохранить оформление. Попробуй ещё раз.', 'Could not save your theme. Try again.'));
  }
  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const token = String(new FormData(form).get('token') ?? '').trim();
    if (!token) return;
    void run(async () => {
      try { await api.connectProvider('yandex', {}, { token }, true); }
      catch (e) {
        setError(e instanceof ApiError && e.status === 503
          ? tr('Защищённое хранилище недоступно. Можно продолжить без Яндекса.', 'Secure storage is unavailable. You can continue without Yandex.')
          : tr('Не удалось проверить токен. Проверьте его и подключение к интернету.', 'Could not verify the token. Check it and your internet connection.'));
        return;
      } finally { form.reset(); }
      setConnected(true); chooseBranch('connected');
    }, tr('Не удалось подключиться.', 'Could not connect.'), tr('Проверяем токен…', 'Verifying token…'));
  }
  function linkFolder() {
    void run(async () => {
      const folder = await desktop?.pickFolder();
      if (!folder) return;
      const result = await api.importFolder(folder);
      setFolderCount(result.total);
      if (!result.total) setError(tr('В этой папке не нашлось аудиофайлов.', 'No audio files were found in this folder.'));
    }, tr('Не получилось открыть папку. Выбери другую или продолжи без неё.', 'Could not open that folder. Choose another or continue without one.'), tr('Ищем аудиофайлы…', 'Finding audio files…'));
  }
  function startTransfer() {
    if (!transfer || transferStarted) return go(2);
    void run(async () => {
      const job = await api.yandexLikesJob();
      if (job?.state === 'paused' || job?.state === 'error') await api.resumeYandexLikes();
      else if (!job || job.state === 'cancelled' || job.state === 'done') await api.startYandexLikes();
      setTransferStarted(true); go(2);
      // Personal playlists and their tracks are imported independently of the durable likes job.
      void (async () => {
        try {
          const { playlists } = await api.yandexPlaylists();
          let failed = false;
          for (const playlist of playlists) {
            try { await api.importYandexPlaylist(playlist.kind); } catch { failed = true; }
          }
          if (failed) throw new Error('partial playlist import');
        } catch {
          useApp.getState().toast(tr('Не все плейлисты Яндекса удалось перенести. Их можно добавить в «Источниках».', 'Not all Yandex playlists could be imported. You can add them in Sources.'), 'error');
        }
      })();
    }, tr('Импорт не запустился. Повтори или продолжи без переноса.', 'Import could not start. Retry or continue without importing.'), tr('Запускаем импорт…', 'Starting import…'));
  }
  function saveMix() {
    void run(async () => {
      const settings = await api.settings();
      await api.saveSettings({ automix: { ...settings.automix, enabled: mixMode === 'dj', crossfadeEnabled: mixMode !== 'off' } });
      go(3);
    }, tr('Не удалось сохранить режим переходов. Попробуй ещё раз.', 'Could not save the transition mode. Please try again.'));
  }
  const localPicks = library.filter(t => t.provider === 'local' && t.status === 'ok').slice(0, 8).map(t => ({
    id: `local:${t.id}`, artist: t.artist, title: t.title, cover: t.coverUrl, trackId: t.id,
  }));
  function saveLikes() {
    if (!selected.size) return go(4);
    const picks = [...crate, ...localPicks].filter(p => selected.has(p.id));
    void run(async () => {
      const done = new Set(saved);
      const failed = new Set(selected);
      // Bound provider searches and preparation to two concurrent selections.
      for (let i = 0; i < picks.length; i += 2) await Promise.all(picks.slice(i, i + 2).map(async pick => {
        try { await saveRecord(pick, library, connected); done.add(pick.id); failed.delete(pick.id); }
        catch { /* leave unavailable choices selected for retry */ }
      }));
      setSaved(done); setSelected(failed);
      if (failed.size) setError(tr(`Не удалось сохранить: ${failed.size}. Повторите попытку или продолжите с сохранёнными лайками.`, `Could not save ${failed.size}. Retry or continue with the likes already saved.`));
      else go(4);
    }, tr('Не удалось сохранить лайки.', 'Could not save the likes.'), tr('Ищем выбранные записи в источниках MORA…', 'Looking for your picks in MORA sources…'));
  }
  function finish() {
    void run(async () => {
      if (!review) await api.finishDesktopOnboarding();
      if (reduced) onFinish();
      else { setLeaving(true); timer.current = setTimeout(onFinish, 290); }
    }, tr('Не удалось завершить настройку. Попробуйте ещё раз.', 'Could not finish setup. Please try again.'));
  }
  function back() {
    if (step === 1 && branch !== 'choice') chooseBranch('choice');
    else go(step - 1);
  }
  const primary = (label: string, action: () => void) => <button type="button" className="ob-primary" disabled={!!busy || leaving} onClick={action}>{label}<ArrowRight size={17} aria-hidden="true" /></button>;
  const secondary = (label: string, action: () => void) => <button type="button" className="ob-secondary" disabled={!!busy || leaving} onClick={action}>{label}</button>;
  const heading = (title: ReactNode) => <h1 className="ob-heading" data-ob-heading tabIndex={-1}>{title}</h1>;
  const mixLabel = (mode: MixMode) => mode === 'dj' ? tr('AutoMix: DJ-переходы', 'AutoMix: DJ transitions')
    : mode === 'crossfade' ? tr('Кроссфейд', 'Crossfade') : tr('Без сведения', 'No blending');
  let content: ReactNode;
  switch (step) {
    case 0:
      content = <><div className="ob-intro-copy"><StippleType reduced={reduced} /><p className="ob-lead">{tr('Твоя музыка и плавные переходы между треками.', 'Your music, with smooth transitions between tracks.')}</p><div className="ob-actions">{primary(tr('Начать настройку', 'Start setup'), () => go(1))}{secondary(review ? tr('Вернуться в плеер', 'Return to player') : tr('Пропустить настройку', 'Skip setup'), finish)}</div></div><CoverWall reduced={reduced} /></>;
      break;
    case 1:
      if (branch === 'token') content = <>{heading(tr('Подключим Яндекс', 'Connect Yandex'))}<ol className="ob-guide"><li><button type="button" className="ob-token-link" onClick={() => void openTokenPage()}>{tr('Открой страницу получения токена', 'Open the token helper')} <ArrowUpRight size={15} aria-hidden="true" /></button><button type="button" className="ob-token-copy" onClick={() => void copyTokenLink()} aria-label={tr('Скопировать адрес страницы', 'Copy page address')}><Copy size={16} aria-hidden="true" /></button>{tokenLinkStatus && <span className="ob-token-feedback" role="status">{tokenLinkStatus === 'opened' ? tr('Открываем системный браузер.', 'Opening your default browser.') : tokenLinkStatus === 'copied' ? tr('Адрес скопирован.', 'Address copied.') : <>{tr('Открой этот адрес вручную: ', 'Open this address manually: ')}<code>{YANDEX_TOKEN_URL}</code></>}</span>}</li><li>{tr('Войди в Яндекс с аккаунтом, на котором есть Плюс.', 'Sign in with the Yandex account that has Plus.')}</li><li>{tr('Скопируй access_token и вставь его сюда.', 'Copy the access_token and paste it here.')}</li></ol><form onSubmit={connect} autoComplete="off"><label className="ob-label" htmlFor="ob-token">{tr('Токен Яндекс Музыки', 'Yandex Music token')}</label><input id="ob-token" name="token" className="ob-input" aria-invalid={!!error} aria-describedby={error ? "ob-token-note ob-token-error" : "ob-token-note"} onChange={() => { if (error) setError(''); }} type="password" maxLength={8192} required disabled={!!busy} autoComplete="off" placeholder="access_token" /><p id="ob-token-note" className="ob-note"><LockKey aria-hidden="true" />{tr('Токен хранится в зашифрованном виде на этом компьютере.', 'The token is stored encrypted on this computer.')}</p>{error && <p id="ob-token-error" className="ob-error" role="alert">{error}</p>}<div className="ob-actions"><button className="ob-primary" disabled={!!busy}>{tr('Проверить и подключить', 'Verify and connect')}<ArrowRight size={17} aria-hidden="true" /></button>{secondary(tr('Не сейчас', 'Not now'), () => chooseBranch('folder'))}</div></form></>;
      else if (branch === 'connected') content = <>{heading(tr('Яндекс подключён', 'Yandex connected'))}<label className="ob-choice ob-transfer"><input type="checkbox" checked={transfer} disabled={!!busy || transferStarted} onChange={e => setTransfer(e.target.checked)} /><span><strong>{tr('Подтянуть мою медиатеку и «Мне нравится» из Яндекса', 'Import my Yandex playlists and likes')}</strong><small>{tr('Перенесём личные плейлисты и лайки в MORA. Импорт идёт в фоне; в Яндексе ничего не изменится.', 'Your playlists and likes will be imported in the background. Nothing changes in Yandex.')}</small></span></label><div className="ob-actions">{primary(tr('Продолжить', 'Continue'), startTransfer)}{error && secondary(tr('Продолжить без переноса', 'Continue without importing'), () => go(2))}</div></>;
      else if (branch === 'folder') content = <>{heading(tr('Твои файлы тоже играют', 'Your files play here too'))}<p className="ob-lead">{tr('Укажи папку с музыкой. MORA добавит треки в медиатеку, а файлы останутся на месте.', 'Choose a music folder. MORA adds the tracks to your library without moving your files.')}</p>{folderCount > 0 && <p className="ob-note" role="status"><Check />{tr(`Найдено файлов: ${folderCount}. Добавляем в фоне.`, `${folderCount} files found. Adding in the background.`)}</p>}<div className="ob-actions">{folderCount > 0 ? primary(tr('Продолжить', 'Continue'), () => go(2)) : <button className="ob-primary" disabled={!!busy} onClick={linkFolder}><FolderOpen size={20} />{tr('Указать папку с локальной музыкой', 'Choose a local music folder')}</button>}{folderCount === 0 && secondary(tr('Продолжить без папки', 'Continue without a folder'), () => go(2))}</div></>;
      else content = <>{heading(tr('Есть Яндекс Плюс?', 'Have Yandex Plus?'))}<p className="ob-lead">{tr('Подключи Яндекс Музыку, чтобы слушать её каталог в MORA. Без подписки можно добавить свои файлы.', 'Connect Yandex Music to listen to its catalog in MORA. No subscription? Add your own files instead.')}</p><div className="ob-actions">{primary(connected ? tr('Яндекс уже подключён', 'Yandex is connected') : tr('Да, подключить', 'Yes, connect'), () => chooseBranch(connected ? 'connected' : 'token'))}{secondary(tr('Не сейчас', 'Not now'), () => chooseBranch('folder'))}</div></>;
      break;
    case 2:
      content = <div className="ob-mix-layout">
        <div>
          {heading(tr('Как переходить между треками?', 'How should tracks transition?'))}
          <fieldset className="ob-options"><legend className="ob-sr">{tr('Режим переходов', 'Transition mode')}</legend>
            {mixModes.map(mode => <label key={mode} className="ob-choice">
              <input type="radio" name="automix" checked={mixMode === mode} onChange={() => setMixMode(mode)} disabled={!!busy} />
              <span><strong>{mixLabel(mode)}</strong><small>{mode === 'dj'
                ? tr('DJ-переходы с подбором темпа, тональности и приёма.', 'DJ transitions matched by tempo, key, and technique.')
                : mode === 'crossfade' ? tr('Только плавная смена громкости.', 'A simple overlap in volume.')
                : tr('Трек за треком, без наложения.', 'One track after the other, without overlap.')}</small></span>
            </label>)}
          </fieldset>
          <div className="ob-actions">{primary(tr('Продолжить', 'Continue'), saveMix)}</div>
        </div>
        <MixDiagram mode={mixMode} />
      </div>;
      break;
    case 3:
      content = <>{heading(tr('Что поставить первым?', 'What’s on your turntable?'))}<p className="ob-lead">{tr('Выбери треки для «Любимого» и радио MORA. В Яндекс эти лайки не отправятся.', 'Pick tracks you know. They go into MORA Favorites and help tune your radio. No likes are sent to Yandex.')}</p>{localPicks.length > 0 && <div className="ob-shelf-tabs"><button aria-pressed={!own} onClick={() => setOwn(false)}>{tr('Подборка MORA', 'MORA selection')}</button><button aria-pressed={own} onClick={() => setOwn(true)}>{tr('Моя папка', 'My folder')}</button></div>}<AlbumRail key={String(own)} picks={own && localPicks.length ? localPicks : crate} selected={selected} saved={saved} disabled={!!busy} label={tr('Выбрать треки для Любимого', 'Pick tracks for Favorites')} toggle={id => { setError(''); setSelected(old => { const next = new Set(old); if (next.has(id)) next.delete(id); else next.add(id); return next; }); }} /><div className="ob-actions">{primary(selected.size ? tr(`Сохранить · ${selected.size}`, `Save · ${selected.size}`) : tr('Продолжить', 'Continue'), saveLikes)}{selected.size > 0 && secondary(tr('Продолжить без этих треков', 'Continue without these tracks'), () => { setSelected(new Set()); go(4); })}</div></>;
      break;
    case 4:
      content = <>{heading(tr('Оформление плеера', 'Player appearance'))}<p className="ob-lead">{tr('Выбери тему. Её можно поменять в настройках.', 'Choose a theme. You can change it later in Settings.')}</p><ThemePicker theme={theme} choose={setTheme} disabled={!!busy} /><div className="ob-actions">{primary(tr('Продолжить', 'Continue'), saveTheme)}</div></>;
      break;
    default:
      content = <>{heading(tr('Можно слушать.', 'Ready to listen.'))}<p className="ob-lead">{tr('Первые настройки на месте. Всё можно изменить позже в MORA.', 'Your first settings are in place. You can change them later in MORA.')}</p><div className="ob-outro"><div className="ob-summary"><Waveform size={20} /> {mixLabel(mixMode)}{saved.size ? `  ·  ${tr('В «Любимом»', 'In Favorites')}: ${saved.size}` : ''}</div></div><div className="ob-actions">{primary(tr('Открыть плеер', 'Open player'), finish)}</div></>;
  }
  return <div className={`ob-shell${reduced ? ' ob-reduced' : ''}${leaving ? ' ob-leaving' : ''}`}>
    <StippleGradient reduced={reduced} />
    <header className="ob-frame" data-tauri-drag-region><WindowControls /></header>
    <main ref={stage} className="ob-main"><section key={`${step}:${step === 1 ? branch : ''}`} className={`ob-stage ob-step-${step}`}>
      {content}
      {busy && <p className="ob-note ob-working" role="status">{busy}</p>}
      {error && !(step === 1 && branch === 'token') && <p className="ob-error" role="alert">{error}</p>}
    </section></main>
    <footer className="ob-footer"><div>{step > 0 && <button className="ob-back" disabled={!!busy || leaving} onClick={back}><ArrowLeft size={16} aria-hidden="true" />{tr('Назад', 'Back')}</button>}</div><fieldset className="ob-language"><legend className="ob-sr">{tr('Язык интерфейса', 'Interface language')}</legend>{(['ru', 'en'] as const).map(options => <label key={options}>
      <input type="radio" name="ob-language" checked={language === options} onChange={() => setLanguage(options)} aria-label={options === 'ru' ? 'Русский' : 'English'} /><span aria-hidden="true">{options.toUpperCase()}</span>
    </label>)}</fieldset><div className="ob-progress" role="status" aria-label={tr(`Шаг ${step + 1} из ${totalSteps}`, `Step ${step + 1} of ${totalSteps}`)}><span className="ob-index-ticks" aria-hidden="true">{Array.from({ length: totalSteps }, (_, i) => <i key={i} data-active={i <= step} />)}</span><b key={step}>{`0${step + 1}`}</b><span>— 06</span></div></footer>
  </div>;
}
