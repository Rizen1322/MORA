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
  DownloadSimple,
  FolderPlus,
  GearSix,
  Keyboard,
  Palette,
  Plugs,
  SpeakerHigh,
  Trash,
  Waveform,
} from '@phosphor-icons/react';
import { desktop } from '../lib/desktop.ts';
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
import { openAppearanceEditor } from '../components/PlayerCustomizerModal.tsx';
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
  const toast = useApp((st) => st.toast);
  const [ask, setAsk] = useState<'install' | 'remove' | null>(null);
  if (!gpu.gpu) return null;
  const busy = gpu.status === 'downloading' || gpu.status === 'installing';
  return <div className="vocal-gpu">
    <div className="vocal-preparation-heading">
      <strong>Ускорение на видеокарте</strong>
      <span className={`tag ${gpu.status === 'ready' ? gpu.fallback ? 'warn' : 'ok' : gpu.status === 'error' ? 'warn' : busy ? 'accent' : ''}`}>
        {gpu.status === 'ready' ? gpu.fallback ? 'CPU' : 'Включено' : gpu.status === 'downloading' ? `${Math.round((gpu.progress ?? 0) * 100)} %` : gpu.status === 'installing' ? 'Проверка' : gpu.status === 'error' ? 'Ошибка' : 'Выключено'}
      </span>
    </div>
    {gpu.status === 'ready' ? <p>{gpu.fallback ? `Видеокарта сейчас не работает, вокал готовится на процессоре: ${gpu.fallback}` : `Вокал готовится на ${gpu.gpu.name}, в 3–4 раза быстрее. Результат тот же, что на процессоре.`}</p>
      : busy ? <>
        <progress className="vocal-preparation-progress" max={1} value={gpu.status === 'downloading' ? gpu.progress ?? 0 : undefined} aria-label="Загрузка пакета для видеокарты" />
        <p>{gpu.status === 'downloading' ? `Скачиваем пакет CUDA: ${gb((gpu.progress ?? 0) * gpu.downloadBytes)} из ${gb(gpu.downloadBytes)}.` : 'Распаковываем и проверяем на видеокарте.'} Пока вокал готовится на процессоре.</p>
      </>
      : <p>{gpu.status === 'error' ? `Не удалось установить: ${gpu.error ?? 'неизвестная ошибка'}. ` : ''}{gpu.gpu.name} может готовить вокал в 3–4 раза быстрее. Для этого нужен пакет CUDA: загрузка {gb(gpu.downloadBytes)}, на диске около {gb(gpu.diskBytes)}.</p>}
    {!busy && <button type="button" className="btn btn-ghost" onClick={() => setAsk(gpu.status === 'ready' ? 'remove' : 'install')}>
      {gpu.status === 'ready' ? `Удалить пакет (${gb(gpu.diskBytes)})` : gpu.status === 'error' ? 'Повторить' : 'Скачать пакет CUDA'}
    </button>}
    {ask && <ConfirmModal
      title={ask === 'install' ? 'Скачать пакет для видеокарты?' : 'Удалить пакет для видеокарты?'}
      text={ask === 'install'
        ? `Будет загружено ${gb(gpu.downloadBytes)} с download.pytorch.org, на диске пакет займёт около ${gb(gpu.diskBytes)}. Если видеокарта не справится, вокал по-прежнему готовится на процессоре.`
        : `Освободится около ${gb(gpu.diskBytes)}. Вокал будет готовиться на процессоре, уже готовые партии сохранятся.`}
      confirm={ask === 'install' ? `Скачать ${gb(gpu.downloadBytes)}` : 'Удалить'}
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
  const job = stems?.running[0];
  const progress = typeof job?.progress === 'number' && Number.isFinite(job.progress) ? Math.max(0, Math.min(1, job.progress)) : undefined;
  const busy = !!job || !!stems?.queued;
  const unavailable = !stems?.available;
  const failed = !!stems?.errors && !busy;
  let title = 'Вокальные партии ещё не подготовлены';
  if (offline) title = 'Статус подготовки недоступен';
  else if (!stems) title = loading ? 'Проверяем подготовку вокала' : 'Подготовка вокала недоступна';
  else if (unavailable) title = stems.ready ? 'Готовые вокальные партии доступны' : 'Локальная модель недоступна';
  else if (busy) title = 'Готовим вокальные партии';
  else if (failed) title = stems.ready ? 'Часть вокальных партий подготовлена' : 'Не удалось подготовить вокал';
  else if (stems.ready) title = 'Вокальные партии подготовлены';
  return <div className="vocal-preparation">
    {stems?.runtime === 'bundled-cpu' && <p className="caption muted">Модель внутри приложения · обработка на этом компьютере · {stems.gpu?.status === 'ready' && !stems.gpu.fallback ? 'видеокарта' : 'CPU'}</p>}
    <div className="vocal-preparation-heading">
      <strong>{title}</strong>
      {stems && !offline && <span className={`tag ${unavailable || failed ? 'warn' : busy ? 'accent' : stems.ready ? 'ok' : ''}`}>{unavailable ? stems.ready ? 'Из кэша' : 'Недоступно' : busy ? progress === undefined ? 'В работе' : `${Math.round(progress * 100)} %` : failed ? stems.ready ? 'Частично' : 'Ошибка' : stems.ready ? 'Готово' : 'Ожидание'}</span>}
    </div>
    {offline ? <p>Проверьте соединение с приложением. Статус обновится автоматически.</p> : !stems ? <p>{loading ? 'Статус появится после ответа сервера.' : 'Сервер не сообщил статус локальной модели. Остальные способы AutoMix доступны.'}</p> : unavailable ? <p>{stems.ready ? `Подготовлено: ${stems.ready} ${plural(stems.ready, 'трек', 'трека', 'треков')}. Для подготовки новых партий нужна локальная модель разделения звука.` : 'Для отдельной передачи вокала нужна локальная модель разделения звука. Остальные способы AutoMix доступны.'}</p> : <>
      {busy && <progress className="vocal-preparation-progress" max={1} value={progress} aria-label="Подготовка вокальной партии" />}
      <p className="tnum">Подготовлено: {stems.ready} {plural(stems.ready, 'трек', 'трека', 'треков')}{stems.queued > 0 ? ` · в очереди ${stems.queued}` : ''}{stems.errors > 0 ? ` · не удалось подготовить ${stems.errors}` : ''}.</p>
      {busy && <p>Обработка идёт на этом компьютере. Первый запуск модели и подготовка новых треков занимают время; слушать музыку можно уже сейчас.</p>}
      {!busy && stems.ready === 0 && <p>{failed ? 'Для этих треков доступны остальные способы AutoMix. Новые треки будут подготовлены отдельно.' : 'Подготовка начинается для доступных локальных треков. Результат сохраняется для следующих переходов.'}</p>}
    </>}
    {stems?.gpu && !offline && <GpuAcceleration gpu={stems.gpu} onChange={onChange} />}
  </div>;
}

