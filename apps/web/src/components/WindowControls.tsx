import { desktop } from '../lib/desktop.ts';
import { useT } from '../i18n/index.ts';

export function WindowControls() {
  const { t } = useT();
  if (!desktop?.windowCommand) return null;
  return <div className="window-controls" aria-label={t('window.controls')}>
    <button aria-label={t('window.minimize')} title={t('window.minimizeTitle')} onClick={() => void desktop?.windowCommand?.('minimize')}><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M1 6.5h10" /></svg></button>
    <button className="window-maximize" aria-label={t('window.maximize')} title={t('window.maximizeTitle')} onClick={() => void desktop?.windowCommand?.('maximize')}><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9" /></svg></button>
    <button className="window-close" aria-label={t('window.close')} title={t('window.closeTitle')} onClick={() => void desktop?.windowCommand?.('close')}><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2l8 8M10 2l-8 8" /></svg></button>
  </div>;
}
