import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { listeningModes, sameMode } from '../lib/listening-modes.ts';
import { FloppyDisk, Trash, X } from '@phosphor-icons/react';
import { BUILTIN_PRESETS, EQ_BANDS, EQ_MAX_DB, FLAT_TONE, type ToneSettings } from '@automix/core';
import { controller, useApp } from '../store/app.ts';
import { PromptModal, Switch } from './common.tsx';
import { desktop } from '../lib/desktop.ts';
import { useT } from '../i18n/index.ts';
import { deleteDeviceEqProfile, getDeviceEqProfile, saveDeviceEqProfile } from '../lib/device-eq.ts';

const bandLabel = (f: number) => (f >= 1000 ? `${f / 1000}k` : String(f));
const fmtDb = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1).replace('.', ',')}`;
const rangeFill = (value: number, min: number, max: number) =>
  ({ '--fill': `${(value - min) / (max - min) * 100}%` } as CSSProperties);

/**
 * "Звук": 10-band EQ, presets, pre-gain with measured headroom, balance, mono,
 * loudness normalisation and the output device. Applies to the final mix, before
 * the limiter; transition EQ and track analysis are untouched.
 */
export function SoundPanel() {
  const { tr, language } = useT();
  const isEn = language === 'en';
  const settings = useApp((s) => s.settings);
  const setTone = useApp((s) => s.setTone);
  const savePlayback = useApp((s) => s.setPlayback);
  const mode = useApp(s => s.listeningMode);
  const choose = useApp(s => s.setListeningMode);
  const save = useApp((s) => s.saveSettings);
  const setPanel = useApp((s) => s.setPanel);
  const sampleRate = useApp((s) => s.player.sampleRate) || 48000;
  const [naming, setNaming] = useState(false);
  if (!settings) return null;
  const tone = settings.sound.tone;
  const presets = settings.sound.presets;
  const liveTone = () => useApp.getState().settings?.sound.tone ?? tone;
  const update = (patch: Partial<ToneSettings>) => setTone({ ...liveTone(), ...patch });
  const playback = mode ?? settings.sound.playback;
  const room = mode ? mode.reverbMix : tone.reverbMix ?? 0;
  const setPlayback = (value: typeof settings.sound.playback) =>
    mode ? choose({ ...mode, ...value }) : savePlayback(value);
  const setRoom = (reverbMix: number) => mode
    ? choose({ ...mode, reverbMix })
    : update({ enabled: reverbMix > 0 || tone.enabled, reverbMix });
  const selected = listeningModes.find(p => sameMode(mode, p));
  const setBand = (i: number, v: number) => update({ enabled: true, gains: liveTone().gains.map((g, j) => (j === i ? Math.max(-EQ_MAX_DB, Math.min(EQ_MAX_DB, Math.round(v * 2) / 2)) : g)) });
  const all = [...BUILTIN_PRESETS, ...presets];
  const current = all.find((p) => p.gains.every((g, i) => Math.abs(g - tone.gains[i]) < 0.05))?.name ?? '';

  return (
    <aside className="queue-panel sound-panel" aria-label={tr('Звук', 'Sound')}>
      <div className="queue-head">
        <div><h2 className="section-title">{tr('Звук', 'Sound')}</h2><p className="caption dim queue-subtitle">{tr('Работает поверх переходов AutoMix', 'Applies on top of AutoMix transitions')}</p></div>
        <button className="icon-btn" aria-label={tr('Закрыть', 'Close')} onClick={() => setPanel(null)}><X size={20} /></button>
      </div>
      <div className="queue-scroll sound-scroll">
        <div className="sound-field">
          <div className="sound-row">
            <strong>{tr('Режим звучания', 'Listening mode')}</strong>
            <span className="caption muted" aria-live="polite">{mode ? selected?.name ?? tr('Свой вариант', 'Custom') : tr('Мои настройки', 'My settings')}</span>
          </div>
          <div className="listening-modes" role="group" aria-label={tr('Режим звучания', 'Listening mode')}>
            <button type="button" aria-pressed={!mode} onClick={() => choose(null)}>{tr('Мои настройки', 'My settings')}</button>
            {listeningModes.map(p => <button key={p.name} type="button" aria-pressed={p === selected}
              onClick={() => choose(p === selected ? null : p)}>{p.name}</button>)}
          </div>
          {mode && <span className="caption muted">{tr('Скорость, тон и реверберация меняются отдельно от ваших настроек.', 'Speed, pitch and reverb are separate from your settings.')}</span>}
        </div>
        <div className="sound-field">
          <div className="sound-row"><span>{tr('Скорость', 'Speed')}</span><span className="tnum small">{isEn ? playback.speed.toFixed(2) : playback.speed.toFixed(2).replace('.', ',')}×</span></div>
          <input className="range" type="range" min={.8} max={1.2} step={.01} value={playback.speed} style={rangeFill(playback.speed, .8, 1.2)} aria-label={tr('Скорость воспроизведения', 'Playback speed')} onChange={(e) => setPlayback({ ...playback, speed: Number(e.target.value) })} onDoubleClick={() => setPlayback({ ...playback, speed: 1 })} />
          <div className="sound-row"><span>{tr('Высота тона', 'Pitch')}</span><span className="tnum small">{playback.semitones > 0 ? '+' : ''}{playback.semitones} {tr('пт', 'st')}</span></div>
          <input className="range" type="range" min={-6} max={6} step={.5} value={playback.semitones} style={rangeFill(playback.semitones, -6, 6)} aria-label={tr('Высота тона', 'Pitch')} onChange={(e) => setPlayback({ ...playback, semitones: Number(e.target.value) })} onDoubleClick={() => setPlayback({ ...playback, semitones: 0 })} />
          <div className="sound-row"><span>{tr('Реверберация', 'Reverb')}</span><span className="small tnum">{Math.round(room * 100)} %</span></div>
          <input className="range" type="range" min={0} max={.35} step={.01} value={room} style={rangeFill(room, 0, .35)} aria-label={tr('Реверберация', 'Reverb')} onChange={e => setRoom(Number(e.target.value))} onDoubleClick={() => setRoom(0)} />
          <div className="sound-row">
            <span className="caption muted">{tr('Скорость, тон и пространство', 'Speed, pitch and space')}</span>
            <button className="btn btn-ghost btn-sm" onClick={() => {
              if (mode) choose({ speed: 1, semitones: 0, reverbMix: 0 });
              else { savePlayback({ speed: 1, semitones: 0 }); setRoom(0); }
            }}>{tr('Сбросить', 'Reset')}</button>
          </div>
        </div>
        <div className="sound-row"><span>{tr('Эквалайзер', 'Equalizer')}</span><Switch checked={tone.enabled} onChange={(v) => update({ enabled: v })} label={tr('Эквалайзер', 'Equalizer')} /></div>
        <div className="sound-presets">
          <select className="select" aria-label={tr('Пресет', 'Preset')} value={current} onChange={(e) => { const p = all.find((x) => x.name === e.target.value); if (p) update({ enabled: true, gains: [...p.gains] }); }}>
            {!current && <option value="">{tr('Свой вариант', 'Custom')}</option>}
            {all.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
          </select>
          <button className="icon-btn" aria-label={tr('Сохранить как пресет', 'Save as preset')} title={tr('Сохранить как пресет', 'Save as preset')} onClick={() => setNaming(true)}><FloppyDisk size={18} /></button>
          {presets.some((p) => p.name === current) && <button className="icon-btn" aria-label={tr('Удалить пресет', 'Delete preset')} title={tr('Удалить пресет', 'Delete preset')} onClick={() => void save({ sound: { ...settings.sound, presets: presets.filter((p) => p.name !== current) } })}><Trash size={18} /></button>}
        </div>
        <div className={`eq ${tone.enabled ? '' : 'off'}`} role="group" aria-label={tr('Полосы эквалайзера', 'Equalizer bands')}>
          {EQ_BANDS.map((f, i) => {
            const usable = f < 0.45 * sampleRate;
            return <div className="eq-band" key={f}>
              <input className="eq-value tnum" aria-label={`${bandLabel(f)} ${tr('Гц, дБ', 'Hz, dB')}`} type="number" min={-EQ_MAX_DB} max={EQ_MAX_DB} step={0.5} value={tone.gains[i]} disabled={!usable}
                onChange={(e) => setBand(i, Number(e.target.value))} />
              <div className="eq-track">
                <input className="eq-slider" type="range" min={-EQ_MAX_DB} max={EQ_MAX_DB} step={0.5} value={tone.gains[i]} disabled={!usable}
                  aria-label={`${bandLabel(f)} ${tr('Гц', 'Hz')}`} aria-valuetext={`${fmtDb(tone.gains[i])} ${tr('дБ', 'dB')}`} title={tr('Двойной щелчок — сбросить', 'Double-click to reset')}
                  onChange={(e) => setBand(i, Number(e.target.value))} onDoubleClick={() => setBand(i, 0)} />
              </div>
              <span className="eq-freq">{bandLabel(f)}</span>
            </div>;
          })}
        </div>
        <div className="sound-row"><button className="btn btn-ghost btn-sm" onClick={() => update({ gains: [...FLAT_TONE.gains] })}>{tr('Сбросить в ровный', 'Flatten EQ')}</button></div>
        <div className="sound-field">
          <div className="sound-row"><span>{tr('Предусиление', 'Preamp')}</span><span className="tnum small">{fmtDb(tone.preampDb)} {tr('дБ', 'dB')}</span></div>
          <input className="range" type="range" min={-12} max={6} step={0.5} value={tone.preampDb} style={rangeFill(tone.preampDb, -12, 6)} aria-label={tr('Предусиление', 'Preamp')} onChange={(e) => update({ enabled: true, preampDb: Number(e.target.value) })} onDoubleClick={() => update({ preampDb: 0 })} />
        </div>
        <div className="sound-field">
          <div className="sound-row"><span>{tr('Баланс', 'Balance')}</span><span className="small tnum">{tone.balance === 0 ? tr('центр', 'center') : tone.balance < 0 ? `${tr('левее', 'L')} ${Math.round(-tone.balance * 100)}%` : `${tr('правее', 'R')} ${Math.round(tone.balance * 100)}%`}</span></div>
          <input className="range" type="range" min={-1} max={1} step={0.05} value={tone.balance} style={rangeFill(tone.balance, -1, 1)} aria-label={tr('Баланс', 'Balance')} onChange={(e) => update({ enabled: true, balance: Number(e.target.value) })} onDoubleClick={() => update({ balance: 0 })} />
        </div>
        <div className="sound-row"><span>{tr('Моно', 'Mono')}</span><Switch checked={tone.mono} onChange={(v) => update({ enabled: true, mono: v })} label={tr('Моно', 'Mono')} /></div>
        <div className="sound-row"><span>{tr('Выравнивание громкости', 'Loudness normalization')}</span>
          <select className="select" aria-label={tr('Выравнивание громкости', 'Loudness normalization')} value={settings.automix.loudnessTarget === null ? 'off' : String(settings.automix.loudnessTarget)}
            onChange={(e) => void save({ automix: { ...settings.automix, loudnessTarget: e.target.value === 'off' ? null : Number(e.target.value) } })}>
            <option value="off">{tr('Выключено', 'Off')}</option><option value="-14">−14 LUFS</option><option value="-16">−16 LUFS</option><option value="-18">−18 LUFS</option>
          </select></div>
        <OutputDevice />
        <p className="caption muted">{tr('Обработка не восстанавливает потерянные частоты и не улучшает исходное качество записи. После неё всегда стоит ограничитель пиков.', 'DSP does not restore lost frequencies or improve source mastering. A peak limiter always runs at the end.')}</p>
      </div>
      {naming && <PromptModal title={tr('Новый пресет', 'New preset')} label={tr('Название', 'Name')} confirm={tr('Сохранить', 'Save')} onClose={() => setNaming(false)}
        onSubmit={async (name) => { await save({ sound: { ...settings.sound, presets: [...presets.filter((p) => p.name !== name), { name, gains: [...tone.gains] }] } }); }} />}
    </aside>
  );
}

/** Desktop device IDs belong to WASAPI; browser IDs belong to Web Audio. */
function OutputDevice() {
  const { tr } = useT();
  const settings = useApp((s) => s.settings);
  const setTone = useApp((s) => s.setTone);
  const toast = useApp((s) => s.toast);
  const [devices, setDevices] = useState<{ deviceId: string; label: string }[] | null>(null);
  const [current, setCurrent] = useState(controller.outputDevice);
  const [savedRevision, setSavedRevision] = useState(0);
  const supported = !!desktop?.audioDevices || (typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype && !!navigator.mediaDevices?.enumerateDevices);
  useEffect(() => {
    if (!supported) return;
    const load = () => void (desktop?.audioDevices ? desktop.audioDevices() : navigator.mediaDevices.enumerateDevices().then(d => d.filter(x => x.kind === 'audiooutput'))).then(setDevices).catch(() => setDevices([]));
    load();
    navigator.mediaDevices?.addEventListener('devicechange', load);
    return () => navigator.mediaDevices?.removeEventListener('devicechange', load);
  }, [supported]);
  const named = useMemo(() => (devices ?? []).filter((d) => d.deviceId && d.deviceId !== 'default' && d.label), [devices]);
  const activeProfile = useMemo(() => getDeviceEqProfile(current), [current, savedRevision]);
  const deviceName = named.find((d) => d.deviceId === current)?.label || tr('как в Windows', 'System default');

  const changeDevice = async (deviceId: string) => {
    await controller.setOutputDevice(deviceId);
    const active = controller.outputDevice;
    setCurrent(active);
    const saved = getDeviceEqProfile(active);
    if (saved) {
      setTone(saved);
      const label = named.find((d) => d.deviceId === active)?.label || tr('по умолчанию', 'System default');
      toast(tr(`Применён EQ для «${label}»`, `Applied EQ for "${label}"`), 'info');
    }
  };

  return (
    <>
      <div className="sound-row"><span>{tr('Устройство вывода', 'Output device')}</span>
        {supported && named.length ? <select className="select" aria-label={tr('Устройство вывода', 'Output device')} value={current} onChange={(e) => void changeDevice(e.target.value)}>
          <option value="">{tr('Как в Windows', 'System default')}</option>
          {named.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label}</option>)}
        </select> : <span className="small muted">{tr('как в Windows', 'System default')}</span>}
      </div>
      {settings && (
        <div className="sound-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              saveDeviceEqProfile(current, settings.sound.tone);
              setSavedRevision((r) => r + 1);
              toast(tr(`Профиль EQ сохранён для «${deviceName}»`, `EQ profile saved for "${deviceName}"`), 'success');
            }}
          >
            {activeProfile ? tr('Обновить EQ для устройства', 'Update EQ for output') : tr('Запомнить EQ для устройства', 'Save EQ for output')}
          </button>
          {activeProfile && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                deleteDeviceEqProfile(current);
                setSavedRevision((r) => r + 1);
                toast(tr('Привязка EQ к устройству удалена', 'Device EQ binding removed'), 'info');
              }}
            >
              {tr('Отвязать EQ', 'Clear EQ binding')}
            </button>
          )}
        </div>
      )}
    </>
  );
}
