import { useEffect, useState } from 'react';
import { ArrowClockwise, Check, Copy, Plugs } from '@phosphor-icons/react';
import { useT } from '../i18n/index.ts';
import { useApp } from '../store/app.ts';
import { Switch } from './common.tsx';

/**
 * Self-contained MCP server settings: enable/disable, access token, endpoint and a
 * ready-to-paste Claude Code config. The lead imports this into the settings page.
 */
interface McpConfigState {
  enabled: boolean;
  hasToken: boolean;
  token: string | null;
  endpoint: string;
  protocolVersion: string;
}

async function requestConfig(method: 'GET' | 'PUT', body?: unknown): Promise<McpConfigState> {
  const response = await fetch('/api/mcp/config', {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) throw new Error((data as { error?: string } | null)?.error ?? `Ошибка сервера (${response.status})`);
  return data as McpConfigState;
}

function claudeCodeConfig(config: McpConfigState): string {
  return JSON.stringify(
    {
      mcpServers: {
        mora: {
          type: 'http',
          url: config.endpoint,
          ...(config.token ? { headers: { Authorization: `Bearer ${config.token}` } } : {}),
        },
      },
    },
    null,
    2,
  );
}

export function McpSettings() {
  const { t } = useT();
  const toast = useApp((st) => st.toast);
  const [config, setConfig] = useState<McpConfigState | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    requestConfig('GET')
      .then((next) => { if (alive) setConfig(next); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, []);

  const save = async (patch: { enabled?: boolean; token?: string | null; regenerate?: boolean }, message: string) => {
    setBusy(true);
    setError('');
    try {
      const next = await requestConfig('PUT', patch);
      setConfig(next);
      toast(message, 'success');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const copy = async (text: string, labelKey: 'token' | 'address' | 'config') => {
    const label = labelKey === 'token' ? t('mcp.copyTokenName') : labelKey === 'address' ? t('mcp.copyAddressName') : t('mcp.copyConfigName');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(labelKey);
      setTimeout(() => setCopied((value) => (value === labelKey ? null : value)), 1800);
      toast(t('mcp.copiedToast', { label }), 'success');
    } catch {
      toast(t('mcp.copyError'), 'error');
    }
  };

  if (failed) return <section className="mcp-settings" aria-label={t('mcp.title')}><p className="small muted">{t('mcp.unavailable')}</p></section>;

  return (
    <section className="mcp-settings" aria-label={t('mcp.title')}>
      <div className="settings-section-head">
        <Plugs size={22} weight="duotone" aria-hidden="true" />
        <h3>{t('mcp.title')}</h3>
      </div>
      <p className="small muted">{t('mcp.desc')}</p>
      {!config ? (
        <p className="small muted" role="status">{t('mcp.loading')}</p>
      ) : (
        <>
          <div className="setting">
            <div>
              <div style={{ fontWeight: 600 }}>{t('mcp.enableTitle')}</div>
              <div className="desc">{t('mcp.enableDesc', { endpoint: config.endpoint })}</div>
            </div>
            <div className="setting-control">
              <Switch
                checked={config.enabled}
                disabled={busy}
                onChange={(v) => void save({ enabled: v }, v ? t('mcp.enabledToast') : t('mcp.disabledToast'))}
                label={t('mcp.title')}
              />
            </div>
          </div>
          <div className="setting">
            <div>
              <div style={{ fontWeight: 600 }}>{t('mcp.tokenTitle')}</div>
              <div className="desc">
                {config.token ? t('mcp.tokenWithAuth') : t('mcp.tokenOpen')}
              </div>
            </div>
            <div className="setting-control">
              <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void save({ regenerate: true }, t('mcp.tokenCreated'))}>
                <ArrowClockwise size={16} /> {config.hasToken ? t('mcp.tokenRegenerate') : t('mcp.tokenGenerate')}
              </button>
            </div>
          </div>
          {config.token && (
            <div className="field">
              <label htmlFor="mcp-token">{t('mcp.tokenLabel')}</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input id="mcp-token" className="input" readOnly value={config.token} spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
                <button className="btn btn-ghost btn-sm" onClick={() => void copy(config.token!, 'token')} aria-label={t('mcp.tokenCopyAria')}>
                  {copied === 'token' ? <Check size={16} /> : <Copy size={16} />}
                </button>
              </div>
            </div>
          )}
          <div className="field">
            <label htmlFor="mcp-endpoint">{t('mcp.endpointLabel')}</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input id="mcp-endpoint" className="input" readOnly value={config.endpoint} spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
              <button className="btn btn-ghost btn-sm" onClick={() => void copy(config.endpoint, 'address')} aria-label={t('mcp.endpointCopyAria')}>
                {copied === 'address' ? <Check size={16} /> : <Copy size={16} />}
              </button>
            </div>
          </div>
          <div className="setting">
            <div>
              <div style={{ fontWeight: 600 }}>{t('mcp.configTitle')}</div>
              <div className="desc">{t('mcp.configDesc')}</div>
            </div>
            <div className="setting-control">
              <button className="btn btn-secondary btn-sm" disabled={!config.enabled} onClick={() => void copy(claudeCodeConfig(config), 'config')}>
                {copied === 'config' ? <Check size={16} /> : <Copy size={16} />} {t('mcp.configCopy')}
              </button>
            </div>
          </div>
          <pre className="json" aria-label={t('mcp.configAria')}>{claudeCodeConfig(config)}</pre>
          <p className="caption muted" role="status">
            {config.enabled
              ? config.token ? t('mcp.statusOnToken') : t('mcp.statusOnLocal')
              : t('mcp.statusOff')}
          </p>
          {!config.enabled && <p className="caption muted">{t('mcp.openClientHint')}</p>}
        </>
      )}
      {error && <p className="small error-text" role="alert">{error}</p>}
    </section>
  );
}