/** Discord Rich Presence integration (uses MORA's built-in Application ID). */
function DiscordSettingsGroup() {
  const s = useApp((st) => st.settings);
  const save = useApp((st) => st.saveSettings);
  const [discordStatus, setDiscordStatus] = useState<Awaited<ReturnType<typeof api.discordStatus>> | null>(null);
  const discordRpc = !!s?.desktop?.discordRpc;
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
        ? discordStatus?.error ?? (discordStatus?.state === 'connected' ? 'Discord подключён' : 'Подключение к Discord…')
        : 'Показывать текущий трек и статус AutoMix в профиле Discord.'}>
        <Switch
          checked={discordRpc}
          onChange={(v) => { setDiscordStatus(null); void save({ desktop: { ...(s?.desktop ?? {}), discordRpc: v } }); }}
          label="Discord Rich Presence"
        />
      </Row>
    </Group>
  );
}

/** Windows app options: tray behaviour, global hotkeys, library folder, updates and yt-dlp resolver. */
function DesktopSettings() {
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
      setResolverMessage(action === 'check' ? (next.latest === next.selected ? 'Установлена актуальная версия' : `Доступна версия ${next.latest}`) : 'Изменение сохранено. Оно включится при следующем запуске MORA.');
    } catch (e) { setResolverError((e as Error).message); }
    finally { setUpdating(false); }
  };
  useEffect(() => {
    void desktop!.getSettings().then(setInfo);
    void desktop!.resolverStatus().then(setResolver).catch(() => setResolverError('Не удалось проверить компонент источников'));
    return desktop!.onImport((p) => setProgress(p.total ? p.done / p.total : null));
  }, []);
  if (!info) return null;
  const globalHotkeys = s?.desktop?.globalHotkeys ?? true;
  return (
    <Group title="Приложение" footer={resolverError ? <span role="alert" className="error-text">{resolverError}</span> : resolverMessage ? <span role="status">{resolverMessage}</span> : undefined}>
      <Row title="Закрывать окно в трей" desc="Музыка играет и после закрытия окна. Выйти можно через значок в области уведомлений.">
        <Switch checked={info.closeToTray} onChange={(v) => void desktop!.setCloseToTray(v).then((r) => setInfo({ ...info, ...r }))} label="Закрывать окно в трей" />
      </Row>
      <Row title="Глобальные горячие клавиши" desc="Управление воспроизведением (Play/Pause, Next, Prev), когда окно MORA свёрнуто.">
        <Switch
          checked={globalHotkeys}
          onChange={(v) => {
            void save({ desktop: { ...(s?.desktop ?? {}), globalHotkeys: v } });
            void window.automixDesktop?.setGlobalHotkeys?.(v).catch(() => {});
          }}
          label="Глобальные горячие клавиши"
        />
      </Row>
      <Row title="Папка медиатеки" desc={<span className="pref-path">{info.dataDir}</span>}>
        <button className="btn btn-ghost btn-sm" onClick={() => void desktop!.openDataFolder()}>Открыть</button>
      </Row>
      <Row title="Перенести медиатеку" desc={progress !== null ? `Копируем… ${Math.round(progress * 100)} %` : 'Скопировать треки, плейлисты, историю и вокальные партии из другой папки MORA или AutoMix. Исходная папка не меняется.'}>
        <button
          className="btn btn-ghost btn-sm"
          disabled={progress !== null}
          onClick={async () => {
            setProgress(0);
            try {
              const r = await desktop!.importLibrary();
              if (r.status === 'done') toast('Медиатека перенесена', 'success');
              else if (r.status === 'error') toast(r.message ?? 'Не удалось перенести медиатеку', 'error');
            } finally {
              setProgress(null);
            }
          }}
        >
          Выбрать папку…
        </button>
      </Row>
      <Row title="Версия" desc={`MORA ${info.version} для Windows`}><span /></Row>
      <AppUpdates />
      <Row title="Автообновление при запуске" desc="Если при запуске найдена новая версия, сразу скачивать и устанавливать обновление без нажатия кнопки.">
        <Switch
          checked={!!s?.desktop?.autoUpdateOnLaunch}
          onChange={(v) => void save({ desktop: { ...(s?.desktop ?? {}), autoUpdateOnLaunch: v } })}
          label="Автообновление при запуске"
        />
      </Row>
      <Row wide title="Компонент для YouTube и SoundCloud" desc={`yt-dlp: ${resolver?.selected === 'bundled' ? 'из комплекта MORA' : resolver?.selected ?? 'проверяем'}. Обновляется с официального GitHub с проверкой файла, музыка не прерывается.`}>
        <button className="btn btn-ghost btn-sm" disabled={updating} onClick={() => void resolverAction('check')}>{updating ? 'Подождите…' : 'Проверить обновление'}</button>
        {resolver?.latest && resolver.latest !== resolver.selected && <button className="btn btn-secondary btn-sm" disabled={updating} onClick={() => void resolverAction('install')}>Обновить до {resolver.latest}</button>}
        {resolver?.canRollback && <button className="btn btn-ghost btn-sm" disabled={updating} onClick={() => void resolverAction('rollback')}>Вернуть предыдущую</button>}
      </Row>
    </Group>
  );
}

