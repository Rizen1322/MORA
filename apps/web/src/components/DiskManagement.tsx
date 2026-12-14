import { useEffect, useState } from 'react';
import { api, type DownloadUsage, type HealthStatus } from '../lib/api.ts';
import { useApp } from '../store/app.ts';
import { useT } from '../i18n/index.ts';
import { ConfirmModal } from './common.tsx';

export function DiskManagement() {
  const { tr } = useT();
  const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} ${tr('ГБ', 'GB')}` : `${Math.round(bytes / 1024 ** 2)} ${tr('МБ', 'MB')}`;
  const [usage, setUsage] = useState<DownloadUsage | null>(null);
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [offline, setOffline] = useState(false);
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useApp(s => s.toast);
  const refresh = async () => { const [d, h] = await Promise.all([api.downloads(), api.health()]); setUsage(d.usage); setHealth(h); setOffline(false); };
  useEffect(() => {
    let alive = true;
    const load = () => { if (alive) void refresh().catch(() => { if (alive) setOffline(true); }); };
    load(); const timer = setInterval(load, 10000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  return <section className="pref-group" aria-label={tr('Место на диске', 'Disk space')}>
    <h2 className="pref-group-title">{tr('Место на диске', 'Disk space')}</h2>
    <div className="pref-card">
      <div className="pref-row"><div className="pref-text"><div className="pref-title">{tr('Скачанные оригиналы', 'Downloaded originals')}</div><div className="pref-desc">{tr('Сохраняются для офлайна. Очистка кэша их не удаляет.', 'Saved for offline playback. Clearing cache does not delete them.')}</div></div><a href="#/downloads" className="pref-control">{usage ? size(usage.pinnedBytes) : tr('Загрузки', 'Downloads')}</a></div>
      <div className="pref-row"><div className="pref-text"><div className="pref-title">{tr('Общий кэш звука', 'Shared audio cache')}</div><div className="pref-desc">{usage ? `${size(usage.cacheBytes)} · ${tr('предел', 'limit')} ${size(usage.limitBytes)}. ` : ''}{tr('Оригиналы и звук для переходов делят один лимит. Во время воспроизведения возможно временное превышение.', 'Originals and transition audio share one limit. Playback may temporarily exceed it.')}</div></div><select className="select" aria-label={tr('Общий лимит кэша звука', 'Shared audio cache limit')} disabled={!usage || busy} value={usage ? Math.round(usage.limitBytes / 1024 ** 2) : 512} onChange={async e => { setBusy(true); try { setUsage((await api.setCacheLimit(Number(e.target.value))).usage); } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); } }}>
        {[...new Set([512, 1024, 4096, 8192, ...(usage ? [Math.round(usage.limitBytes / 1024 ** 2)] : [])])].sort((a, b) => a - b).map(mb => <option key={mb} value={mb}>{size(mb * 1024 ** 2)}</option>)}
      </select></div>
      <div className="pref-row"><div className="pref-text"><div className="pref-title">{tr('Состав кэша', 'Cache breakdown')}</div><div className="pref-desc">{usage && health ? `${tr('Оригиналы', 'Originals')} · ${size(Math.max(0, usage.cacheBytes - (usage.pcmBytes ?? 0)))} · PCM · ${size(usage.pcmBytes ?? health.pcmCacheBytes)}. ` : ''}{tr('Текущий и следующий треки защищены.', 'Current and next tracks are protected.')}</div></div><button className="btn btn-ghost btn-sm" disabled={busy || !health} onClick={() => setAsk(true)}>{tr('Очистить кэш', 'Clear cache')}</button></div>
    </div>
    <p className="pref-footer" role="status">{offline ? tr('Не удалось обновить размер — сервер недоступен.', 'Could not refresh size — server unavailable.') : usage?.freeBytes != null ? tr(`Свободно на диске: ${size(usage.freeBytes)}. Очистка не затронет медиатеку, скачанные оригиналы, лайки и историю.`, `Free on disk: ${size(usage.freeBytes)}. Clearing will not affect your library, downloads, likes, or history.`) : tr('Медиатека, скачанные оригиналы, лайки и история сохраняются.', 'Your library, downloaded originals, likes, and history are preserved.')}</p>
    {ask && <ConfirmModal title={tr('Очистить временный кэш?', 'Clear temporary cache?')} text={tr('Удалятся временные оригиналы, PCM и планы переходов. Скачанная музыка останется. Звук, используемый сейчас, будет сохранён.', 'Temporary originals, PCM, and transition plans will be removed. Downloaded music stays. Audio currently playing is preserved.')} confirm={tr('Очистить', 'Clear')} onClose={() => setAsk(false)} onConfirm={async () => { setBusy(true); try { await Promise.all([api.clearAudioCache(), api.clearCache()]); await refresh(); toast(tr('Кэш очищен, скачанная музыка сохранена', 'Cache cleared, downloaded music preserved'), 'success'); } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); } }} />}
  </section>;
}
