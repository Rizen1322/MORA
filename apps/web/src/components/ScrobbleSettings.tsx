import { useCallback, useEffect, useState } from 'react';
import { useT } from '../i18n/index.ts';
import { Switch } from './common.tsx';

/**
 * Self-contained scrobbling settings block for the Settings page.
 * Server-side module: apps/server/src/scrobble. Secrets are write-only: they are sent to
 * the API but the API only answers with "stored / not stored", never with the value.
 */

interface MaskedLastfm {
  enabled: boolean;
  configured: boolean;
  username: string;
  hasApiKey: boolean;
  hasApiSecret: boolean;
  hasSessionKey: boolean;
}

interface MaskedListenbrainz {
  enabled: boolean;
  configured: boolean;
  user: string;
  hasToken: boolean;
}

interface MaskedConfig {
  enabled: boolean;
  lastfm: MaskedLastfm;
  listenbrainz: MaskedListenbrainz;
}

interface ScrobbleStatus {
  enabled: boolean;
  lastfmConfigured: boolean;
  listenbrainzConfigured: boolean;
  lastfm: { enabled: boolean; configured: boolean; username: string | null };
  listenbrainz: { enabled: boolean; configured: boolean; user: string | null };
  active: number;
  pending: number;
  lastError: string | null;
  lastErrorAt: number | null;
}

interface ConfigResponse {
  config: MaskedConfig;
  status: ScrobbleStatus;
}

interface ServiceTest {
  configured: boolean;
  ok: boolean;
  message: string;
}

interface TestReport {
  ok: boolean;
  lastfm: ServiceTest;
  listenbrainz: ServiceTest;
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) throw new Error((data as { error?: string } | null)?.error ?? `Ошибка сервера (${response.status})`);
  return data as T;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function Field(props: { id: string; label: string; value: string; placeholder: string; hint?: string; onChange: (value: string) => void }) {
  return (
    <div className="field">
      <label htmlFor={props.id}>{props.label}</label>
      <input
        id={props.id}
        className="input"
        type="password"
        autoComplete="off"
        spellCheck={false}
        value={props.value}
        placeholder={props.placeholder}
        onChange={(event) => props.onChange(event.target.value)}
      />
      {props.hint && <span className="caption muted">{props.hint}</span>}
    </div>
  );
}