/** Click a key, press the new one. Esc cancels; a key already in use swaps with it. */
function Hotkeys() {
  const [keys, setKeys] = useState(hotkeys);
  const [listening, setListening] = useState<HotkeyAction | null>(null);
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
    <Group title="Клавиши" footer="Нажмите на клавишу и затем новую комбинацию (можно с Shift и Alt). Esc — отмена, Alt + ← / → заняты под «назад» и «вперёд». Занятая клавиша поменяется местами. Перемещение в очереди работает, когда выбран трек в очереди.">
      <dl className="pref-keys">
        {HOTKEY_ACTIONS.map((a) => (
          <div key={a.id}>
            <dt>
              <button type="button" className="kbd-btn" aria-pressed={listening === a.id} aria-label={`${a.label}: ${comboLabel(keys[a.id])}. Изменить`}
                onClick={() => setListening(listening === a.id ? null : a.id)}>
                <kbd>{listening === a.id ? 'Нажмите клавишу…' : comboLabel(keys[a.id])}</kbd>
              </button>
            </dt>
            <dd>{a.label}</dd>
          </div>
        ))}
      </dl>
      <Row title="Стандартные клавиши">
        <button className="btn btn-ghost btn-sm" onClick={() => { resetHotkeys(); setKeys(hotkeys()); setListening(null); }}>Сбросить</button>
      </Row>
    </Group>
  );
}

function SplashRow() {
  const [on, setOn] = useState(splashEnabled);
  return (
    <Row title="Заставка при запуске" desc="Короткая анимация перед главным экраном. Выключите, чтобы MORA открывалась сразу.">
      <Switch checked={on} onChange={(v) => { setSplashEnabled(v); setOn(v); }} label="Заставка при запуске" />
    </Row>
  );
}

