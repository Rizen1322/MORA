import { ChartLine, ClockCounterClockwise, DownloadSimple, GearSix, Plugs, ShareNetwork, Waveform } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import type { MessageKey } from '../i18n/dictionary.ts';
import '../styles/prefs.css';

const SETTINGS_TABS: { href: string; path: string; labelKey: MessageKey; Icon: typeof GearSix; dividerBefore?: boolean }[] = [
  { href: '#/settings', path: '/settings', labelKey: 'settings.tabs.general', Icon: GearSix },
  { href: '#/settings/automix', path: '/settings/automix', labelKey: 'settings.tabs.automix', Icon: Waveform },
  { href: '#/settings/integrations', path: '/settings/integrations', labelKey: 'settings.tabs.integrations', Icon: ShareNetwork },
  { href: '#/downloads', path: '/downloads', labelKey: 'settings.tabs.downloads', Icon: DownloadSimple, dividerBefore: true },
  { href: '#/sources', path: '/sources', labelKey: 'settings.tabs.sources', Icon: Plugs },
  { href: '#/history', path: '/history', labelKey: 'settings.tabs.history', Icon: ClockCounterClockwise },
  { href: '#/diagnostics', path: '/diagnostics', labelKey: 'settings.tabs.diagnostics', Icon: ChartLine },
];
export const SETTINGS_PATHS = SETTINGS_TABS.map((t) => t.path);

/** Section switcher shown above Settings and the pages that moved into it from the sidebar. */
export function SettingsTabs({ path }: { path: string }) {
  const { t } = useT();
  return (
    <nav className="settings-tabs" aria-label={t('settings.tabs.label')}>
      {SETTINGS_TABS.map(({ href, path: p, labelKey, Icon, dividerBefore }) => (
        <span key={p} style={{ display: 'contents' }}>
          {dividerBefore && <span className="settings-tabs-divider" aria-hidden="true" />}
          <a href={href} aria-current={path === p || (p !== '/settings' && path.startsWith(`${p}/`)) ? 'page' : undefined}>
            <Icon size={18} aria-hidden="true" /> {t(labelKey)}
          </a>
        </span>
      ))}
    </nav>
  );
}
