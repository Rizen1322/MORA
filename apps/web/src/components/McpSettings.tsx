import { useEffect, useState } from 'react';
import { ArrowClockwise, Check, Copy, Plugs } from '@phosphor-icons/react';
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

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied((value) => (value === label ? null : value)), 1800);
      toast(`${label} скопирован`, 'success');
    } catch {
      toast('Не удалось скопировать в буфер обмена', 'error');
    }
  };

  if (failed) return <section className="mcp-settings" aria-label="MCP-сервер"><p className="small muted">Настройки MCP недоступны. Проверьте соединение с приложением.</p></section>;

  return (
    <section className="mcp-settings" aria-label="MCP-сервер">
      <div className="settings-section-head">
        <Plugs size={22} weight="duotone" aria-hidden="true" />
        <h3>MCP-сервер</h3>
      </div>
      <p className="small muted">
        Управление MORA из Claude Code и других MCP-клиентов: поиск по медиатеке и онлайн-источникам, запуск треков, очередь и сборка сета под настроение.
        Сервер работает только на этом компьютере; каждое действие выполняется открытым окном MORA.
      </p>
      {!config ? (
        <p className="small muted" role="status">Загружаем настройки…</p>
      ) : (
        <>
          <div className="setting">
            <div>
              <div style={{ fontWeight: 600 }}>Включить MCP-сервер</div>
              <div className="desc">Адрес <code>{config.endpoint}</code>. Пока сервер выключен, запросы к нему возвращают 404.</div>
            </div>
            <div className="setting-control">
              <Switch
                checked={config.enabled}
                disabled={busy}
                onChange={(v) => void save({ enabled: v }, v ? 'MCP-сервер включён' : 'MCP-сервер выключен')}
                label="MCP-сервер"
              />
            </div>
          </div>
          <div className="setting">
            <div>
              <div style={{ fontWeight: 600 }}>Токен доступа</div>
              <div className="desc">
                {config.token
                  ? 'Запросы принимаются только с этим токеном (Authorization: Bearer или X-MCP-Token).'
                  : 'Токен не задан: подключаться может любой процесс на этом компьютере, пока сервер включён.'}
              </div>
            </div>
            <div className="setting-control">
              <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void save({ regenerate: true }, 'Новый токен создан')}>
                <ArrowClockwise size={16} /> {config.hasToken ? 'Перегенерировать' : 'Сгенерировать'}
              </button>
            </div>
          </div>
          {config.token && (
            <div className="field">
              <label htmlFor="mcp-token">Токен</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input id="mcp-token" className="input" readOnly value={config.token} spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
                <button className="btn btn-ghost btn-sm" onClick={() => void copy(config.token!, 'Токен')} aria-label="Скопировать токен">
                  {copied === 'Токен' ? <Check size={16} /> : <Copy size={16} />}
                </button>
              </div>
            </div>
          )}
          <div className="field">
            <label htmlFor="mcp-endpoint">Адрес сервера</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input id="mcp-endpoint" className="input" readOnly value={config.endpoint} spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
              <button className="btn btn-ghost btn-sm" onClick={() => void copy(config.endpoint, 'Адрес')} aria-label="Скопировать адрес">
                {copied === 'Адрес' ? <Check size={16} /> : <Copy size={16} />}
              </button>
            </div>
          </div>
          <div className="setting">
            <div>
              <div style={{ fontWeight: 600 }}>Конфигурация Claude Code</div>
              <div className="desc">Вставьте в <code>.mcp.json</code> проекта или в пользовательский конфиг MCP-клиента.</div>
            </div>
            <div className="setting-control">
              <button className="btn btn-secondary btn-sm" disabled={!config.enabled} onClick={() => void copy(claudeCodeConfig(config), 'Конфигурация')}>
                {copied === 'Конфигурация' ? <Check size={16} /> : <Copy size={16} />} Скопировать
              </button>
            </div>
          </div>
          <pre className="json" aria-label="Конфигурация MCP для Claude Code">{claudeCodeConfig(config)}</pre>
          <p className="caption muted" role="status">
            {config.enabled
              ? config.token ? 'Сервер включён, доступ по токену.' : 'Сервер включён без токена — только этот компьютер.'
              : 'Сервер выключен.'}
          </p>
          {!config.enabled && <p className="caption muted">Чтобы включить, нужен хотя бы один открытый клиент MORA: команды воспроизведения выполняет он.</p>}
        </>
      )}
      {error && <p className="small error-text" role="alert">{error}</p>}
    </section>
  );
}
