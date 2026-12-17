import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { DesktopAudioQuality } from '@automix/core';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowsClockwise,
  Books,
  Broadcast,
  ChartBar,
  ChartLine,
  ClockCounterClockwise,
  Copy,
  Desktop,
  DiscordLogo,
  DownloadSimple,
  FolderPlus,
  Gauge,
  GearSix,
  Keyboard,
  Palette,
  Plugs,
  SlidersHorizontal,
  Sparkle,
  SpeakerHigh,
  Trash,
  UsersThree,
  VinylRecord,
  Waveform,
} from '@phosphor-icons/react';
import { desktop, OPEN_DESKTOP_ONBOARDING } from '../lib/desktop.ts';
import { HOTKEY_ACTIONS, comboLabel, comboOf, hotkeys, reservedCombo, resetHotkeys, setHotkey, type HotkeyAction } from '../lib/hotkeys.ts';
import { setSplashEnabled, splashEnabled } from '../lib/splash.ts';
import { api, type DjProfileInfo, type DjStyleInfo, type LanInfo, type StemGpu, type StemHealth, type UiTheme, type WatchFolder } from '../lib/api.ts';
import { DJ_LAB_STYLE_LABEL, plural } from '../lib/format.ts';
import { generateQr, qrSvgPath } from '../lib/qr.ts';
import { applyHandoff, controller, markHandoffPushed, phone, useApp } from '../store/app.ts';
import { enableNativeUi } from '../lib/native-ui.ts';
import { nativePlaybackControls } from '../lib/playback-trace.ts';
import { ConfirmModal, Switch } from '../components/common.tsx';
import { TransitionSummary } from '../components/TransitionSummary.tsx';
import { PlaylistBackup } from '../components/PlaylistBackup.tsx';
import { AppUpdates } from '../components/AppUpdates.tsx';
import { DiskManagement } from '../components/DiskManagement.tsx';
import { DjGenreRules } from '../components/DjGenreRules.tsx';
import { McpSettings } from '../components/McpSettings.tsx';
import { ScrobbleSettings } from '../components/ScrobbleSettings.tsx';
import { DiscordBotSettings } from '../components/DiscordBotSettings.tsx';
import { ListenRoomGroup } from '../components/ListenRoomGroup.tsx';
import { openAppearanceEditor } from '../lib/player-custom.ts';
import { LanguageSwitch } from '../components/LanguageSwitch.tsx';
import { useT } from '../i18n/index.ts';
import '../styles/prefs.css';

// iPhone app: no vocal separation model, so no vocal switch (the phone keeps stemMixing on, see apps/mobile worker),
// and no hardware keyboard to list shortcuts for.
const mobileApp = typeof document !== 'undefined' && document.documentElement.classList.contains('mora-mobile');

/** One line of a grouped list: label and short explanation on the left, the control on the right.
 *  `wide` controls (sliders, menus, several buttons) move under the text on a phone. */
function Row({ title, desc, children, wide = false }: { title: string; desc?: React.ReactNode; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className={`pref-row${wide ? ' wide' : ''}`}>
      <div className="pref-text">
        <div className="pref-title">{title}</div>
        {desc && <div className="pref-desc">{desc}</div>}
      </div>
      <div className="pref-control">{children}</div>
    </div>
  );
}

/** A titled card of rows, as in iOS Settings; the footer explains the whole group. */
function Group({ title, footer, children, id }: { title: string; footer?: React.ReactNode; children: React.ReactNode; id?: string }) {
  return (
    <section className="pref-group" aria-label={title} id={id} tabIndex={id ? -1 : undefined}>
      <h2 className="pref-group-title">{title}</h2>
      <div className="pref-card">{children}</div>
      {footer && <p className="pref-footer">{footer}</p>}
    </section>
  );
}