const THEME_OPTIONS: { id: UiTheme; label: string; desc: string; bg: string; card: string; accent: string }[] = [
  { id: 'emerald', label: 'Изумрудная', desc: 'Хвойная ночь', bg: '#050d0a', card: '#10221a', accent: '#4ade9a' },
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
      toast('Папка добавлена и поставлена на сканирование', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group title="Отслеживаемые папки" footer="Новые аудиофайлы в этих папках автоматически попадают в медиатеку.">
      <Row wide title="Добавить папку" desc="Укажите путь на диске или выберите папку в проводнике.">
        <form
          style={{ display: 'flex', gap: 8, width: '100%', flexWrap: 'wrap' }}
          onSubmit={(e) => {
            e.preventDefault();
            void add(pathInput);
          }}
        >
          <input
            className="input"
            placeholder="Например, D:\Music"
            value={pathInput}
            disabled={busy}
            onChange={(e) => setPathInput(e.target.value)}
            style={{ flex: 1, minWidth: 160, height: 36 }}
            aria-label="Путь к отслеживаемой папке"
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
              <FolderPlus size={16} /> Выбрать…
            </button>
          )}
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !pathInput.trim()}>
            Добавить
          </button>
        </form>
      </Row>
      {folders.map((f) => (
        <div key={f.id} className="watch-folder-row">
          <div style={{ minWidth: 0 }}>
            <div className="small pref-path" style={{ fontWeight: 600 }}>{f.path}</div>
            <div className="caption dim">
              {typeof f.trackCount === 'number' ? `Треков: ${f.trackCount}` : 'Подключена'}
              {f.lastScanAt ? ` · проверена ${new Date(f.lastScanAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : ''}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              className="icon-btn"
              aria-label={`Пересканировать ${f.path}`}
              title="Пересканировать"
              onClick={async () => {
                try {
                  await api.scanWatchFolder(f.id);
                  toast('Сканирование запущено', 'info');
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
              aria-label={`Удалить папку ${f.path}`}
              title="Удалить из отслеживаемых"
              onClick={async () => {
                try {
                  await api.removeWatchFolder(f.id);
                  load();
                  toast('Папка удалена из отслеживания');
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
      toast(`${label} скопирован`, 'success');
    } catch {
      toast('Не удалось скопировать в буфер обмена', 'error');
    }
  };

  const pushQueueToPhone = async () => {
    setBusy(true);
    try {
      const s = controller.state;
      const queue = s.queue.map((e) => e.trackId);
      const trackId = s.queue[s.index]?.trackId;
      if (!trackId) {
        toast('Очередь пуста — нечего отправлять', 'info');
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
      toast('Очередь отправлена для продолжения на телефоне', 'success');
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
      toast(applied ? 'Сессия перенесена на это устройство' : 'Активной сессии на других устройствах нет', applied ? 'success' : 'info');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Group title="Wi-Fi синхронизация и Handoff (LAN)" footer="Отсканируйте QR-код телефоном в той же Wi-Fi сети, чтобы управлять плеером или забрать очередь.">
      {desktop && (
        <Row title="Доступ по Wi-Fi" desc="Подключение действует до закрытия MORA или выключения доступа.">
          <Switch checked={!!info} disabled={busy} onChange={(enabled) => void setLanEnabled(enabled)} label="Доступ по Wi-Fi" />
        </Row>
      )}
      {info ? (
        <>
          <div className="lan-sync-body">
            {qr && (
              <div className="lan-qr-box" aria-label="QR-код для подключения по Wi-Fi">
                <svg
                  width={132}
                  height={132}
                  viewBox={`0 0 ${qr.size + 8} ${qr.size + 8}`}
                  shapeRendering="crispEdges"
                  role="img"
                  aria-label="QR-код подключения к MORA"
                >
                  <rect width="100%" height="100%" fill="#ffffff" />
                  <path d={qrSvgPath(qr, 4)} fill="#102018" />
                </svg>
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
              <div className="small" style={{ fontWeight: 600 }}>
                <Broadcast size={16} style={{ verticalAlign: 'middle', marginRight: 6, color: 'var(--accent-soft)' }} />
                {info.deviceName || 'MORA Сервер'}
              </div>
              <div className="caption muted pref-path">
                {baseUrl ? <>Адрес: <strong>{baseUrl}</strong></> : 'Подключите ПК к локальной сети.'}
              </div>
              {info.hosts.length > 1 && (
                <select aria-label="Адрес ПК в локальной сети" value={primaryHost} onChange={(e) => setSelectedHost(e.target.value)}>
                  {info.hosts.map(host => <option key={host} value={host}>{host}</option>)}
                </select>
              )}
              <div className="caption muted pref-path">
                Токен: <code>{info.token}</code>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
                <button type="button" className="btn btn-secondary btn-sm" disabled={!pairingUrl} onClick={() => void copyText(pairingUrl, 'Адрес')}>
                  <Copy size={15} /> Копировать ссылку
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyText(info.token, 'Токен')}>
                  <Copy size={15} /> Копировать токен
                </button>
              </div>
            </div>
          </div>
          <Row wide title="Передача воспроизведения (Handoff)" desc="Мгновенно перенесите текущую очередь и позицию трека между устройствами.">
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void pushQueueToPhone()}>
              Отправить очередь на телефон
            </button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void pullSession()}>
              Забрать сессию
            </button>
          </Row>
        </>
      ) : (
        <Row title="Локальная сеть" desc="Данные о LAN-подключении недоступны.">
          <span className="tag">Офлайн</span>
        </Row>
      )}
    </Group>
  );
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(0)} МБ`;

const AUDIO_QUALITIES = [
  { mode: 'economy', title: 'Экономия трафика', description: 'Меньше данных при новых загрузках из Яндекс Музыки.' },
  { mode: 'high', title: 'Хорошее', description: 'Максимальный доступный битрейт Яндекс Музыки.' },
  { mode: 'lossless', title: 'Lossless', description: 'Вывод до 24 бит / 192 кГц для файлов без потерь.' },
] as const;

function AudioQuality() {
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
  const rate = output?.sampleRate ? `${(output.sampleRate / 1000).toLocaleString('ru-RU')} кГц` : null;
  return <Row title="Качество звука" wide desc={rate ? `Текущий вывод Windows · ${rate}` : 'Частота появится при воспроизведении.'}>
    <fieldset className="audio-quality-options" aria-label="Качество звука" disabled={busy || !output}>
      {AUDIO_QUALITIES.map(({ mode, title, description }) => <label key={mode}>
        <input type="radio" name="audio-quality" checked={output?.mode === mode} onChange={() => void change(mode)} />
        <span><strong>{title}</strong><small>{description}</small></span>
      </label>)}
    </fieldset>
  </Row>;
}

export type SettingsTab = 'general' | 'automix' | 'integrations';
type GeneralSection = 'playback' | 'appearance' | 'library' | 'app' | 'system';

export function SettingsPage({ tab = 'general' }: { tab?: SettingsTab }) {
  const { t, language } = useT();
  const s = useApp((st) => st.settings);
  const save = useApp((st) => st.saveSettings);
  const toast = useApp((st) => st.toast);
  const [section, setSection] = useState<GeneralSection>('playback');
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
  const currentTheme: UiTheme = s.ui.theme ?? 'emerald';
  const categories: { id: GeneralSection; label: string; Icon: typeof SpeakerHigh }[] = [
    { id: 'playback', label: t('settings.cat.playback'), Icon: SpeakerHigh },
    { id: 'appearance', label: t('settings.cat.appearance'), Icon: Palette },
    { id: 'library', label: t('settings.cat.library'), Icon: Books },
    ...(desktop ? [{ id: 'app' as const, label: t('settings.cat.app'), Icon: Desktop }] : []),
    { id: 'system', label: t('settings.cat.system'), Icon: Keyboard },
  ];
  const title = mix ? 'AutoMix' : integrations ? t('settings.tabs.integrations') : t('nav.settings');
  const intro = mix
    ? 'Переходы между треками, DJ-приёмы и обычный кроссфейд.'
    : integrations
      ? 'Скробблинг, MCP-сервер для AI-ассистентов, Discord и передача очереди по локальной сети.'
      : 'Воспроизведение, оформление, медиатека и параметры приложения.';
  return (
    <div className="main-inner prefs-page">
      <h1 className="page-title">{title}</h1>
      <p className="page-intro">{intro}</p>
      {mix && (
        <nav className="prefs-jump" aria-label="Быстрый переход по настройкам">
          <span className="prefs-jump-label">На этой странице</span>
          {[['mix-transitions', 'Переходы'], ['mix-styles', 'DJ-стили'], ['mix-genres', 'Жанры'], ['mix-techniques', 'DJ-приёмы'], ['mix-limits', 'Пределы']].map(([id, label]) => (
            <button key={id} type="button" onClick={() => {
              const target = document.getElementById(id);
              if (target instanceof HTMLDetailsElement) target.open = true;
              target?.focus({ preventScroll: true });
              target?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
            }}>{label}</button>
          ))}
        </nav>
      )}
      <div className={mix ? 'settings-layout' : tab === 'general' ? 'prefs-split' : undefined}>
      {tab === 'general' && (
        <nav className="prefs-nav" aria-label={t('settings.tabs.label')}>
          {categories.map(({ id, label, Icon }) => (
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
        </nav>
      )}
      <div className="prefs">
        {mix && <Group title="Переходы" id="mix-transitions">
          <Row title="AutoMix" desc="Плавные музыкальные переходы между треками.">
            <Switch checked={a.enabled} onChange={(v) => set({ enabled: v })} label="AutoMix" />
          </Row>
          <Row title="Кроссфейд без AutoMix" desc="Смешивать конец текущего и начало следующего трека, когда AutoMix выключен.">
            <Switch checked={crossfade} onChange={(v) => set({ crossfadeEnabled: v })} label="Кроссфейд без AutoMix" />
          </Row>
          <Row wide title="Длительность кроссфейда" desc="Используется для обычного кроссфейда и простого перехода, пока AutoMix ждёт анализ.">
            <Slider label="Длительность кроссфейда" value={a.fallbackSeconds} min={1} max={12} step={1} disabled={off && !crossfade} onChange={(v) => set({ fallbackSeconds: v })} format={(v) => `${v} с`} />
          </Row>
          <Row title="Альбомы без наложения" desc="Соседние треки одного альбома играют подряд, как задумал автор.">
            <Switch checked={a.respectAlbums} onChange={(v) => set({ respectAlbums: v })} label="Альбомы без наложения" />
          </Row>
          <Row title="Сводить по кнопке «Следующий»" desc="Первое нажатие — короткий переход, второе переключает сразу.">
            <Switch checked={a.mixOnNext ?? true} disabled={off} onChange={(v) => set({ mixOnNext: v })} label="Сводить по кнопке «Следующий»" />
          </Row>
          <Row wide title="Профиль диджея" desc="Определяет смелость подбора стилей и эффектов в DJ-лаборатории.">
            <div className="dj-profile-grid" role="group" aria-label="Профиль диджея">
              {djProfiles.map((prof) => (
                <button
                  key={prof.id}
                  type="button"
                  className="dj-profile-btn"
                  disabled={off}
                  aria-pressed={(a.djProfile ?? 'balanced') === prof.id}
                  onClick={() => set({ djProfile: prof.id })}
                >
                  <strong>{prof.name}</strong>
                  <span>{prof.description}</span>
                </button>
              ))}
            </div>
          </Row>
          <Row wide title="Характер переходов" desc="В режиме «Авто» способ и длина зависят от музыки.">
            <select className="select" aria-label="Характер переходов" value={a.style} onChange={(e) => set({ style: e.target.value as typeof a.style })} disabled={off}>
              <option value="auto">Авто · рекомендуется</option>
              <option value="smooth">Длинные и плавные</option>
              <option value="tight">Короткие, по фразе</option>
            </select>
          </Row>
          <Row wide title="Начало следующего трека" desc="«Умный вход» может пропустить часть вступления ради лучшего перехода.">
            <select className="select" aria-label="Начало следующего трека" value={a.entryMode ?? 'smart'} disabled={off} onChange={(e) => set({ entryMode: e.target.value as 'smart' | 'preserve' })}>
              <option value="smart">Умный вход</option>
              <option value="preserve">Сохранять начало</option>
            </select>
          </Row>
        </Group>}

        {mix && <Group title="DJ-стили и жанры">
          <details className="dj-styles-disclosure" id="mix-styles" tabIndex={-1}>
            <summary>
              <span>Разрешённые DJ-стили</span>
              <span className="caption muted tnum">
                {djStyles.length - disabledSet.size} из {djStyles.length}
              </span>
            </summary>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
              <span className="caption muted">Отключите приёмы, которые не хотите слышать в автоматических переходах.</span>
              {disabledSet.size > 0 && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => set({ disabledDjStyles: [] })}>
                  Включить все
                </button>
              )}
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
          </details>
          <DjGenreRules styles={djStyles} rules={a.djGenreRules} disabledStyles={disabledSet} disabled={off} onChange={(rules) => set({ djGenreRules: rules })} />
        </Group>}

        {tab === 'general' && section === 'playback' && (
          <Group title="Воспроизведение" id="prefs-playback">
            {desktop?.audioQuality && <AudioQuality />}
            <Row title="Продолжать радио после конца очереди" desc="Когда альбом или плейлист доиграл, дальше без паузы звучит похожая музыка по мотивам последних дослушанных треков. Без сети — «Моя волна» из медиатеки. Не включается при повторе.">
              <Switch checked={s.wave.continueRadio !== false} onChange={(v) => void save({ wave: { ...s.wave, continueRadio: v } })} label="Продолжать радио после конца очереди" />
            </Row>
            <Row wide title="Выравнивание громкости" desc="Треки звучат одинаково громко, без перегрузки.">
              <select
                className="select"
                aria-label="Выравнивание громкости"
                value={a.loudnessTarget === null ? 'off' : String(a.loudnessTarget)}
                onChange={(e) => set({ loudnessTarget: e.target.value === 'off' ? null : Number(e.target.value) })}
              >
                <option value="off">Выключено</option>
                <option value="-14">Громче (−14 LUFS)</option>
                <option value="-16">Обычно (−16 LUFS) · рекомендуется</option>
                <option value="-18">Тише, больше запаса (−18 LUFS)</option>
              </select>
            </Row>
          </Group>
        )}

        {tab === 'general' && section === 'library' && (
          <>
            <Group title="Офлайн" id="prefs-offline" footer={<>Загрузка идёт через любое подключение, в том числе мобильное: встроенный браузер iPhone не сообщает приложению тип сети. Скачанное — в разделе <a href="#/downloads">Загрузки</a>.</>}>
              <Row title="Скачивать лайкнутые треки" desc="Треки из YouTube, SoundCloud и Яндекс Музыки с отметкой «Нравится» сохраняются на устройство. Снятие отметки скачанное не удаляет.">
                <Switch checked={!!s.downloads?.autoLiked} onChange={(v) => void save({ downloads: { ...(s.downloads ?? { autoLiked: false }), autoLiked: v } })} label="Скачивать лайкнутые треки" />
              </Row>
              <Row wide title="Сохранять последних лайков" desc="Сколько свежих понравившихся треков держать офлайн.">
                <Slider
                  label="Сохранять последних лайков"
                  value={s.downloads?.keepLikes ?? 50}
                  min={0}
                  max={200}
                  step={5}
                  onChange={(v) => void save({ downloads: { ...(s.downloads ?? { autoLiked: false }), keepLikes: v } })}
                  format={(v) => `${v} треков`}
                />
              </Row>
              <Row wide title="Размер офлайн-кэша" desc="Предел места под сохранённые треки.">
                <Slider
                  label="Размер офлайн-кэша"
                  value={s.downloads?.maxCacheGb ?? 4}
                  min={0.5}
                  max={32}
                  step={0.5}
                  onChange={(v) => void save({ downloads: { ...(s.downloads ?? { autoLiked: false }), maxCacheGb: v } })}
                  format={(v) => `${v.toFixed(1).replace('.', ',')} ГБ`}
                />
              </Row>
            </Group>

            {desktop && <DiskManagement />}
            <WatchFoldersGroup />

            <Group title="Медиатека" id="prefs-library">
              <Row title="Проверить файлы" desc="Найти треки, файлы которых перемещены или удалены.">
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={async () => {
                    const r = await api.verify();
                    await useApp.getState().loadLibrary();
                    toast(r.missing ? `Не найдено файлов: ${r.missing}` : 'Все файлы на месте', r.missing ? 'error' : 'success');
                  }}
                >
                  Проверить
                </button>
              </Row>
            </Group>
            <PlaylistBackup />
          </>
        )}

        {mix && <Group title="DJ-приёмы" id="mix-techniques" footer={off ? 'Включите AutoMix, чтобы использовать DJ-приёмы.' : undefined}>
          <Row title="Обмен басом" desc="Бас двух треков не звучит одновременно, середина приглушается при конфликте мелодий.">
            <Switch checked={a.eqHandoff} disabled={off} onChange={(v) => set({ eqHandoff: v })} label="Обмен басом и EQ" />
          </Row>
          {vocalModel && <Row title="Передача вокала" desc="Вокал меняется отдельно от инструментала. Партии готовятся заранее на этом компьютере.">
            <Switch checked={a.stemMixing ?? true} disabled={off} onChange={(v) => set({ stemMixing: v })} label="DJ-передача вокала" />
          </Row>}
          <Row title="DJ-подводки" desc="Фильтр, передача баса на сильной доле и короткое эхо — только там, где не режут вокальную фразу.">
            <Switch checked={a.djPhrasing ?? true} disabled={off || !a.eqHandoff || a.stemMixing === false} onChange={(v) => set({ djPhrasing: v })} label="DJ-подводки" />
          </Row>
          <Row title="Стабильный темп вокала" desc="При небольшой разнице темпа подстраивается следующий трек, а не текущий голос.">
            <Switch checked={a.masterTempo ?? true} disabled={off || a.stemMixing === false} onChange={(v) => set({ masterTempo: v })} label="Стабильный темп вокала" />
          </Row>
          <Row title="Инструментальные петли" desc="Затухающий финал поддерживается повтором подходящего такта без вокала.">
            <Switch checked={a.loopBridges ?? true} disabled={off || !a.eqHandoff || a.stemMixing === false} onChange={(v) => set({ loopBridges: v })} label="Инструментальные петли" />
          </Row>
          {vocalModel && (a.stemMixing ?? true) && <VocalPreparation stems={health?.stems} offline={healthOffline} loading={!health} onChange={() => void api.health().then(setHealth, () => {})} />}
        </Group>}

        {tab === 'general' && section === 'appearance' && (
          <Group title="Оформление" id="prefs-appearance">
            <Row title={t('language.label')} desc={language === 'en' ? 'Interface language (Russian / English).' : 'Язык интерфейса (Русский / English).'}>
              <LanguageSwitch />
            </Row>
            <div className="theme-swatches" role="group" aria-label="Тема оформления">
              {THEME_OPTIONS.map((th) => (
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
                  <strong className="small">{th.label}</strong>
                  <span className="caption dim">{th.desc}</span>
                </button>
              ))}
            </div>
            <Row title="Своё оформление" desc="Шрифты, скругления, порядок блоков на главной и в плеере, свой CSS или JSON.">
              <button type="button" className="btn btn-secondary btn-sm" onClick={openAppearanceEditor}>Настроить</button>
            </Row>
            <Row wide title="Анимации" desc="«Минимум движения» заменяет визуализации статичным оформлением.">
              <select className="select" aria-label="Анимации" value={s.ui.motion ?? 'system'} onChange={(e) => void save({ ui: { ...s.ui, motion: e.target.value as 'system' | 'full' | 'reduced' } })}>
                <option value="system">Как в системе</option><option value="full">Полные анимации</option><option value="reduced">Минимум движения</option>
              </select>
            </Row>
            {desktop && <SplashRow />}
            <Row wide title="Графика волны" desc="Совместимый режим помогает на старых видеокартах.">
              <select className="select" aria-label="Графика волны" value={s.ui.graphics ?? 'auto'} onChange={(e) => void save({ ui: { ...s.ui, graphics: e.target.value as 'auto' | 'canvas' } })}>
                <option value="auto">Автоматически</option><option value="canvas">Совместимый режим</option>
              </select>
            </Row>
          </Group>
        )}

        {tab === 'general' && section === 'app' && desktop && <DesktopSettings />}

        {tab === 'general' && section === 'system' && (
          <>
            {!mobileApp && <Hotkeys />}
            {health && <Group title="Служебные сведения" id="prefs-advanced">
              <Row title="Декодер" desc={health.decoder ? `${health.decoder} (Rust). Для AAC и M4A — ${health.ffmpeg ?? 'ffmpeg не найден'}` : health.ffmpeg ?? 'ffmpeg не найден: установите его или укажите FFMPEG_PATH в .env'}>
                <span className={`tag ${health.ffmpeg ? 'ok' : 'warn'}`}>{health.ffmpeg ? 'Готов' : 'Нет'}</span>
              </Row>
              <Row title="Анализ звука" desc={`Анализатор ${health.analyzer}, планировщик ${health.planner}, потоков ${health.analysis.workers}.`}>
                <span className="small tnum muted">в работе {health.analysis.running} · в очереди {health.analysis.queued}</span>
              </Row>
              <Row title="Кэш звука" desc={`${mb(health.pcmCacheBytes)} из ${mb(health.pcmCacheLimit)}${health.pcmCacheProtectedBytes ? `, сейчас используется ${mb(health.pcmCacheProtectedBytes)}` : ''}. Старое удаляется само; текущий и следующий трек сохраняются.`}>
                <button className="btn btn-ghost btn-sm" onClick={() => setConfirm(true)}>Очистить</button>
              </Row>
            </Group>}
          </>
        )}

        {integrations && (
          <>
            <Group title="Скробблинг" id="prefs-scrobble" footer="Секреты Last.fm и ListenBrainz хранятся зашифрованными и не возвращаются в интерфейс.">
              <ScrobbleSettings />
            </Group>
            <Group title="MCP-сервер" id="prefs-mcp">
              <McpSettings />
            </Group>
            {desktop && <DiscordSettingsGroup />}
            <LanSyncGroup />
          </>
        )}

        {mix && <details className="pref-more" id="mix-limits" tabIndex={-1}>
          <summary>
            <span className="pref-title">Пределы переходов</span>
          </summary>
          <Group title="Тонкая настройка переходов" footer="Это пределы: точные точки и длину AutoMix выбирает по анализу музыки.">
            {(a.entryMode ?? 'smart') === 'smart' && <Row wide title="Пропуск вступления" desc="Насколько глубоко можно войти в следующий трек.">
              <Slider label="Максимальный пропуск вступления" value={a.maxEntrySkipSeconds ?? 45} min={0} max={75} step={1} disabled={off} onChange={(v) => set({ maxEntrySkipSeconds: v })} format={(v) => `${v} с`} />
            </Row>}
            <Row wide title="Изменение темпа" desc="Предел для каждого трека, высота тона сохраняется.">
              <Slider label="Максимальное изменение темпа трека" value={a.maxStretchPercent} min={0} max={16} step={0.5} disabled={off} onChange={(v) => set({ maxStretchPercent: v })} format={(v) => `${v.toFixed(1)} %`} />
            </Row>
            <Row wide title="Длина перехода" desc="Сколько максимум звучат два трека вместе.">
              <Slider label="Максимальная длина перехода" value={a.maxBlendSeconds} min={8} max={48} step={1} disabled={off} onChange={(v) => set({ maxBlendSeconds: v })} format={(v) => `${v} с`} />
            </Row>
          </Group>
        </details>}
      </div>
      {mix && <aside className="settings-context">
        {player.plan ? <TransitionSummary plan={player.plan} active={player.active} details /> : <div className="mix-explainer"><Waveform size={26} aria-hidden="true" /><h2>Переход начинается с музыки</h2><p>AutoMix ищет подходящий участок следующего трека и может начать с него, пропустив часть вступления.</p><p>Включите несколько треков — здесь появятся реальные точки входа и выхода.</p></div>}
        <a className="context-link" href="#/diagnostics"><ChartLine size={17} aria-hidden="true" /> Посмотреть, как сводятся треки</a>
      </aside>}
      </div>
      {confirm && (
        <ConfirmModal
          title="Очистить кэш звука?"
          text="Декодированный звук и сохранённые планы переходов будут удалены и созданы заново при воспроизведении. Медиатека, анализ и история не затрагиваются."
          confirm="Очистить"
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
  const { t } = useT();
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
      {phone && nativePlaybackControls()?.uiState && <button className="btn btn-secondary" style={{ marginBottom: 16 }} onClick={enableNativeUi}>Включить нативный интерфейс</button>}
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
