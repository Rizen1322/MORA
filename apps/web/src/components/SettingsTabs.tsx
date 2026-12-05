import { ChartLine, ClockCounterClockwise, DownloadSimple, GearSix, Plugs, Waveform } from '@phosphor-icons/react';
import '../styles/prefs.css';

const SETTINGS_TABS = [
  { href: '#/settings', path: '/settings', label: 'Основные', Icon: GearSix },
  { href: '#/settings/automix', path: '/settings/automix', label: 'AutoMix', Icon: Waveform },
  { href: '#/downloads', path: '/downloads', label: 'Загрузки', Icon: DownloadSimple },
  { href: '#/sources', path: '/sources', label: 'Источники', Icon: Plugs },
  { href: '#/history', path: '/history', label: 'История', Icon: ClockCounterClockwise },
  { href: '#/diagnostics', path: '/diagnostics', label: 'Диагностика', Icon: ChartLine },
];
export const SETTINGS_PATHS = SETTINGS_TABS.map((t) => t.path);

/** Section switcher shown above Settings and the pages that moved into it from the sidebar. */
export function SettingsTabs({ path }: { path: string }) {
  return (
    <nav className="settings-tabs" aria-label="Разделы настроек">
      {SETTINGS_TABS.map(({ href, path: p, label, Icon }) => (
        <a key={p} href={href} aria-current={path === p || (p !== '/settings' && path.startsWith(`${p}/`)) ? 'page' : undefined}>
          <Icon size={18} aria-hidden="true" /> {label}
        </a>
      ))}
    </nav>
  );
}