function Slider({ value, min, max, step, onChange, format, label, disabled = false }: { value: number; min: number; max: number; step: number; onChange: (v: number) => void; format: (v: number) => string; label: string; disabled?: boolean }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <>
      <input
        className="range"
        type="range"
        aria-label={label}
        aria-valuetext={format(v)}
        disabled={disabled}
        min={min}
        max={max}
        step={step}
        value={v}
        style={{ '--fill': `${((v - min) / (max - min)) * 100}%` } as CSSProperties}
        onChange={(e) => setV(Number(e.target.value))}
        onPointerUp={() => onChange(v)}
        onKeyUp={() => onChange(v)}
        onBlur={() => v !== value && onChange(v)}
      />
      <output className="setting-value tnum small">
        {format(v)}
      </output>
    </>
  );
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1).replace('.', ',')} ГБ`;

/** Optional NVIDIA runtime: nothing is downloaded until the user confirms the shown size. */
function GpuAcceleration({ gpu, onChange }: { gpu: StemGpu; onChange: () => void }) {
  const { tr, language } = useT();
  const toast = useApp((st) => st.toast);
  const [ask, setAsk] = useState<'install' | 'remove' | null>(null);
  if (!gpu.gpu) return null;
  const fmtGb = (bytes: number) => language === 'en' ? `${(bytes / 1e9).toFixed(1)} GB` : gb(bytes);
  const busy = gpu.status === 'downloading' || gpu.status === 'installing';
  return <div className="vocal-gpu">
    <div className="vocal-preparation-heading">
      <strong>{tr('Ускорение на видеокарте', 'GPU acceleration')}</strong>
      <span className={`tag ${gpu.status === 'ready' ? gpu.fallback ? 'warn' : 'ok' : gpu.status === 'error' ? 'warn' : busy ? 'accent' : ''}`}>
        {gpu.status === 'ready' ? gpu.fallback ? 'CPU' : tr('Включено', 'Enabled') : gpu.status === 'downloading' ? `${Math.round((gpu.progress ?? 0) * 100)} %` : gpu.status === 'installing' ? tr('Проверка', 'Verifying') : gpu.status === 'error' ? tr('Ошибка', 'Error') : tr('Выключено', 'Disabled')}
      </span>
    </div>
    {gpu.status === 'ready' ? <p>{gpu.fallback ? tr(`Видеокарта сейчас не работает, вокал готовится на процессоре: ${gpu.fallback}`, `GPU is currently unavailable, preparing vocals on CPU: ${gpu.fallback}`) : tr(`Вокал готовится на ${gpu.gpu.name}, в 3–4 раза быстрее. Результат тот же, что на процессоре.`, `Vocals are prepared on ${gpu.gpu.name}, 3–4× faster with identical output.`)}</p>
      : busy ? <>
        <progress className="vocal-preparation-progress" max={1} value={gpu.status === 'downloading' ? gpu.progress ?? 0 : undefined} aria-label={tr('Загрузка пакета для видеокарты', 'Downloading GPU runtime package')} />
        <p>{gpu.status === 'downloading' ? tr(`Скачиваем пакет CUDA: ${fmtGb((gpu.progress ?? 0) * gpu.downloadBytes)} из ${fmtGb(gpu.downloadBytes)}.`, `Downloading CUDA package: ${fmtGb((gpu.progress ?? 0) * gpu.downloadBytes)} of ${fmtGb(gpu.downloadBytes)}.`) : tr('Распаковываем и проверяем на видеокарте.', 'Unpacking and verifying on GPU.')} {tr('Пока вокал готовится на процессоре.', 'Vocals are prepared on CPU in the meantime.')}</p>
      </>
      : <p>{gpu.status === 'error' ? tr(`Не удалось установить: ${gpu.error ?? 'неизвестная ошибка'}. `, `Installation failed: ${gpu.error ?? 'unknown error'}. `) : ''}{tr(`${gpu.gpu.name} может готовить вокал в 3–4 раза быстрее. Для этого нужен пакет CUDA: загрузка ${fmtGb(gpu.downloadBytes)}, на диске около ${fmtGb(gpu.diskBytes)}.`, `${gpu.gpu.name} can prepare vocals 3–4× faster. This requires the CUDA package: download ${fmtGb(gpu.downloadBytes)}, about ${fmtGb(gpu.diskBytes)} on disk.`)}</p>}
    {!busy && <button type="button" className="btn btn-ghost" onClick={() => setAsk(gpu.status === 'ready' ? 'remove' : 'install')}>
      {gpu.status === 'ready' ? tr(`Удалить пакет (${fmtGb(gpu.diskBytes)})`, `Remove package (${fmtGb(gpu.diskBytes)})`) : gpu.status === 'error' ? tr('Повторить', 'Retry') : tr('Скачать пакет CUDA', 'Download CUDA package')}
    </button>}
    {ask && <ConfirmModal
      title={ask === 'install' ? tr('Скачать пакет для видеокарты?', 'Download GPU runtime package?') : tr('Удалить пакет для видеокарты?', 'Remove GPU runtime package?')}
      text={ask === 'install'
        ? tr(`Будет загружено ${fmtGb(gpu.downloadBytes)} с download.pytorch.org, на диске пакет займёт около ${fmtGb(gpu.diskBytes)}. Если видеокарта не справится, вокал по-прежнему готовится на процессоре.`, `${fmtGb(gpu.downloadBytes)} will be downloaded from download.pytorch.org, using about ${fmtGb(gpu.diskBytes)} on disk. If the GPU cannot process a track, vocals will still fall back to CPU.`)
        : tr(`Освободится около ${fmtGb(gpu.diskBytes)}. Вокал будет готовиться на процессоре, уже готовые партии сохранятся.`, `About ${fmtGb(gpu.diskBytes)} will be freed. Vocals will be prepared on CPU; already prepared stems are preserved.`)}
      confirm={ask === 'install' ? tr(`Скачать ${fmtGb(gpu.downloadBytes)}`, `Download ${fmtGb(gpu.downloadBytes)}`) : tr('Удалить', 'Remove')}
      danger={ask === 'remove'}
      onConfirm={async () => {
        try { await (ask === 'install' ? api.installStemGpu(gpu.downloadBytes) : api.removeStemGpu()); }
        catch (e) { toast((e as Error).message, 'error'); }
        onChange();
      }}
      onClose={() => setAsk(null)}
    />}
  </div>;
}

function VocalPreparation({ stems, offline, loading, onChange }: { stems?: StemHealth; offline: boolean; loading: boolean; onChange: () => void }) {
  const { tr } = useT();
  const job = stems?.running[0];
  const progress = typeof job?.progress === 'number' && Number.isFinite(job.progress) ? Math.max(0, Math.min(1, job.progress)) : undefined;
  const busy = !!job || !!stems?.queued;
  const unavailable = !stems?.available;
  const failed = !!stems?.errors && !busy;
  let title = tr('Вокальные партии ещё не подготовлены', 'Vocal stems are not prepared yet');
  if (offline) title = tr('Статус подготовки недоступен', 'Preparation status unavailable');
  else if (!stems) title = loading ? tr('Проверяем подготовку вокала', 'Checking vocal preparation') : tr('Подготовка вокала недоступна', 'Vocal preparation unavailable');
  else if (unavailable) title = stems.ready ? tr('Готовые вокальные партии доступны', 'Prepared vocal stems available') : tr('Локальная модель недоступна', 'Local model unavailable');
  else if (busy) title = tr('Готовим вокальные партии', 'Preparing vocal stems');
  else if (failed) title = stems.ready ? tr('Часть вокальных партий подготовлена', 'Some vocal stems prepared') : tr('Не удалось подготовить вокал', 'Failed to prepare vocals');
  else if (stems.ready) title = tr('Вокальные партии подготовлены', 'Vocal stems prepared');
  return <div className="vocal-preparation">
    {stems?.runtime === 'bundled-cpu' && <p className="caption muted">{tr('Модель внутри приложения · обработка на этом компьютере', 'Bundled model · processed locally on this PC')} · {stems.gpu?.status === 'ready' && !stems.gpu.fallback ? tr('видеокарта', 'GPU') : 'CPU'}</p>}
    <div className="vocal-preparation-heading">
      <strong>{title}</strong>
      {stems && !offline && <span className={`tag ${unavailable || failed ? 'warn' : busy ? 'accent' : stems.ready ? 'ok' : ''}`}>{unavailable ? stems.ready ? tr('Из кэша', 'Cached') : tr('Недоступно', 'Unavailable') : busy ? progress === undefined ? tr('В работе', 'Working') : `${Math.round(progress * 100)} %` : failed ? stems.ready ? tr('Частично', 'Partial') : tr('Ошибка', 'Error') : stems.ready ? tr('Готово', 'Ready') : tr('Ожидание', 'Idle')}</span>}
    </div>
    {offline ? <p>{tr('Проверьте соединение с приложением. Статус обновится автоматически.', 'Check connection to the app. Status will update automatically.')}</p> : !stems ? <p>{loading ? tr('Статус появится после ответа сервера.', 'Status will appear once the server responds.') : tr('Сервер не сообщил статус локальной модели. Остальные способы AutoMix доступны.', 'Server did not report local model status. Other AutoMix modes remain available.')}</p> : unavailable ? <p>{stems.ready ? tr(`Подготовлено: ${stems.ready} ${plural(stems.ready, 'трек', 'трека', 'треков')}. Для подготовки новых партий нужна локальная модель разделения звука.`, `Prepared: ${stems.ready} ${stems.ready === 1 ? 'track' : 'tracks'}. Preparing new stems requires the local separation model.`) : tr('Для отдельной передачи вокала нужна локальная модель разделения звука. Остальные способы AutoMix доступны.', 'Vocal stem handoff requires the local separation model. Other AutoMix modes remain available.')}</p> : <>
      {busy && <progress className="vocal-preparation-progress" max={1} value={progress} aria-label={tr('Подготовка вокальной партии', 'Preparing vocal stem')} />}
      <p className="tnum">{tr('Подготовлено:', 'Prepared:')} {stems.ready} {tr(plural(stems.ready, 'трек', 'трека', 'треков'), stems.ready === 1 ? 'track' : 'tracks')}{stems.queued > 0 ? tr(` · в очереди ${stems.queued}`, ` · queued ${stems.queued}`) : ''}{stems.errors > 0 ? tr(` · не удалось подготовить ${stems.errors}`, ` · failed ${stems.errors}`) : ''}.</p>
      {busy && <p>{tr('Обработка идёт на этом компьютере. Первый запуск модели и подготовка новых треков занимают время; слушать музыку можно уже сейчас.', 'Processing runs on this computer. First model launch and new tracks take time; you can keep listening now.')}</p>}
      {!busy && stems.ready === 0 && <p>{failed ? tr('Для этих треков доступны остальные способы AutoMix. Новые треки будут подготовлены отдельно.', 'Other AutoMix modes are available for these tracks. New tracks will be prepared separately.') : tr('Подготовка начинается для доступных локальных треков. Результат сохраняется для следующих переходов.', 'Preparation starts for available local tracks. Results are saved for future transitions.')}</p>}
    </>}
    {stems?.gpu && !offline && <GpuAcceleration gpu={stems.gpu} onChange={onChange} />}
  </div>;
}

/** Discord Rich Presence integration (uses MORA's built-in Application ID). */
function DiscordSettingsGroup() {
  const { tr } = useT();
  const s = useApp((st) => st.settings);
  const save = useApp((st) => st.saveSettings);
  const [discordStatus, setDiscordStatus] = useState<Awaited<ReturnType<typeof api.discordStatus>> | null>(null);
  const discordRpc = !!s?.desktop?.discordRpc;
  const showStyle = s?.desktop?.discordShowStyle !== false;
  const showPaused = s?.desktop?.discordShowPaused !== false;
  const showTimestamps = s?.desktop?.discordShowTimestamps !== false;
  const showGithub = s?.desktop?.discordShowGithub !== false;
  useEffect(() => {
    if (!discordRpc) return;
    const poll = () => void api.discordStatus().then(setDiscordStatus).catch(() => {});
    poll();
    const timer = setInterval(poll, 3000);
    return () => clearInterval(timer);
  }, [discordRpc]);
  return (
    <Group title="Discord">
      <Row title="Discord Rich Presence" desc={discordRpc
        ? discordStatus?.error ?? (discordStatus?.state === 'connected' ? tr('Discord подключён', 'Discord connected') : tr('Подключение к Discord…', 'Connecting to Discord…'))
        : tr('Показывать текущий трек и статус AutoMix в профиле Discord.', 'Show the current track and AutoMix status on your Discord profile.')}>
        <Switch
          checked={discordRpc}
          onChange={(v) => { setDiscordStatus(null); void save({ desktop: { ...(s?.desktop ?? {}), discordRpc: v } }); }}
          label="Discord Rich Presence"
        />
      </Row>
      <Row title={tr('Показывать стиль AutoMix', 'Show AutoMix style')} desc={tr('Отображать активный стиль DJ-сведения при переходе между треками.', 'Display the active DJ mix style during track transitions.')}>
        <Switch
          checked={showStyle}
          disabled={!discordRpc}
          onChange={(v) => void save({ desktop: { ...(s?.desktop ?? {}), discordShowStyle: v } })}
          label={tr('Показывать стиль AutoMix', 'Show AutoMix style')}
        />
      </Row>
      <Row title={tr('Показывать статус на паузе', 'Show status when paused')} desc={tr('Если выключено, статус в Discord скрывается при постановке на паузу.', 'When disabled, Discord Rich Presence hides while playback is paused.')}>
        <Switch
          checked={showPaused}
          disabled={!discordRpc}
          onChange={(v) => void save({ desktop: { ...(s?.desktop ?? {}), discordShowPaused: v } })}
          label={tr('Показывать статус на паузе', 'Show status when paused')}
        />
      </Row>
      <Row title={tr('Показывать таймкод трека', 'Show track timestamps')} desc={tr('Отображать полосу прогресса и оставшееся время трека в профиле.', 'Display the progress bar and remaining track time on your profile.')}>
        <Switch
          checked={showTimestamps}
          disabled={!discordRpc}
          onChange={(v) => void save({ desktop: { ...(s?.desktop ?? {}), discordShowTimestamps: v } })}
          label={tr('Показывать таймкод трека', 'Show track timestamps')}
        />
      </Row>
      <Row title={tr('Кнопка GitHub в статусе', 'GitHub button in status')} desc={tr('Показывать кнопку со ссылкой на MORA на GitHub, когда не активен совместный режим.', 'Show a link button to MORA on GitHub when Listen Together is not active.')}>
        <Switch
          checked={showGithub}
          disabled={!discordRpc}
          onChange={(v) => void save({ desktop: { ...(s?.desktop ?? {}), discordShowGithub: v } })}
          label={tr('Кнопка GitHub в статусе', 'GitHub button in status')}
        />
      </Row>
    </Group>
  );
}

/** Windows app options: tray behaviour, global hotkeys, library folder, updates and yt-dlp resolver. */
function DesktopSettings() {
  const { tr } = useT();
  const toast = useApp((st) => st.toast);
  const s = useApp((st) => st.settings);
  const save = useApp((st) => st.saveSettings);
  const [info, setInfo] = useState<Awaited<ReturnType<NonNullable<typeof desktop>['getSettings']>> | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [resolver, setResolver] = useState<Awaited<ReturnType<NonNullable<typeof desktop>['resolverStatus']>> | null>(null);
  const [updating, setUpdating] = useState(false);
  const [resolverMessage, setResolverMessage] = useState('');
  const [resolverError, setResolverError] = useState('');
  const resolverAction = async (action: 'check' | 'install' | 'rollback') => {
    setUpdating(true); setResolverError(''); setResolverMessage('');
    try {
      const next = await (action === 'check' ? desktop!.resolverCheck() : action === 'install' ? desktop!.resolverInstall() : desktop!.resolverRollback());
      setResolver(next);
      setResolverMessage(action === 'check' ? (next.latest === next.selected ? tr('Установлена актуальная версия', 'Latest version is installed') : tr(`Доступна версия ${next.latest}`, `Version ${next.latest} available`)) : tr('Изменение сохранено. Оно включится при следующем запуске MORA.', 'Change saved. It will take effect next time MORA starts.'));
    } catch (e) { setResolverError((e as Error).message); }
    finally { setUpdating(false); }
  };
  useEffect(() => {
    void desktop!.getSettings().then(setInfo);
    void desktop!.resolverStatus().then(setResolver).catch(() => setResolverError(tr('Не удалось проверить компонент источников', 'Could not check source resolver')));
    return desktop!.onImport((p) => setProgress(p.total ? p.done / p.total : null));
  }, []);
  if (!info) return null;
  const globalHotkeys = s?.desktop?.globalHotkeys ?? true;
  return (
    <Group title={tr('Приложение', 'Application')} footer={resolverError ? <span role="alert" className="error-text">{resolverError}</span> : resolverMessage ? <span role="status">{resolverMessage}</span> : undefined}>
      <Row title={tr('Закрывать окно в трей', 'Close window to tray')} desc={tr('Музыка играет и после закрытия окна. Выйти можно через значок в области уведомлений.', 'Music keeps playing after closing the window. Exit via the notification area icon.')}>
        <Switch checked={info.closeToTray} onChange={(v) => void desktop!.setCloseToTray(v).then((r) => setInfo({ ...info, ...r }))} label={tr('Закрывать окно в трей', 'Close window to tray')} />
      </Row>
      <Row title={tr('Глобальные горячие клавиши', 'Global hotkeys')} desc={tr('Управление воспроизведением (Play/Pause, Next, Prev), когда окно MORA свёрнуто.', 'Control playback (Play/Pause, Next, Prev) while MORA is minimized.')}>
        <Switch
          checked={globalHotkeys}
          onChange={(v) => {
            void save({ desktop: { ...(s?.desktop ?? {}), globalHotkeys: v } });
            void window.automixDesktop?.setGlobalHotkeys?.(v).catch(() => {});
          }}
          label={tr('Глобальные горячие клавиши', 'Global hotkeys')}
        />
      </Row>
      <Row title={tr('Папка медиатеки', 'Library folder')} desc={<span className="pref-path">{info.dataDir}</span>}>
        <button className="btn btn-ghost btn-sm" onClick={() => void desktop!.openDataFolder()}>{tr('Открыть', 'Open')}</button>
      </Row>
      <Row title={tr('Перенести медиатеку', 'Import library')} desc={progress !== null ? tr(`Копируем… ${Math.round(progress * 100)} %`, `Copying… ${Math.round(progress * 100)}%`) : tr('Скопировать треки, плейлисты, историю и вокальные партии из другой папки MORA или AutoMix. Исходная папка не меняется.', 'Copy tracks, playlists, history, and vocal stems from another MORA or AutoMix folder. The source folder stays untouched.')}>
        <button
          className="btn btn-ghost btn-sm"
          disabled={progress !== null}
          onClick={async () => {
            setProgress(0);
            try {
              const r = await desktop!.importLibrary();
              if (r.status === 'done') toast(tr('Медиатека перенесена', 'Library imported'), 'success');
              else if (r.status === 'error') toast(r.message ?? tr('Не удалось перенести медиатеку', 'Failed to import library'), 'error');
            } finally {
              setProgress(null);
            }
          }}
        >
          {tr('Выбрать папку…', 'Choose folder…')}
        </button>
      </Row>
      <Row title={tr('Версия', 'Version')} desc={tr(`MORA ${(import.meta.env.VITE_MORA_VERSION as string | undefined) || info.version} для Windows`, `MORA ${(import.meta.env.VITE_MORA_VERSION as string | undefined) || info.version} for Windows`)}><span /></Row>
      <AppUpdates />
      <Row title={tr('Автообновление при запуске', 'Auto-update on launch')} desc={tr('Если при запуске найдена новая версия, сразу скачивать и устанавливать обновление без нажатия кнопки.', 'Automatically download and install updates found on startup without prompting.')}>
        <Switch
          checked={!!s?.desktop?.autoUpdateOnLaunch}
          onChange={(v) => void save({ desktop: { ...(s?.desktop ?? {}), autoUpdateOnLaunch: v } })}
          label={tr('Автообновление при запуске', 'Auto-update on launch')}
        />
      </Row>
      <Row wide title={tr('Компонент для YouTube и SoundCloud', 'YouTube & SoundCloud component')} desc={tr(`yt-dlp: ${resolver?.selected === 'bundled' ? 'из комплекта MORA' : resolver?.selected ?? 'проверяем'}. Обновляется с официального GitHub с проверкой файла, музыка не прерывается.`, `yt-dlp: ${resolver?.selected === 'bundled' ? 'bundled with MORA' : resolver?.selected ?? 'checking'}. Updates from official GitHub with checksum verification without interrupting playback.`)}>
        <button className="btn btn-ghost btn-sm" disabled={updating} onClick={() => void resolverAction('check')}>{updating ? tr('Подождите…', 'Please wait…') : tr('Проверить обновление', 'Check for update')}</button>
        {resolver?.latest && resolver.latest !== resolver.selected && <button className="btn btn-secondary btn-sm" disabled={updating} onClick={() => void resolverAction('install')}>{tr(`Обновить до ${resolver.latest}`, `Update to ${resolver.latest}`)}</button>}
        {resolver?.canRollback && <button className="btn btn-ghost btn-sm" disabled={updating} onClick={() => void resolverAction('rollback')}>{tr('Вернуть предыдущую', 'Revert to previous')}</button>}
      </Row>
    </Group>
  );
}

/** Click a key, press the new one. Esc cancels; a key already in use swaps with it. */
function Hotkeys() {
  const { tr } = useT();
  const [keys, setKeys] = useState(hotkeys);
  const [listening, setListening] = useState<HotkeyAction | null>(null);
  const hotkeyLabel = (a: (typeof HOTKEY_ACTIONS)[number]) => {
    const enMap: Record<HotkeyAction, string> = {
      toggle: 'play & pause',
      seekBack: 'back 5 s',
      seekForward: 'forward 5 s',
      prev: 'previous track',
      next: 'next track',
      volumeUp: 'volume up',
      volumeDown: 'volume down',
      mute: 'mute',
      like: 'like',
      queue: 'queue',
      fullPlayer: 'full-screen player',
      search: 'search library',
      queueUp: 'move queue item up',
      queueDown: 'move queue item down',
    };
    return tr(a.label, enMap[a.id]);
  };
  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation();
      if (e.code === 'Escape') { setListening(null); return; }
      const combo = !e.ctrlKey && !e.metaKey && comboOf(e);
      if (!combo || reservedCombo(combo)) return;
      setHotkey(listening, combo); setKeys(hotkeys()); setListening(null);
      // Space/Enter would otherwise click the focused button again on key up.
      (document.activeElement as HTMLElement | null)?.blur();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listening]);
  return (
    <Group title={tr('Клавиши', 'Shortcuts')} footer={tr('Нажмите на клавишу и затем новую комбинацию (можно с Shift и Alt). Esc — отмена, Alt + ← / → заняты под «назад» и «вперёд». Занятая клавиша поменяется местами. Перемещение в очереди работает, когда выбран трек в очереди.', 'Click a shortcut and press a new key combination (Shift and Alt supported). Esc cancels; Alt + ← / → are reserved for Back and Forward. Bound keys swap automatically. Queue reordering works when a queue track is selected.')}>
      <dl className="pref-keys">
        {HOTKEY_ACTIONS.map((a) => {
          const label = hotkeyLabel(a);
          return (
            <div key={a.id}>
              <dt>
                <button type="button" className="kbd-btn" aria-pressed={listening === a.id} aria-label={tr(`${label}: ${comboLabel(keys[a.id])}. Изменить`, `${label}: ${comboLabel(keys[a.id])}. Change`)}
                  onClick={() => setListening(listening === a.id ? null : a.id)}>
                  <kbd>{listening === a.id ? tr('Нажмите клавишу…', 'Press a key…') : comboLabel(keys[a.id])}</kbd>
                </button>
              </dt>
              <dd>{label}</dd>
            </div>
          );
        })}
      </dl>
      <Row title={tr('Стандартные клавиши', 'Default shortcuts')}>
        <button className="btn btn-ghost btn-sm" onClick={() => { resetHotkeys(); setKeys(hotkeys()); setListening(null); }}>{tr('Сбросить', 'Reset')}</button>
      </Row>
    </Group>
  );
}

function SplashRow() {
  const { tr } = useT();
  const [on, setOn] = useState(splashEnabled);
  return (
    <Row title={tr('Заставка при запуске', 'Launch splash screen')} desc={tr('Короткая анимация перед главным экраном. Выключите, чтобы MORA открывалась сразу.', 'Short animation before the main screen. Disable to open MORA immediately.')}>
      <Switch checked={on} onChange={(v) => { setSplashEnabled(v); setOn(v); }} label={tr('Заставка при запуске', 'Launch splash screen')} />
    </Row>
  );
}

const THEME_OPTIONS: { id: UiTheme; label: string; desc: string; bg: string; card: string; accent: string }[] = [
  { id: 'dark', label: 'Тёмная', desc: 'Классическая тёмная', bg: '#0c0d0f', card: '#191b1f', accent: '#4ade9a' },
  { id: 'amoled', label: 'AMOLED Чёрная', desc: 'Чистый чёрный фон', bg: '#000000', card: '#0d0d0d', accent: '#4ade9a' },
  { id: 'dynamic', label: 'Динамическая обложка', desc: 'Палитра текущего трека', bg: '#0c1014', card: 'linear-gradient(135deg, #275675, #6c2d4f)', accent: '#f5c86e' },
  { id: 'light', label: 'Светлая', desc: 'Дневной режим', bg: '#f4f7f5', card: '#ffffff', accent: '#138452' },
];

const DEFAULT_DJ_PROFILES: DjProfileInfo[] = [
  { id: 'chill', name: 'Фон', description: 'Мягкие длинные переходы без резких эффектов.' },
  { id: 'balanced', name: 'Баланс', description: 'Естественный микс под темп и настроение треков.' },
  { id: 'club', name: 'Клуб', description: 'Плотный битматч, фильтры, лупы и дроп-переходы.' },
  { id: 'chaos', name: 'Хаос', description: 'Смелые эксперименты, бэкспины и неожиданные приёмы.' },
];

function WatchFoldersGroup() {
  const { tr, language } = useT();
  const toast = useApp((st) => st.toast);
  const [folders, setFolders] = useState<WatchFolder[]>([]);
  const [pathInput, setPathInput] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => {
    void api.watchFolders().then((r) => setFolders(r.folders ?? [])).catch(() => {});
  };

  useEffect(() => {
    load();
  }, []);

  const add = async (dirPath: string) => {
    const trimmed = dirPath.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await api.addWatchFolder(trimmed);
      setPathInput('');
      load();
      toast(tr('Папка добавлена и поставлена на сканирование', 'Folder added and queued for scanning'), 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group title={tr('Отслеживаемые папки', 'Watched folders')} footer={tr('Новые аудиофайлы в этих папках автоматически попадают в медиатеку.', 'New audio files in these folders are added to the library automatically.')}>
      <Row wide title={tr('Добавить папку', 'Add folder')} desc={tr('Укажите путь на диске или выберите папку в проводнике.', 'Enter a disk path or choose a folder.')}>
        <form
          style={{ display: 'flex', gap: 8, width: '100%', flexWrap: 'wrap' }}
          onSubmit={(e) => {
            e.preventDefault();
            void add(pathInput);
          }}
        >
          <input
            className="input"
            placeholder={tr('Например, D:\\Music', 'For example, D:\\Music')}
            value={pathInput}
            disabled={busy}
            onChange={(e) => setPathInput(e.target.value)}
            style={{ flex: 1, minWidth: 160, height: 36 }}
            aria-label={tr('Путь к отслеживаемой папке', 'Watched folder path')}
          />
          {desktop && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={async () => {
                const picked = await desktop!.pickFolder();
                if (picked) void add(picked);
              }}
            >
              <FolderPlus size={16} /> {tr('Выбрать…', 'Browse…')}
            </button>
          )}
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !pathInput.trim()}>
            {tr('Добавить', 'Add')}
          </button>
        </form>
      </Row>
      {folders.map((f) => (
        <div key={f.id} className="watch-folder-row">
          <div style={{ minWidth: 0 }}>
            <div className="small pref-path" style={{ fontWeight: 600 }}>{f.path}</div>
            <div className="caption dim">
              {typeof f.trackCount === 'number' ? tr(`Треков: ${f.trackCount}`, `Tracks: ${f.trackCount}`) : tr('Подключена', 'Connected')}
              {f.lastScanAt ? tr(` · проверена ${new Date(f.lastScanAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`, ` · scanned ${new Date(f.lastScanAt).toLocaleTimeString(language === 'en' ? 'en-US' : 'ru-RU', { hour: '2-digit', minute: '2-digit' })}`) : ''}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              className="icon-btn"
              aria-label={tr(`Пересканировать ${f.path}`, `Rescan ${f.path}`)}
              title={tr('Пересканировать', 'Rescan')}
              onClick={async () => {
                try {
                  await api.scanWatchFolder(f.id);
                  toast(tr('Сканирование запущено', 'Scan started'), 'info');
                  load();
                } catch (e) {
                  toast((e as Error).message, 'error');
                }
              }}
            >
              <ArrowsClockwise size={17} />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={tr(`Удалить папку ${f.path}`, `Remove folder ${f.path}`)}
              title={tr('Удалить из отслеживаемых', 'Remove from watched')}
              onClick={async () => {
                try {
                  await api.removeWatchFolder(f.id);
                  load();
                  toast(tr('Папка удалена из отслеживания', 'Folder removed from watched list'));
                } catch (e) {
                  toast((e as Error).message, 'error');
                }
              }}
            >
              <Trash size={17} />
            </button>
          </div>
        </div>
      ))}
    </Group>
  );
}

function LanSyncGroup() {
  const { tr } = useT();
  const toast = useApp((st) => st.toast);
  const [info, setInfo] = useState<LanInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedHost, setSelectedHost] = useState('');

  useEffect(() => {
    const request = desktop ? api.desktopLanInfo().then(result => result.info) : api.lanInfo();
    void request.then(setInfo).catch(() => {});
  }, []);

  const primaryHost = info?.hosts.includes(selectedHost) ? selectedHost : info?.hosts[0];
  const baseUrl = info && primaryHost ? `http://${primaryHost}:${info.port}` : '';
  const pairingUrl = info && baseUrl ? `${baseUrl}/?token=${encodeURIComponent(info.token)}` : '';
  const qr = useMemo(() => {
    if (!pairingUrl) return null;
    try {
      return generateQr(pairingUrl);
    } catch {
      return null;
    }
  }, [pairingUrl]);

  const setLanEnabled = async (enabled: boolean) => {
    setBusy(true);
    try {
      setInfo((await api.setDesktopLan(enabled)).info);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(tr(`${label} скопирован`, `${label} copied`), 'success');
    } catch {
      toast(tr('Не удалось скопировать в буфер обмена', 'Failed to copy to clipboard'), 'error');
    }
  };

  const pushQueueToPhone = async () => {
    setBusy(true);
    try {
      const s = controller.state;
      const queue = s.queue.map((e) => e.trackId);
      const trackId = s.queue[s.index]?.trackId;
      if (!trackId) {
        toast(tr('Очередь пуста — нечего отправлять', 'Queue is empty — nothing to send'), 'info');
        return;
      }
      const track = useApp.getState().tracks.get(trackId);
      markHandoffPushed();
      await api.handoffPush({
        queueTrackIds: queue,
        queueIndex: s.index,
        positionSec: s.position,
        playing: s.status === 'playing' || s.status === 'buffering',
        trackId,
        title: track?.title,
        artist: track?.artist,
        deviceName: info?.deviceName,
        updatedAt: Date.now(),
      });
      const current = controller.state;
      if (current.queue[current.index]?.trackId === trackId && (s.status === 'playing' || s.status === 'buffering')) controller.pause();
      toast(tr('Очередь отправлена для продолжения на телефоне', 'Queue sent to continue on phone'), 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const pullSession = async () => {
    setBusy(true);
    try {
      const { snapshot } = await api.handoffGet();
      const applied = await applyHandoff(snapshot);
      toast(applied ? tr('Сессия перенесена на это устройство', 'Session transferred to this device') : tr('Активной сессии на других устройствах нет', 'No active session on other devices'), applied ? 'success' : 'info');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group title={tr('Wi-Fi синхронизация и Handoff (LAN)', 'Wi-Fi Sync & Handoff (LAN)')} footer={tr('Отсканируйте QR-код телефоном в той же Wi-Fi сети, чтобы управлять плеером или забрать очередь.', 'Scan the QR code with your phone on the same Wi-Fi network to control playback or pick up the queue.')}>
      {desktop && (
        <Row title={tr('Доступ по Wi-Fi', 'Wi-Fi access')} desc={tr('Подключение действует до закрытия MORA или выключения доступа.', 'Connection stays active until MORA closes or access is turned off.')}>
          <Switch checked={!!info} disabled={busy} onChange={(enabled) => void setLanEnabled(enabled)} label={tr('Доступ по Wi-Fi', 'Wi-Fi access')} />
        </Row>
      )}
      {info ? (
        <>
          <div className="lan-sync-body">
            {qr && (
              <div className="lan-qr-box" aria-label={tr('QR-код для подключения по Wi-Fi', 'QR code for Wi-Fi connection')}>
                <svg
                  width={132}
                  height={132}
                  viewBox={`0 0 ${qr.size + 8} ${qr.size + 8}`}
                  shapeRendering="crispEdges"
                  role="img"
                  aria-label={tr('QR-код подключения к MORA', 'MORA connection QR code')}
                >
                  <rect width="100%" height="100%" fill="#ffffff" />
                  <path d={qrSvgPath(qr, 4)} fill="#102018" />
                </svg>
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
              <div className="small" style={{ fontWeight: 600 }}>
                <Broadcast size={16} style={{ verticalAlign: 'middle', marginRight: 6, color: 'var(--accent-soft)' }} />
                {info.deviceName || tr('MORA Сервер', 'MORA Server')}
              </div>
              <div className="caption muted pref-path">
                {baseUrl ? <>{tr('Адрес:', 'Address:')} <strong>{baseUrl}</strong></> : tr('Подключите ПК к локальной сети.', 'Connect this PC to a local network.')}
              </div>
              {info.hosts.length > 1 && (
                <select aria-label={tr('Адрес ПК в локальной сети', 'Local network PC address')} value={primaryHost} onChange={(e) => setSelectedHost(e.target.value)}>
                  {info.hosts.map(host => <option key={host} value={host}>{host}</option>)}
                </select>
              )}
              <div className="caption muted pref-path">
                {tr('Токен:', 'Token:')} <code>{info.token}</code>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
                <button type="button" className="btn btn-secondary btn-sm" disabled={!pairingUrl} onClick={() => void copyText(pairingUrl, tr('Адрес', 'Address'))}>
                  <Copy size={15} /> {tr('Копировать ссылку', 'Copy link')}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyText(info.token, tr('Токен', 'Token'))}>
                  <Copy size={15} /> {tr('Копировать токен', 'Copy token')}
                </button>
              </div>
            </div>
          </div>
          <Row wide title={tr('Передача воспроизведения (Handoff)', 'Playback handoff')} desc={tr('Мгновенно перенесите текущую очередь и позицию трека между устройствами.', 'Instantly move the current queue and playback position between devices.')}>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void pushQueueToPhone()}>
              {tr('Отправить очередь на телефон', 'Send queue to phone')}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void pullSession()}>
              {tr('Забрать сессию', 'Pull session')}
            </button>
          </Row>
        </>
      ) : (
        <Row title={tr('Локальная сеть', 'Local network')} desc={tr('Данные о LAN-подключении недоступны.', 'LAN connection details are unavailable.')}>
          <span className="tag">{tr('Офлайн', 'Offline')}</span>
        </Row>
      )}
    </Group>
  );
}

const mb = (bytes: number, unit = 'МБ') => `${(bytes / 1024 / 1024).toFixed(0)} ${unit}`;

const AUDIO_QUALITIES = [
  { mode: 'economy', title: 'Экономия трафика', enTitle: 'Data saver', description: 'Сниженный битрейт для новых загрузок из всех онлайн-источников.', enDescription: 'Lower bitrate for new downloads from all online sources.' },
  { mode: 'high', title: 'Хорошее', enTitle: 'High quality', description: 'Максимальный доступный битрейт для всех онлайн-источников.', enDescription: 'Highest available bitrate across all online sources.' },
  { mode: 'lossless', title: 'Lossless', enTitle: 'Lossless', description: 'Максимальное качество всех источников и вывод до 24 бит / 192 кГц для файлов без потерь.', enDescription: 'Highest quality across all sources plus up to 24-bit / 192 kHz output for lossless files.' },
] as const;

function AudioQuality() {
  const { tr, language } = useT();
  const [output, setOutput] = useState<{ mode: DesktopAudioQuality; sampleRate: number | null }>();
  const [busy, setBusy] = useState(false);
  const status = useApp(state => state.player.status);
  const toast = useApp(state => state.toast);
  useEffect(() => {
    let active = true;
    if (!busy) void desktop?.audioQuality?.().then(value => { if (active) setOutput(value); }).catch(() => {});
    return () => { active = false; };
  }, [status, busy]);
  const change = async (mode: DesktopAudioQuality) => {
    setBusy(true);
    try { setOutput(await desktop!.audioQuality!(mode)); }
    catch (error) { toast((error as Error).message, 'error'); }
    finally { setBusy(false); }
  };
  const rate = output?.sampleRate ? `${(output.sampleRate / 1000).toLocaleString(language === 'en' ? 'en-US' : 'ru-RU')} ${tr('кГц', 'kHz')}` : null;
  return <Row title={tr('Качество звука', 'Audio quality')} wide desc={rate ? tr(`Текущий вывод Windows · ${rate}`, `Current Windows output · ${rate}`) : tr('Частота появится при воспроизведении.', 'Sample rate will appear during playback.')}>
    <fieldset className="audio-quality-options" aria-label={tr('Качество звука', 'Audio quality')} disabled={busy || !output}>
      {AUDIO_QUALITIES.map(({ mode, title, enTitle, description, enDescription }) => <label key={mode}>
        <input type="radio" name="audio-quality" checked={output?.mode === mode} onChange={() => void change(mode)} />
        <span><strong>{tr(title, enTitle)}</strong><small>{tr(description, enDescription)}</small></span>
      </label>)}
    </fieldset>
  </Row>;
}

export type SettingsTab = 'general' | 'automix' | 'integrations';
type GeneralSection = 'playback' | 'appearance' | 'library' | 'app' | 'system';
type MixSection = 'transitions' | 'styles' | 'techniques' | 'limits';
type IntegrationsSection = 'scrobble' | 'discord' | 'mcp' | 'lan' | 'room';

export function SettingsPage({ tab = 'general' }: { tab?: SettingsTab }) {
  const { t, tr, language } = useT();
  const s = useApp((st) => st.settings);
  const save = useApp((st) => st.saveSettings);
  const toast = useApp((st) => st.toast);
  const [section, setSection] = useState<GeneralSection>('playback');
  const appearanceOpen = tab === 'general' && section === 'appearance';
  const [mixSection, setMixSection] = useState<MixSection>('transitions');
  const [integrationSection, setIntegrationSection] = useState<IntegrationsSection>('scrobble');
  const player = useApp(useShallow((st) => ({
    plan: st.player.transition?.plan ?? st.player.nextPlan,
    active: st.player.transition?.active,
  })));
  const [health, setHealth] = useState<Awaited<ReturnType<typeof api.health>> | null>(null);
  const [healthOffline, setHealthOffline] = useState(false);
  const [djStyles, setDjStyles] = useState<DjStyleInfo[]>(() =>
    Object.entries(DJ_LAB_STYLE_LABEL).map(([id, name]) => ({ id, category: 'club', name, description: name })),
  );
  const [djProfiles, setDjProfiles] = useState<DjProfileInfo[]>(DEFAULT_DJ_PROFILES);
  // Vocal separation needs a configured local model; the iPhone and desktop apps ship none.
  const vocalModel = !mobileApp && !!health?.stems?.available;
  const [confirm, setConfirm] = useState(false);
  const mix = tab === 'automix';
  const integrations = tab === 'integrations';
  useEffect(() => {
    if (!mix) return;
    void api.djStyles()
      .then((res) => {
        if (res.styles?.length) setDjStyles(res.styles);
        if (res.profiles?.length) setDjProfiles(res.profiles);
      })
      .catch(() => {});
  }, [mix]);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      let busy = false;
      try {
        const next = await api.health();
        if (!alive) return;
        setHealth(next); setHealthOffline(false);
        busy = !!next.stems?.running.length || !!next.stems?.queued || next.stems?.gpu?.status === 'downloading' || next.stems?.gpu?.status === 'installing';
      } catch { if (alive) setHealthOffline(true); }
      if (alive) timer = setTimeout(() => void refresh(), busy ? 3000 : 10000);
    };
    void refresh();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, []);
  if (!s) return <div className="main-inner" />;
  const a = s.automix;
  const set = (patch: Partial<typeof a>) => void save({ automix: { ...a, ...patch } });
  const off = !a.enabled;
  const crossfade = a.crossfadeEnabled !== false;
  const disabledSet = new Set(a.disabledDjStyles ?? []);
  const toggleDjStyle = (styleId: string) => {
    const next = new Set(disabledSet);
    if (next.has(styleId)) next.delete(styleId);
    else next.add(styleId);
    set({ disabledDjStyles: [...next] });
  };
  const currentTheme: UiTheme = s.ui.theme === 'amoled' || s.ui.theme === 'dynamic' || s.ui.theme === 'light' ? s.ui.theme : 'dark';
  const categories: { id: GeneralSection; label: string; Icon: typeof SpeakerHigh }[] = [
    { id: 'playback', label: t('settings.cat.playback'), Icon: SpeakerHigh },
    { id: 'appearance', label: t('settings.cat.appearance'), Icon: Palette },
    { id: 'library', label: t('settings.cat.library'), Icon: Books },
    ...(desktop ? [{ id: 'app' as const, label: t('settings.cat.app'), Icon: Desktop }] : []),
    { id: 'system', label: t('settings.cat.system'), Icon: Keyboard },
  ];
  const mixCategories: { id: MixSection; label: string; Icon: typeof SpeakerHigh }[] = [
    { id: 'transitions', label: tr('Переходы', 'Transitions'), Icon: Waveform },
    { id: 'styles', label: tr('Стили и жанры', 'Styles & genres'), Icon: SlidersHorizontal },
    { id: 'techniques', label: tr('DJ-приёмы', 'DJ techniques'), Icon: Sparkle },
    { id: 'limits', label: tr('Пределы', 'Limits'), Icon: Gauge },
  ];
  const integrationCategories: { id: IntegrationsSection; label: string; Icon: typeof SpeakerHigh }[] = [
    { id: 'scrobble', label: tr('Скробблинг', 'Scrobbling'), Icon: VinylRecord },
    { id: 'discord', label: 'Discord', Icon: DiscordLogo },
    { id: 'mcp', label: tr('MCP-сервер', 'MCP Server'), Icon: Plugs },
    { id: 'lan', label: tr('Wi-Fi и Handoff', 'Wi-Fi & Handoff'), Icon: Broadcast },
    { id: 'room', label: tr('Совместная комната', 'Listen Together'), Icon: UsersThree },
  ];
  const title = mix ? 'AutoMix' : integrations ? t('settings.tabs.integrations') : t('nav.settings');
  const intro = mix
    ? tr('Переходы между треками, DJ-приёмы и обычный кроссфейд.', 'Track transitions, DJ techniques, and standard crossfade.')
    : integrations
      ? tr('Скробблинг, MCP-сервер для AI-ассистентов, Discord и передача очереди по локальной сети.', 'Scrobbling, MCP server for AI assistants, Discord, and local network queue handoff.')
      : tr('Воспроизведение, оформление, медиатека и параметры приложения.', 'Playback, appearance, library, and app preferences.');
  return (
    <div className="main-inner prefs-page">
      <h1 className="page-title">{title}</h1>
      <p className="page-intro">{intro}</p>
      <div className="prefs-split">
        <nav className="prefs-nav" aria-label={t('settings.tabs.label')}>
          {tab === 'general' && categories.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              className="prefs-nav-item"
              aria-current={section === id ? 'true' : undefined}
              onClick={() => setSection(id)}
            >
              <Icon size={18} aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
          {mix && mixCategories.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              className="prefs-nav-item"
              aria-current={mixSection === id ? 'true' : undefined}
              onClick={() => setMixSection(id)}
            >
              <Icon size={18} aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
          {integrations && integrationCategories.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              className="prefs-nav-item"
              aria-current={integrationSection === id ? 'true' : undefined}
              onClick={() => setIntegrationSection(id)}
            >
              <Icon size={18} aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        <div className={mix ? 'prefs-main prefs-main-mix' : 'prefs-main'}>
          <div className="prefs">
            {mix && mixSection === 'transitions' && <Group title={tr('Переходы', 'Transitions')} id="mix-transitions">
          <Row title="AutoMix" desc={tr('Плавные музыкальные переходы между треками.', 'Seamless musical transitions between tracks.')}>
            <Switch checked={a.enabled} onChange={(v) => set({ enabled: v })} label="AutoMix" />
          </Row>
          <Row title={tr('Кроссфейд без AutoMix', 'Crossfade without AutoMix')} desc={tr('Смешивать конец текущего и начало следующего трека, когда AutoMix выключен.', 'Blend the end of the current track and the start of the next when AutoMix is off.')}>
            <Switch checked={crossfade} onChange={(v) => set({ crossfadeEnabled: v })} label={tr('Кроссфейд без AutoMix', 'Crossfade without AutoMix')} />
          </Row>
          <Row wide title={tr('Длительность кроссфейда', 'Crossfade duration')} desc={tr('Используется для обычного кроссфейда и простого перехода, пока AutoMix ждёт анализ.', 'Used for standard crossfade and fallback transitions while AutoMix waits for analysis.')}>
            <Slider label={tr('Длительность кроссфейда', 'Crossfade duration')} value={a.fallbackSeconds} min={1} max={12} step={1} disabled={off && !crossfade} onChange={(v) => set({ fallbackSeconds: v })} format={(v) => `${v} ${tr('с', 's')}`} />
          </Row>
          <Row title={tr('Альбомы без наложения', 'Keep album order gapless')} desc={tr('Соседние треки одного альбома играют подряд, как задумал автор.', 'Adjacent tracks from the same album play straight through as intended.')}>
            <Switch checked={a.respectAlbums} onChange={(v) => set({ respectAlbums: v })} label={tr('Альбомы без наложения', 'Keep album order gapless')} />
          </Row>
          <Row title={tr('Сводить по кнопке «Следующий»', 'Mix on Next button')} desc={tr('Первое нажатие — короткий переход, второе переключает сразу.', 'First press runs a quick transition; a second press skips immediately.')}>
            <Switch checked={a.mixOnNext ?? true} disabled={off} onChange={(v) => set({ mixOnNext: v })} label={tr('Сводить по кнопке «Следующий»', 'Mix on Next button')} />
          </Row>
          <Row wide title={tr('Профиль диджея', 'DJ profile')} desc={tr('Определяет смелость подбора стилей и эффектов в DJ-лаборатории.', 'Controls how bold the DJ Lab is when choosing styles and effects.')}>
            <div className="dj-profile-grid" role="group" aria-label={tr('Профиль диджея', 'DJ profile')}>
              {djProfiles.map((prof) => {
                const profileEn: Record<string, [string, string]> = {
                  chill: ['Background', 'Soft long transitions without sharp effects.'],
                  balanced: ['Balanced', 'Natural mix matching track tempo and mood.'],
                  club: ['Club', 'Tight beatmatch, filters, loops, and drop transitions.'],
                  chaos: ['Chaos', 'Bold experiments, backspins, and unexpected techniques.'],
                };
                const enPair = profileEn[prof.id];
                return (
                  <button
                    key={prof.id}
                    type="button"
                    className="dj-profile-btn"
                    disabled={off}
                    aria-pressed={(a.djProfile ?? 'balanced') === prof.id}
                    onClick={() => set({ djProfile: prof.id })}
                  >
                    <strong>{enPair ? tr(prof.name, enPair[0]) : prof.name}</strong>
                    <span>{enPair ? tr(prof.description, enPair[1]) : prof.description}</span>
                  </button>
                );
              })}
            </div>
          </Row>
          <Row wide title={tr('Характер переходов', 'Transition character')} desc={tr('В режиме «Авто» способ и длина зависят от музыки.', 'In Auto mode, style and length adapt to the music.')}>
            <select className="select" aria-label={tr('Характер переходов', 'Transition character')} value={a.style} onChange={(e) => set({ style: e.target.value as typeof a.style })} disabled={off}>
              <option value="auto">{tr('Авто · рекомендуется', 'Auto · recommended')}</option>
              <option value="smooth">{tr('Длинные и плавные', 'Long & smooth')}</option>
              <option value="tight">{tr('Короткие, по фразе', 'Short & phrase-tight')}</option>
            </select>
          </Row>
          <Row wide title={tr('Начало следующего трека', 'Next track entry')} desc={tr('«Умный вход» может пропустить часть вступления ради лучшего перехода.', 'Smart entry may skip part of the intro for a tighter transition.')}>
            <select className="select" aria-label={tr('Начало следующего трека', 'Next track entry')} value={a.entryMode ?? 'smart'} disabled={off} onChange={(e) => set({ entryMode: e.target.value as 'smart' | 'preserve' })}>
              <option value="smart">{tr('Умный вход', 'Smart entry')}</option>
              <option value="preserve">{tr('Сохранять начало', 'Keep intro')}</option>
            </select>
          </Row>
        </Group>}

        {mix && mixSection === 'styles' && (
          <>
            <Group title={tr('Разрешённые DJ-стили', 'Allowed DJ styles')} id="mix-styles">
              <div className="dj-styles-panel">
                <div className="dj-styles-panel-head">
                  <span className="caption muted">{tr('Отключите приёмы, которые не хотите слышать в автоматических переходах.', 'Disable transitions you do not want to hear in automatic mixes.')}</span>
                  <div className="dj-styles-panel-meta">
                    <span className="caption muted tnum">
                      {djStyles.length - disabledSet.size} {tr('из', 'of')} {djStyles.length}
                    </span>
                    {disabledSet.size > 0 && (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => set({ disabledDjStyles: [] })}>
                        {tr('Включить все', 'Enable all')}
                      </button>
                    )}
                  </div>
                </div>
                <div className="dj-styles-grid">
                  {djStyles.map((st) => {
                    const enabledStyle = !disabledSet.has(st.id);
                    return (
                      <div key={st.id} className={`dj-style-card ${enabledStyle ? '' : 'is-disabled'}`}>
                        <div style={{ minWidth: 0 }}>
                          <div className="small" style={{ fontWeight: 600 }}>{st.name}</div>
                          <div className="caption muted" style={{ marginTop: 2 }}>{st.description}</div>
                        </div>
                        <Switch checked={enabledStyle} disabled={off} onChange={() => toggleDjStyle(st.id)} label={st.name} />
                      </div>
                    );
                  })}
                </div>
              </div>
            </Group>
            <Group title={tr('Правила по жанрам', 'Genre rules')} id="mix-genres">
              <DjGenreRules styles={djStyles} rules={a.djGenreRules} disabledStyles={disabledSet} disabled={off} onChange={(rules) => set({ djGenreRules: rules })} />
            </Group>
          </>
        )}

        {tab === 'general' && section === 'playback' && (
          <Group title={tr('Воспроизведение', 'Playback')} id="prefs-playback">
            {desktop?.audioQuality && <AudioQuality />}
            <Row title={tr('Продолжать радио после конца очереди', 'Continue radio after queue ends')} desc={tr('Когда альбом или плейлист доиграл, дальше без паузы звучит похожая музыка по мотивам последних дослушанных треков. Без сети — «Моя волна» из медиатеки. Не включается при повторе.', 'When an album or playlist ends, similar music continues seamlessly based on recently finished tracks. Offline uses My Wave from your library. Disabled when repeat is active.')}>
              <Switch checked={s.wave.continueRadio !== false} onChange={(v) => void save({ wave: { ...s.wave, continueRadio: v } })} label={tr('Продолжать радио после конца очереди', 'Continue radio after queue ends')} />
            </Row>
            <Row wide title={tr('Выравнивание громкости', 'Loudness normalization')} desc={tr('Треки звучат одинаково громко, без перегрузки.', 'Keeps playback at a consistent volume without clipping.')}>
              <select
                className="select"
                aria-label={tr('Выравнивание громкости', 'Loudness normalization')}
                value={a.loudnessTarget === null ? 'off' : String(a.loudnessTarget)}
                onChange={(e) => set({ loudnessTarget: e.target.value === 'off' ? null : Number(e.target.value) })}
              >
                <option value="off">{tr('Выключено', 'Off')}</option>
                <option value="-14">{tr('Громче (−14 LUFS)', 'Louder (−14 LUFS)')}</option>
                <option value="-16">{tr('Обычно (−16 LUFS) · рекомендуется', 'Balanced (−16 LUFS) · recommended')}</option>
                <option value="-18">{tr('Тише, больше запаса (−18 LUFS)', 'Quieter, more headroom (−18 LUFS)')}</option>
              </select>
            </Row>
          </Group>
        )}

        {tab === 'general' && section === 'library' && (
          <>
            <Group title={tr('Офлайн', 'Offline')} id="prefs-offline">
              <Row title={tr('Скачивать лайкнутые треки', 'Download liked tracks')} desc={tr('Треки из YouTube, SoundCloud и Яндекс Музыки с отметкой «Нравится» сохраняются на устройство. Снятие отметки скачанное не удаляет.', 'Liked tracks from YouTube, SoundCloud, and Yandex Music are saved offline automatically. Unliking does not remove downloaded files.')}>
                <Switch checked={!!s.downloads?.autoLiked} onChange={(v) => void save({ downloads: { ...(s.downloads ?? { autoLiked: false }), autoLiked: v } })} label={tr('Скачивать лайкнутые треки', 'Download liked tracks')} />
              </Row>
              <Row wide title={tr('Сохранять последних лайков', 'Keep recent likes')} desc={tr('Сколько свежих понравившихся треков держать офлайн.', 'How many recently liked tracks to keep offline.')}>
                <Slider
                  label={tr('Сохранять последних лайков', 'Keep recent likes')}
                  value={s.downloads?.keepLikes ?? 50}
                  min={0}
                  max={200}
                  step={5}
                  onChange={(v) => void save({ downloads: { ...(s.downloads ?? { autoLiked: false }), keepLikes: v } })}
                  format={(v) => `${v} ${tr('треков', 'tracks')}`}
                />
              </Row>
              <Row wide title={tr('Размер офлайн-кэша', 'Offline cache size')} desc={tr('Предел места под сохранённые треки.', 'Storage limit for saved tracks.')}>
                <Slider
                  label={tr('Размер офлайн-кэша', 'Offline cache size')}
                  value={s.downloads?.maxCacheGb ?? 4}
                  min={0.5}
                  max={32}
                  step={0.5}
                  onChange={(v) => void save({ downloads: { ...(s.downloads ?? { autoLiked: false }), maxCacheGb: v } })}
                  format={(v) => language === 'en' ? `${v.toFixed(1)} GB` : `${v.toFixed(1).replace('.', ',')} ГБ`}
                />
              </Row>
            </Group>

            {desktop && <DiskManagement />}
            <WatchFoldersGroup />

            <Group title={tr('Медиатека', 'Library')} id="prefs-library">
              <Row title={tr('Проверить файлы', 'Verify files')} desc={tr('Найти треки, файлы которых перемещены или удалены.', 'Find tracks whose audio files were moved or deleted.')}>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={async () => {
                    const r = await api.verify();
                    await useApp.getState().loadLibrary();
                    toast(r.missing ? tr(`Не найдено файлов: ${r.missing}`, `Missing files: ${r.missing}`) : tr('Все файлы на месте', 'All files are present'), r.missing ? 'error' : 'success');
                  }}
                >
                  {tr('Проверить', 'Verify')}
                </button>
              </Row>
            </Group>
            <PlaylistBackup />
          </>
        )}

        {mix && mixSection === 'techniques' && <Group title={tr('DJ-приёмы', 'DJ techniques')} id="mix-techniques" footer={off ? tr('Включите AutoMix, чтобы использовать DJ-приёмы.', 'Enable AutoMix to use DJ techniques.') : undefined}>
          <Row title={tr('Обмен басом', 'Bass swap')} desc={tr('Бас двух треков не звучит одновременно, середина приглушается при конфликте мелодий.', 'Prevents two basslines from clashing and dips mids when melodies compete.')}>
            <Switch checked={a.eqHandoff} disabled={off} onChange={(v) => set({ eqHandoff: v })} label={tr('Обмен басом и EQ', 'Bass swap and EQ')} />
          </Row>
          {vocalModel && <Row title={tr('Передача вокала', 'Vocal handoff')} desc={tr('Вокал меняется отдельно от инструментала. Партии готовятся заранее на этом компьютере.', 'Transitions vocals separately from instrumentals. Stems are prepared locally on this PC.')}>
            <Switch checked={a.stemMixing ?? true} disabled={off} onChange={(v) => set({ stemMixing: v })} label={tr('DJ-передача вокала', 'DJ vocal handoff')} />
          </Row>}
          <Row title={tr('DJ-подводки', 'DJ phrasing FX')} desc={tr('Фильтр, передача баса на сильной доле и короткое эхо — только там, где не режут вокальную фразу.', 'Filter sweeps, downbeat bass swaps, and short echo throws placed clear of vocals.')}>
            <Switch checked={a.djPhrasing ?? true} disabled={off || !a.eqHandoff || a.stemMixing === false} onChange={(v) => set({ djPhrasing: v })} label={tr('DJ-подводки', 'DJ phrasing FX')} />
          </Row>
          <Row title={tr('Стабильный темп вокала', 'Master tempo on vocals')} desc={tr('При небольшой разнице темпа подстраивается следующий трек, а не текущий голос.', 'Adjusts the incoming track on small tempo gaps rather than shifting the active vocal.')}>
            <Switch checked={a.masterTempo ?? true} disabled={off || a.stemMixing === false} onChange={(v) => set({ masterTempo: v })} label={tr('Стабильный темп вокала', 'Master tempo on vocals')} />
          </Row>
          <Row title={tr('Инструментальные петли', 'Instrumental loops')} desc={tr('Затухающий финал поддерживается повтором подходящего такта без вокала.', 'Supports fading outros by looping a clean vocal-free bar.')}>
            <Switch checked={a.loopBridges ?? true} disabled={off || !a.eqHandoff || a.stemMixing === false} onChange={(v) => set({ loopBridges: v })} label={tr('Инструментальные петли', 'Instrumental loops')} />
          </Row>
          {vocalModel && (a.stemMixing ?? true) && <VocalPreparation stems={health?.stems} offline={healthOffline} loading={!health} onChange={() => void api.health().then(setHealth, () => {})} />}
        </Group>}

        {appearanceOpen && (
          <Group title={tr('Оформление', 'Appearance')} id="prefs-appearance">
            <Row title={t('language.label')} desc={language === 'en' ? 'Interface language (Russian / English).' : 'Язык интерфейса (Русский / English).'}>
              <LanguageSwitch />
            </Row>
            <div className="theme-swatches" role="group" aria-label={tr('Тема оформления', 'Theme')}>
              {THEME_OPTIONS.map((th) => {
                const themeEn: Record<UiTheme, [string, string]> = {
                  dark: ['Dark', 'Classic dark'],
                  amoled: ['AMOLED Black', 'Pure black background'],
                  dynamic: ['Dynamic Cover', 'Palette of current track'],
                  light: ['Light', 'Daytime mode'],
                };
                const [enLabel, enDesc] = themeEn[th.id];
                return (
                  <button
                    key={th.id}
                    type="button"
                    className="theme-swatch-card"
                    aria-pressed={currentTheme === th.id}
                    onClick={() => void save({ ui: { ...s.ui, theme: th.id } })}
                  >
                    <div className="theme-swatch-preview" style={{ background: th.bg }}>
                      <i style={{ background: th.card }} />
                      <i style={{ background: th.accent }} />
                    </div>
                    <strong className="small">{tr(th.label, enLabel)}</strong>
                    <span className="caption dim">{tr(th.desc, enDesc)}</span>
                  </button>
                );
              })}
            </div>
            <Row title={tr('Своё оформление', 'Custom theme')} desc={tr('Шрифты, скругления, блоки главной, Моей волны и плеера, боковое меню, свой CSS или JSON.', 'Fonts, corner radius, blocks on Home, My Wave and the player, sidebar, custom CSS or JSON.')}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={openAppearanceEditor}>{tr('Настроить', 'Customize')}</button>
            </Row>
            <Row wide title={tr('Анимации', 'Motion')} desc={tr('«Минимум движения» заменяет визуализации статичным оформлением.', 'Reduced motion replaces live visualizers with static surfaces.')}>
              <select className="select" aria-label={tr('Анимации', 'Motion')} value={s.ui.motion ?? 'system'} onChange={(e) => void save({ ui: { ...s.ui, motion: e.target.value as 'system' | 'full' | 'reduced' } })}>
                <option value="system">{tr('Как в системе', 'Follow system')}</option><option value="full">{tr('Полные анимации', 'Full motion')}</option><option value="reduced">{tr('Минимум движения', 'Reduced motion')}</option>
              </select>
            </Row>
            {desktop && <SplashRow />}
            <Row wide title={tr('Графика волны', 'Wave graphics')} desc={tr('Совместимый режим помогает на старых видеокартах.', 'Compatibility mode helps on older GPUs.')}>
              <select className="select" aria-label={tr('Графика волны', 'Wave graphics')} value={s.ui.graphics ?? 'auto'} onChange={(e) => void save({ ui: { ...s.ui, graphics: e.target.value as 'auto' | 'canvas' } })}>
                <option value="auto">{tr('Автоматически', 'Automatic')}</option><option value="canvas">{tr('Совместимый режим', 'Compatibility mode')}</option>
              </select>
            </Row>
          </Group>
        )}
        {appearanceOpen && (
          <Group title={tr('Списки треков', 'Track lists')} id="prefs-track-lists">
            <Row title={tr('Компактные строки', 'Compact rows')}>
              <Switch label={tr('Компактные строки', 'Compact rows')} checked={s.ui.compactTrackRows === true} onChange={(v) => void save({ ui: { ...s.ui, compactTrackRows: v } })} />
            </Row>
            <Row title={tr('Обложки в списках', 'Artwork in lists')}>
              <Switch label={tr('Обложки в списках', 'Artwork in lists')} checked={s.ui.showTrackArtwork !== false} onChange={(v) => void save({ ui: { ...s.ui, showTrackArtwork: v } })} />
            </Row>
            <Row title={tr('Длительность треков', 'Track duration')}>
              <Switch label={tr('Длительность треков', 'Track duration')} checked={s.ui.showTrackDuration !== false} onChange={(v) => void save({ ui: { ...s.ui, showTrackDuration: v } })} />
            </Row>
          </Group>
        )}

        {tab === 'general' && section === 'app' && desktop && <>
          <DesktopSettings />
          <Group title={tr('Знакомство с MORA', 'Getting started with MORA')}>
            <Row title={tr('Обучение', 'Setup guide')} desc={tr('Подключение источника, AutoMix и первые лайки.', 'Connect a source, explore AutoMix, and pick your first favorites.')}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => window.dispatchEvent(new Event(OPEN_DESKTOP_ONBOARDING))}>{tr('Открыть обучение', 'Open setup guide')}</button>
            </Row>
          </Group>
        </>}

        {tab === 'general' && section === 'system' && (
          <>
            {!mobileApp && <Hotkeys />}
            {health && <Group title={tr('Служебные сведения', 'System diagnostics')} id="prefs-advanced">
              <Row title={tr('Декодер', 'Decoder')} desc={health.decoder ? tr(`${health.decoder} (Rust). Для AAC и M4A — ${health.ffmpeg ?? 'ffmpeg не найден'}`, `${health.decoder} (Rust). For AAC & M4A — ${health.ffmpeg ?? 'ffmpeg not found'}`) : health.ffmpeg ?? tr('ffmpeg не найден: установите его или укажите FFMPEG_PATH в .env', 'ffmpeg not found: install it or set FFMPEG_PATH in .env')}>
                <span className={`tag ${health.ffmpeg ? 'ok' : 'warn'}`}>{health.ffmpeg ? tr('Готов', 'Ready') : tr('Нет', 'Missing')}</span>
              </Row>
              <Row title={tr('Анализ звука', 'Audio analysis')} desc={tr(`Анализатор ${health.analyzer}, планировщик ${health.planner}, потоков ${health.analysis.workers}.`, `Analyzer ${health.analyzer}, planner ${health.planner}, workers ${health.analysis.workers}.`)}>
                <span className="small tnum muted">{tr(`в работе ${health.analysis.running} · в очереди ${health.analysis.queued}`, `running ${health.analysis.running} · queued ${health.analysis.queued}`)}</span>
              </Row>
              <Row title={tr('Звук для переходов (PCM)', 'Transition audio (PCM)')} desc={tr(`${mb(health.pcmCacheBytes)} в общем кэше${health.pcmCacheProtectedBytes ? `, сейчас используется ${mb(health.pcmCacheProtectedBytes)}` : ''}. Старое удаляется само; текущий и следующий трек сохраняются.`, `${mb(health.pcmCacheBytes, 'MB')} in shared cache${health.pcmCacheProtectedBytes ? `, ${mb(health.pcmCacheProtectedBytes, 'MB')} active now` : ''}. Old entries expire automatically; current and next tracks are kept.`)}>
                <button className="btn btn-ghost btn-sm" onClick={() => setConfirm(true)}>{tr('Очистить', 'Clear')}</button>
              </Row>
            </Group>}
          </>
        )}

        {integrations && integrationSection === 'scrobble' && (
          <Group title={tr('Скробблинг', 'Scrobbling')} id="prefs-scrobble" footer={tr('Секреты Last.fm и ListenBrainz хранятся зашифрованными и не возвращаются в интерфейс.', 'Last.fm and ListenBrainz secrets are stored encrypted and never returned to the UI.')}>
            <ScrobbleSettings />
          </Group>
        )}
        {integrations && integrationSection === 'discord' && (
          <>
            {desktop && <DiscordSettingsGroup />}
            <DiscordBotSettings />
          </>
        )}
        {integrations && integrationSection === 'mcp' && (
          <Group title={tr('MCP-сервер', 'MCP Server')} id="prefs-mcp">
            <McpSettings />
          </Group>
        )}
        {integrations && integrationSection === 'lan' && <LanSyncGroup />}
        {integrations && integrationSection === 'room' && <ListenRoomGroup />}

        {mix && mixSection === 'limits' && (
          <Group title={tr('Пределы переходов', 'Transition limits')} id="mix-limits" footer={tr('Это пределы: точные точки и длину AutoMix выбирает по анализу музыки.', 'These are upper bounds: AutoMix chooses exact points and durations from audio analysis.')}>
            {(a.entryMode ?? 'smart') === 'smart' && <Row wide title={tr('Пропуск вступления', 'Intro skip')} desc={tr('Насколько глубоко можно войти в следующий трек.', 'How deep into the next track playback may enter.')}>
              <Slider label={tr('Максимальный пропуск вступления', 'Maximum intro skip')} value={a.maxEntrySkipSeconds ?? 45} min={0} max={75} step={1} disabled={off} onChange={(v) => set({ maxEntrySkipSeconds: v })} format={(v) => `${v} ${tr('с', 's')}`} />
            </Row>}
            <Row wide title={tr('Изменение темпа', 'Tempo stretch')} desc={tr('Предел для каждого трека, высота тона сохраняется.', 'Limit per track; vocal pitch is preserved.')}>
              <Slider label={tr('Максимальное изменение темпа трека', 'Maximum tempo stretch')} value={a.maxStretchPercent} min={0} max={16} step={0.5} disabled={off} onChange={(v) => set({ maxStretchPercent: v })} format={(v) => `${v.toFixed(1)} %`} />
            </Row>
            <Row wide title={tr('Длина перехода', 'Transition length')} desc={tr('Сколько максимум звучат два трека вместе.', 'Maximum duration two tracks overlap.')}>
              <Slider label={tr('Максимальная длина перехода', 'Maximum transition length')} value={a.maxBlendSeconds} min={8} max={48} step={1} disabled={off} onChange={(v) => set({ maxBlendSeconds: v })} format={(v) => `${v} ${tr('с', 's')}`} />
            </Row>
          </Group>
        )}
          </div>
          {mix && <aside className="settings-context">
            {player.plan ? <TransitionSummary plan={player.plan} active={player.active} details /> : <div className="mix-explainer"><Waveform size={26} aria-hidden="true" /><h2>{tr('Переход начинается с музыки', 'Transitions start with the music')}</h2><p>{tr('AutoMix ищет подходящий участок следующего трека и может начать с него, пропустив часть вступления.', 'AutoMix finds the right section in the next track and can enter there, skipping part of the intro.')}</p><p>{tr('Включите несколько треков — здесь появятся реальные точки входа и выхода.', 'Play a few tracks to see real entry and exit cue points here.')}</p></div>}
            <a className="context-link" href="#/diagnostics"><ChartLine size={17} aria-hidden="true" /> {tr('Посмотреть, как сводятся треки', 'Inspect how tracks are mixed')}</a>
          </aside>}
        </div>
      </div>
      {confirm && (
        <ConfirmModal
          title={tr('Очистить кэш звука?', 'Clear audio cache?')}
          text={tr('Декодированный звук и сохранённые планы переходов будут удалены и созданы заново при воспроизведении. Медиатека, анализ и история не затрагиваются.', 'Decoded audio and saved transition plans will be removed and regenerated on playback. Library, analysis, and history are untouched.')}
          confirm={tr('Очистить', 'Clear')}
          onConfirm={async () => {
            await api.clearCache();
            setHealth(await api.health());
          }}
          onClose={() => setConfirm(false)}
        />
      )}
    </div>
  );
}

export function MorePage() {
  const { t, tr } = useT();
  const items = [
    { href: '#/wave', labelKey: 'more.wave', hintKey: 'more.waveHint', Icon: Waveform },
    { href: '#/stats', labelKey: 'more.stats', hintKey: 'more.statsHint', Icon: ChartBar },
    { href: '#/history', labelKey: 'more.history', hintKey: 'more.historyHint', Icon: ClockCounterClockwise },
    { href: '#/sources', labelKey: 'more.sources', hintKey: 'more.sourcesHint', Icon: Plugs },
    { href: '#/diagnostics', labelKey: 'more.diagnostics', hintKey: 'more.diagnosticsHint', Icon: ChartLine },
    { href: '#/settings', labelKey: 'more.settings', hintKey: 'more.settingsHint', Icon: GearSix },
  ] as const;
  const playlists = useApp((s) => s.playlists);
  return (
    <div className="main-inner">
      <h1 className="page-title">{t('more.title')}</h1>
      {phone && nativePlaybackControls()?.uiState && <button className="btn btn-secondary" style={{ marginBottom: 16 }} onClick={enableNativeUi}>{tr('Включить нативный интерфейс', 'Switch to native UI')}</button>}
      <div className="more-grid">
        {items.map(({ href, labelKey, hintKey, Icon }) => (
          <a key={href} href={href} className="more-tile">
            <span className="more-icon" aria-hidden="true"><Icon size={22} weight="duotone" /></span>
            <span className="more-label">{t(labelKey)}</span>
            <span className="more-hint">{t(hintKey)}</span>
          </a>
        ))}
      </div>
      {playlists.length > 0 && (
        <section className="section">
          <h2 className="section-title">{t('playlists.title')}</h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
            {playlists.map((p) => (
              <a key={p.id} href={`#/playlist/${p.id}`} className="side-item" style={{ padding: 12, color: 'var(--text)' }}>
                {p.name} <span className="meta" style={{ marginLeft: 'auto' }}>{p.count}</span>
              </a>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