export function ScrobbleSettings() {
  const { t } = useT();
  const [data, setData] = useState<ConfigResponse | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [sessionKey, setSessionKey] = useState('');
  const [listenbrainzToken, setListenbrainzToken] = useState('');
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [test, setTest] = useState<TestReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await request<ConfigResponse>('GET', '/api/scrobble/config'));
      setError(null);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const clearSecrets = () => {
    setApiKey('');
    setApiSecret('');
    setSessionKey('');
    setListenbrainzToken('');
  };

  const putConfig = async (body: unknown, options: { clearSecrets?: boolean } = {}) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await request<{ ok: boolean; config: MaskedConfig; status: ScrobbleStatus }>('PUT', '/api/scrobble/config', body);
      setData({ config: result.config, status: result.status });
      if (options.clearSecrets) clearSecrets();
      setMessage(t('scrobble.saved'));
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    if (!data) return;
    const lastfm: Record<string, unknown> = { enabled: data.config.lastfm.enabled };
    if (apiKey.trim()) lastfm.apiKey = apiKey.trim();
    if (apiSecret.trim()) lastfm.apiSecret = apiSecret.trim();
    if (sessionKey.trim()) lastfm.sessionKey = sessionKey.trim();
    const listenbrainz: Record<string, unknown> = { enabled: data.config.listenbrainz.enabled };
    if (listenbrainzToken.trim()) listenbrainz.token = listenbrainzToken.trim();
    void putConfig({ enabled: data.config.enabled, lastfm, listenbrainz }, { clearSecrets: true });
  };

  const startLastfm = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await request<{ token: string; url: string }>('POST', '/api/scrobble/lastfm/token');
      setAuthToken(result.token);
      setAuthUrl(result.url);
      setMessage(t('scrobble.lastfmHint'));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const finishLastfm = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await request<{ ok: boolean; username: string }>('POST', '/api/scrobble/lastfm/session', {
        ...(authToken ? { token: authToken } : {}),
      });
      setAuthToken(null);
      setAuthUrl(null);
      setMessage(result.username ? t('scrobble.lastfmConnectedAs', { username: result.username }) : t('scrobble.lastfmConnected'));
      await load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const runTest = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setTest(await request<TestReport>('POST', '/api/scrobble/test'));
      await load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  if (!data) {
    return (
      <div className="setting">
        <div>
          <div style={{ fontWeight: 600 }}>{t('scrobble.title')}</div>
          <div className="desc">{error ? t('scrobble.loadError', { error }) : t('scrobble.loading')}</div>
        </div>
      </div>
    );
  }

  const { config, status } = data;

  return (
    <>
      <div className="setting">
        <div>
          <div style={{ fontWeight: 600 }}>{t('scrobble.title')}</div>
          <div className="desc">{t('scrobble.desc')}</div>
        </div>
        <div className="setting-control">
          <Switch checked={config.enabled} onChange={(checked) => void putConfig({ enabled: checked })} label={t('scrobble.enableAria')} disabled={busy} />
        </div>
      </div>

      <div className="setting">
        <div>
          <div style={{ fontWeight: 600 }}>Last.fm</div>
          <div className="desc">
            {config.lastfm.configured
              ? t('scrobble.lastfmStatusConnected', { user: status.lastfm.username ? ` (${status.lastfm.username})` : '' }) + (config.lastfm.enabled ? '' : t('scrobble.sendDisabled'))
              : t('scrobble.lastfmStatusPrompt')}
          </div>
        </div>
        <div className="setting-control">
          {config.enabled && config.lastfm.configured && <Switch checked={config.lastfm.enabled} onChange={(checked) => void putConfig({ lastfm: { enabled: checked } })} label={t('scrobble.lastfmSendAria')} disabled={busy} />}
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void startLastfm()}>
            {t('scrobble.lastfmSignIn')}
          </button>
        </div>
      </div>

      <div style={{ display: 'grid', gap: 12, padding: '4px 16px 14px' }}>
        <Field
          id="scrobble-lastfm-key"
          label={t('scrobble.lastfmKeyLabel')}
          value={apiKey}
          placeholder={config.lastfm.hasApiKey ? t('scrobble.secretStored') : t('scrobble.lastfmKeyPlaceholder')}
          onChange={setApiKey}
        />
        <Field
          id="scrobble-lastfm-secret"
          label={t('scrobble.lastfmSecretLabel')}
          value={apiSecret}
          placeholder={config.lastfm.hasApiSecret ? t('scrobble.secretStored') : t('scrobble.lastfmSecretPlaceholder')}
          onChange={setApiSecret}
        />
        <Field
          id="scrobble-lastfm-session"
          label={t('scrobble.lastfmSessionLabel')}
          value={sessionKey}
          placeholder={config.lastfm.hasSessionKey ? t('scrobble.secretStored') : t('scrobble.lastfmSessionPlaceholder')}
          hint={t('scrobble.lastfmSessionHint')}
          onChange={setSessionKey}
        />
      </div>

      <div className="setting">
        <div>
          <div style={{ fontWeight: 600 }}>ListenBrainz</div>
          <div className="desc">
            {config.listenbrainz.configured
              ? t('scrobble.lbStatusSaved', { user: status.listenbrainz.user ? ` · ${status.listenbrainz.user}` : '' }) + (config.listenbrainz.enabled ? '' : t('scrobble.sendDisabled'))
              : t('scrobble.lbStatusPrompt')}
          </div>
        </div>
        <div className="setting-control">
          {config.enabled && config.listenbrainz.configured && <Switch checked={config.listenbrainz.enabled} onChange={(checked) => void putConfig({ listenbrainz: { enabled: checked } })} label={t('scrobble.lbSendAria')} disabled={busy} />}
        </div>
      </div>

      <div style={{ display: 'grid', gap: 12, padding: '4px 16px 14px' }}>
        <Field
          id="scrobble-listenbrainz-token"
          label={t('scrobble.lbTokenLabel')}
          value={listenbrainzToken}
          placeholder={config.listenbrainz.hasToken ? t('scrobble.secretStored') : t('scrobble.lbTokenPlaceholder')}
          onChange={setListenbrainzToken}
        />
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: '4px 16px 10px' }}>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={submit}>
          {t('common.save')}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void runTest()}>
          {t('scrobble.test')}
        </button>
        {authUrl && (
          <a className="btn btn-secondary btn-sm" href={authUrl} target="_blank" rel="noreferrer">
            {t('scrobble.openLastfm')}
          </a>
        )}
        {(authToken || authUrl) && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void finishLastfm()}>
            {t('scrobble.finishLastfm')}
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void load()}>
          {t('common.refresh')}
        </button>
      </div>

      <div style={{ display: 'grid', gap: 6, padding: '2px 16px 14px' }}>
        <p className="caption muted">
          {config.enabled && (status.lastfmConfigured || status.listenbrainzConfigured) ? t('scrobble.statusOn') : t('scrobble.statusOff')} · {t('scrobble.pending', { count: status.pending })}
          {status.active > 0 ? ` · ${t('scrobble.active', { count: status.active })}` : ''}
        </p>
        {test && (
          <p className="caption muted">
            Last.fm: {test.lastfm.ok ? '✓' : '—'} {test.lastfm.message} · ListenBrainz: {test.listenbrainz.ok ? '✓' : '—'} {test.listenbrainz.message}
          </p>
        )}
        {status.lastError && (
          <p className="caption" style={{ color: 'var(--danger)' }}>
            {t('scrobble.lastError', { error: status.lastError })}
          </p>
        )}
        {message && <p className="caption muted">{message}</p>}
        {error && (
          <p className="caption" style={{ color: 'var(--danger)' }}>
            {error}
          </p>
        )}
      </div>
    </>
  );
}
