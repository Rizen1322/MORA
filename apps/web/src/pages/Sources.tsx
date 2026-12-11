import { desktop, YANDEX_TOKEN_URL } from '../lib/desktop.ts';
import { useEffect, useRef, useState } from 'react';
import { ArrowClockwise, MagnifyingGlass, Plus, Check, ArrowSquareOut, Play, SpinnerGap, Heart, SpotifyLogo } from '@phosphor-icons/react';
import { addBatch } from '../lib/batchImport.ts';
import { api, type ExternalTrack, type ProviderInfo, type SpotifyStatus } from '../lib/api.ts';
import { fmtTime } from '../lib/format.ts';
import { controller, useApp } from '../store/app.ts';
import { Cover } from '../components/common.tsx';
import { ImportActions } from '../components/ImportActions.tsx';
import { YandexLikesImport } from '../components/YandexLikesImport.tsx';
import { YandexIntegrationSettings } from '../components/YandexIntegrationSettings.tsx';
import { useT } from '../i18n/index.ts';
import '../styles/prefs.css';

function TokenLink({ className, children }: { className?: string; children: React.ReactNode }) {
  const { tr } = useT();
  const toast = useApp(s => s.toast);
  return <a className={className} href={YANDEX_TOKEN_URL} target="_blank" rel="noreferrer noopener" onClick={event => {
    if (!desktop?.openYandexToken) return;
    event.preventDefault();
    void desktop.openYandexToken().catch(() => toast(tr(`Открой адрес вручную: ${YANDEX_TOKEN_URL}`, `Open the address manually: ${YANDEX_TOKEN_URL}`), 'error'));
  }}>{children}</a>;
}

const STATUS: Record<ProviderInfo['status'], { label: string; enLabel: string; cls: string }> = {
  connected: { label: 'Подключено', enLabel: 'Connected', cls: 'ok' },
  needs_credentials: { label: 'Требуется подключение', enLabel: 'Sign in required', cls: '' },
  unavailable: { label: 'Недоступно', enLabel: 'Unavailable', cls: 'warn' },
  not_supported: { label: 'Не поддерживается', enLabel: 'Unsupported', cls: 'warn' },
  error: { label: 'Ошибка', enLabel: 'Error', cls: 'warn' },
  disabled: { label: 'Выключено', enLabel: 'Disabled', cls: '' },
};

const CAP_LABEL: [keyof ProviderInfo['capabilities'], string, string][] = [
  ['search', 'поиск', 'search'],
  ['library', 'медиатека', 'library'],
  ['recommendations', 'рекомендации', 'recommendations'],
  ['playback', 'воспроизведение', 'playback'],
  ['seek', 'перемотка', 'seek'],
  ['pcm', 'PCM', 'PCM'],
  ['analysis', 'анализ', 'analysis'],
  ['mixing', 'AutoMix', 'AutoMix'],
];

export function SourcesPage() {
  const { tr } = useT();
  const providers = useApp((s) => s.providers);
  const load = useApp((s) => s.loadProviders);
  const [busy, setBusy] = useState(false);
  const [spotify, setSpotify] = useState<SpotifyStatus | null>();
  const checkSpotify = async () => {
    if (!desktop?.openSpotifyUrl) return;
    try { setSpotify(await api.spotifyStatus()); }
    catch { setSpotify(null); }
  };
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void checkSpotify(); }, []);
  const order = ['yandex', 'local', 'youtube', 'soundcloud'];
  const available = order.map((id) => providers.find((p) => p.id === id)).filter((p): p is ProviderInfo => !!p);
  const connected = available.filter((p) => p.status === 'connected').length + Number(!!spotify?.connected);
  const total = available.length + Number(!!desktop?.openSpotifyUrl);
  const spotifyLabel = spotify === undefined ? tr('Проверяем…', 'Checking…')
    : spotify === null ? tr('Недоступно', 'Unavailable')
    : spotify.connected ? tr('Вход выполнен', 'Signed in')
    : spotify.pending ? tr('Ожидает входа', 'Awaiting sign-in') : tr('Требуется подключение', 'Sign in required');
  const yandex = providers.find((p) => p.id === 'yandex');
  return (
    <div className="main-inner prefs-page">
      <h1 className="page-title">{tr('Источники', 'Sources')}</h1>
      <p className="page-intro">{tr('Подключайте музыкальные сервисы и добавляйте файлы в медиатеку.', 'Connect music services and add files to your library.')}</p>
      {yandex && !yandex.requiresNativeConnection && yandex.status !== 'connected' && (
        <div className="src-token-callout">
          <div>
            <strong>{tr('Подключение Яндекс Музыки', 'Connect Yandex Music')}</strong>
            <span>{tr('Нужен OAuth-токен. Откройте страницу токена, войдите в аккаунт и скопируйте ', 'An OAuth token is required. Open the token page, sign in, and copy ')}<code>access_token</code>.</span>
          </div>
          <TokenLink className="btn btn-secondary btn-sm">
            {tr('Получить токен', 'Get token')} <ArrowSquareOut size={14} aria-hidden="true" />
          </TokenLink>
        </div>
      )}
      <div className="src-toolbar">
        <span className="small muted tnum" role="status">{available.length ? tr(`Подключено ${connected} из ${total}`, `Connected ${connected} of ${total}`) : tr('Проверяем источники…', 'Checking sources…')}</span>
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await Promise.all([load(true), checkSpotify()]);
            setBusy(false);
          }}
        >
          <ArrowClockwise size={16} aria-hidden="true" /> {busy ? tr('Проверяю…', 'Checking…') : tr('Проверить подключения', 'Check connections')}
        </button>
      </div>
      <div className="src-grid">
        {desktop?.openSpotifyUrl && <article className="src-card src-card-primary" aria-labelledby="src-spotify">
          <header className="src-head">
            <div className="src-title source-service-title">
              <SpotifyLogo size={24} aria-hidden="true" />
              <div><h2 id="src-spotify">Spotify</h2><p className="src-meta">{tr('Официальный API', 'Official API')}</p></div>
            </div>
            <span className={'src-status' + (spotify?.connected ? ' ok' : spotify === null ? ' warn' : '')}><i aria-hidden="true" />{spotifyLabel}</span>
          </header>
          <p className="src-text">{tr('Поиск, плейлисты и любимые треки. Для воспроизведения нужен Spotify Premium.', 'Search, playlists, and liked tracks. Spotify Premium is required for playback.')}</p>
          <div className="src-actions"><a className="btn btn-primary" href="#/sources/spotify">
            {spotify?.connected ? tr('Открыть каталог Spotify', 'Open Spotify catalog') : tr('Подключить Spotify', 'Connect Spotify')}
          </a></div>
        </article>}
        {available.map((p) => (
          <SourceCard key={p.id} p={p} />
        ))}
      </div>
    </div>
  );
}

function SourceCard({ p }: { p: ProviderInfo }) {
  const { tr } = useT();
  const toast = useApp((s) => s.toast);
  const load = useApp((s) => s.loadProviders);
  const importLikes = useApp((s) => s.settings?.yandex.importLikes !== false);
  const [form, setForm] = useState<Record<string, string>>(() => ({ ...p.config }));
  const [open, setOpen] = useState(false);
  const [browse, setBrowse] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const st = STATUS[p.status];
  const connectable = !p.requiresNativeConnection && p.configFields.length > 0;
  const openNative = p.requiresNativeConnection && typeof window !== 'undefined' ? window.moraOpenYandexSources : undefined;
  const manageNative = () => void openNative?.().catch((e: Error) => toast(e.message, 'error'));

  const connect = async () => {
    setBusy(true);
    setErr(null);
    const config: Record<string, string> = {};
    const secret: Record<string, string> = {};
    for (const f of p.configFields) (f.secret ? secret : config)[f.key] = form[f.key] ?? '';
    try {
      await api.connectProvider(p.id, config, secret);
      toast(`${p.name}: ${tr('подключено', 'connected')}`, 'success');
      setOpen(false);
      await load(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
      // never keep secrets in component state longer than needed
      setForm((f) => Object.fromEntries(Object.entries(f).filter(([k]) => !p.configFields.find((x) => x.key === k)?.secret)));
    }
  };

  const isConnected = p.status === 'connected';
  const searchable = isConnected && p.capabilities.search && p.id !== 'local';
  return (
    <article className={`src-card ${p.id === 'yandex' ? 'src-card-primary' : ''}`} aria-labelledby={`src-${p.id}`}>
      <header className="src-head">
        <div className="src-title">
          <h2 id={`src-${p.id}`}>{p.name}</h2>
          <div className="src-meta">
            {p.account ?? (p.id === 'local' ? tr('На этом устройстве', 'On this device') : p.official ? tr('Официальный API', 'Official API') : tr('Неофициальный API', 'Unofficial API'))}
          </div>
        </div>
        <span className={`src-status ${st.cls}`}><i aria-hidden="true" />{tr(st.label, st.enLabel)}</span>
      </header>
      {p.statusText && <p className="src-text">{p.statusText}</p>}

      {/* One main action per source; everything else lives under «Подробнее». */}
      {p.id === 'local' ? <ImportActions compact />
        : openNative && !isConnected ? <div className="src-actions"><button className="btn btn-primary" onClick={manageNative}>{tr('Управлять подключением', 'Manage connection')}</button></div>
        : connectable && !isConnected ? <div className="src-actions"><button className="btn btn-primary" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? tr('Скрыть', 'Hide') : tr('Подключить', 'Connect')}</button></div>
        : p.id === 'yandex' && isConnected ? <div className="src-actions"><a className="btn btn-primary" href="#/yandex">{tr('Открыть каталог Яндекса', 'Open Yandex catalog')}</a></div>
        : searchable ? <div className="src-actions"><button className="btn btn-secondary" onClick={() => setBrowse(!browse)} aria-expanded={browse}><MagnifyingGlass size={17} aria-hidden="true" /> {browse ? tr('Скрыть поиск', 'Hide search') : tr('Найти треки', 'Find tracks')}</button></div>
        : null}

      {open && !isConnected && (
        <form
          className="src-form"
          onSubmit={(e) => {
            e.preventDefault();
            void connect();
          }}
          autoComplete="off"
        >
          {p.configFields.map((f) => (
            <div className="field" key={f.key}>
              <label htmlFor={`${p.id}-${f.key}`}>{f.label}</label>
              <input
                id={`${p.id}-${f.key}`}
                className="input"
                type={f.type === 'password' ? 'password' : f.type === 'url' ? 'url' : 'text'}
                placeholder={f.placeholder ?? (f.secret && p.hasSecret ? tr('сохранён (оставьте пустым)', 'saved (leave blank)') : '')}
                value={form[f.key] ?? ''}
                autoComplete="off"
                onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
              />
              {f.help && <span className="caption dim">{f.help}</span>}
              {p.id === 'yandex' && f.key === 'token' && (
                <TokenLink className="src-token-link">
                  {tr('Получить токен Яндекс Музыки', 'Get Yandex Music token')} <ArrowSquareOut size={12} aria-hidden="true" />
                </TokenLink>
              )}
            </div>
          ))}
          {err && <div className="small error-text" role="alert">{err}</div>}
          <div>
            <button className="btn btn-primary" disabled={busy}>
              {busy ? tr('Проверяю…', 'Verifying…') : tr('Проверить и сохранить', 'Verify and save')}
            </button>
          </div>
        </form>
      )}
      {isConnected && p.id === 'yandex' && <YandexIntegrationSettings />}
      {isConnected && p.id === 'yandex' && importLikes && <YandexLikesImport />}
      {searchable && (p.id === 'yandex' || browse) && <ProviderBrowser p={p} />}

      <details className="src-more">
        <summary>{tr('Подробнее', 'Details')}</summary>
        <div className="caps" aria-label={tr('Возможности', 'Capabilities')}>
          {CAP_LABEL.map(([k, l, enL]) => (
            <span key={k} className={`cap ${p.capabilities[k] ? 'yes' : ''}`}>
              {p.capabilities[k] ? '✓ ' : '× '}
              {tr(l, enL)}
            </span>
          ))}
          <span className="cap yes">{tr('кэш:', 'cache:')} {p.capabilities.caching === 'persistent' ? tr('постоянный', 'persistent') : p.capabilities.caching === 'session' ? tr('до перезапуска', 'session') : tr('нет', 'none')}</span>
        </div>
        {p.notes.length > 0 && <ul className="notes">
          {p.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>}
        {p.docs.length > 0 && (
          <div className="src-docs">
            {p.docs.map((d) => (
              <a key={d} href={d} target="_blank" rel="noreferrer noopener">
                {new URL(d).host}
                <ArrowSquareOut size={12} aria-hidden="true" />
              </a>
            ))}
            {p.id === 'yandex' && !p.requiresNativeConnection && (
              <TokenLink>
                {tr('Получить токен', 'Get token')}
                <ArrowSquareOut size={12} aria-hidden="true" />
              </TokenLink>
            )}
          </div>
        )}
        {openNative && isConnected && <button className="btn btn-ghost btn-sm" onClick={manageNative}>{tr('Управлять подключением', 'Manage connection')}</button>}
        {connectable && isConnected && (
          <button
            className="btn btn-ghost btn-sm src-disconnect"
            onClick={async () => {
              await api.disconnectProvider(p.id);
              await load(true);
              toast(`${p.name}: ${tr('отключено', 'disconnected')}`);
            }}
          >
            {tr('Отключить', 'Disconnect')}
          </button>
        )}
      </details>
    </article>
  );
}
function ProviderBrowser({ p }: { p: ProviderInfo }) {
  const { tr } = useT();
  const searchRevision = useRef(0);
  const [q, setQ] = useState('');
  const [items, setItems] = useState<ExternalTrack[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<Map<string, string>>(new Map());
  const [preparing, setPreparing] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batch, setBatch] = useState<{ done: number; total: number; failed: number } | null>(null);
  const cancel = useRef(false);
  const toast = useApp((s) => s.toast);
  const selectable = (items ?? []).filter((t) => t.playable);
  const allSelected = selectable.length > 0 && selectable.every((t) => selected.has(t.externalId));
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const runBatch = async (like: boolean) => {
    const chosen = selectable.filter((t) => selected.has(t.externalId));
    if (!chosen.length) return;
    cancel.current = false;
    setBatch({ done: 0, total: chosen.length, failed: 0 });
    const byKey = new Map(chosen.map((t) => [t.externalId, t]));
    const r = await addBatch(chosen.map((t) => ({ key: t.externalId, trackId: t.libraryTrackId ?? added.get(t.externalId) ?? null })), like, {
      importOne: async ({ key }) => {
        setPreparing((s) => new Set(s).add(key));
        try {
          const { trackId } = await api.providerImport(p.id, byKey.get(key)!);
          setAdded((s) => new Map(s).set(key, trackId));
          return trackId;
        } finally {
          setPreparing((s) => { const n = new Set(s); n.delete(key); return n; });
        }
      },
      // Tracks liked in the service arrive liked; asking the server avoids a second like there.
      isLiked: async (id) => (await api.track(id)).reaction > 0,
      like: async (id) => { await api.react(id, 1); },
      onProgress: setBatch,
      cancelled: () => cancel.current,
    });
    let orderError = '';
    if (like && r.added.length) {
      try { await api.orderFavorites([...new Set(r.added)]); }
      catch (error) { orderError = tr(` Не удалось сохранить порядок: ${(error as Error).message}`, ` Failed to save order: ${(error as Error).message}`); }
    }
    setBatch(null);
    setSelected(new Set());
    await useApp.getState().loadLibrary();
    const what = like ? tr(`в Любимое: ${r.added.length}`, `to Favorites: ${r.added.length}`) : tr(`в медиатеку: ${r.added.length}`, `to library: ${r.added.length}`);
    toast(tr(`Добавлено ${what}${r.failed ? `, не удалось: ${r.failed}${r.error ? ` (${r.error})` : ''}` : ''}${cancel.current ? ' (остановлено)' : ''}${orderError}`, `Added ${what}${r.failed ? `, failed: ${r.failed}${r.error ? ` (${r.error})` : ''}` : ''}${cancel.current ? ' (stopped)' : ''}${orderError}`), r.failed || orderError ? 'error' : 'success');
  };
  const search = async (query: string) => {
    const revision = ++searchRevision.current;
    setBusy(true);
    setErr(null);
    try {
      const result = await api.providerSearch(p.id, query);
      if (revision === searchRevision.current) setItems(result.items);
    } catch (e) {
      if (revision === searchRevision.current) setErr((e as Error).message);
    } finally {
      if (revision === searchRevision.current) setBusy(false);
    }
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--line)', paddingTop: 12 }}>
      <form
        className="search"
        onSubmit={(e) => {
          e.preventDefault();
          void search(q);
        }}
      >
        <MagnifyingGlass size={18} />
        <input type="search" placeholder={p.id === 'yandex' ? tr('Название, исполнитель или ссылка на трек', 'Track title, artist, or link') : tr(`Поиск в ${p.name}`, `Search in ${p.name}`)} value={q} onChange={(e) => setQ(e.target.value)} aria-label={tr(`Поиск в ${p.name}`, `Search in ${p.name}`)} />
      </form>
      <div>
        <button className="btn btn-ghost btn-sm" onClick={() => void search('')} disabled={busy}>
          {busy ? tr('Загружаю…', 'Loading…') : p.id === 'yandex' ? tr('Мои любимые треки', 'My liked tracks') : tr('Показать подборку', 'Show picks')}
        </button>
      </div>
      {err && <div className="small" style={{ color: 'var(--danger)' }}>{err}</div>}
      {items && items.length === 0 && <div className="small muted">{tr('Ничего не найдено.', 'Nothing found.')}</div>}
      {p.id === 'yandex' && <p className="caption dim" style={{ margin: 0 }}>{tr('Добавление подготавливает полный трек. Анализ и вокальная партия обрабатываются в фоне; после этого доступно DJ-сведение.', 'Adding prepares the full track. Analysis and vocal stems run in the background; DJ mixing becomes available once ready.')}</p>}
      {selectable.length > 0 && (
        <div className="source-batch">
          <label className="source-check">
            <input type="checkbox" checked={allSelected} disabled={!!batch} onChange={() => setSelected(allSelected ? new Set() : new Set(selectable.map((t) => t.externalId)))} />
            {tr('Выбрать все', 'Select all')}
          </label>
          {batch ? (
            <>
              <span className="small muted tnum" role="status">{tr(`Добавляю ${batch.done} из ${batch.total}${batch.failed ? ` · ошибок ${batch.failed}` : ''}`, `Adding ${batch.done} of ${batch.total}${batch.failed ? ` · errors ${batch.failed}` : ''}`)}</span>
              <button className="btn btn-ghost btn-sm" onClick={() => { cancel.current = true; }}>{tr('Остановить', 'Stop')}</button>
            </>
          ) : (
            <>
              <button className="btn btn-secondary btn-sm" disabled={!selected.size} onClick={() => void runBatch(false)}><Plus size={16} /> {tr('В медиатеку', 'Add to library')}{selected.size ? ` · ${selected.size}` : ''}</button>
              <button className="btn btn-ghost btn-sm" disabled={!selected.size} onClick={() => void runBatch(true)} title={tr('Уже отмеченные в источнике треки не отмечаются там повторно', 'Tracks already liked in the source are not liked there again')}><Heart size={16} /> {tr('В Любимое', 'Add to Favorites')}</button>
            </>
          )}
        </div>
      )}
      <div className="source-results" role="list" aria-label={tr(`Треки: ${p.name}`, `Tracks: ${p.name}`)}>
      {items?.map((t) => {
        const readyId = t.libraryTrackId ?? added.get(t.externalId);
        const inLib = !!readyId;
        const pending = preparing.has(t.externalId);
        return (
          <div key={t.externalId} role="listitem" className="q-item" style={{ gridTemplateColumns: readyId ? '20px 40px minmax(0,1fr) auto auto' : '20px 40px minmax(0,1fr) auto' }}>
            <input type="checkbox" className="source-row-check" aria-label={tr(`Выбрать: ${t.title}`, `Select: ${t.title}`)} checked={selected.has(t.externalId)} disabled={!t.playable || !!batch} onChange={() => toggle(t.externalId)} />
            <Cover url={t.coverUrl} seed={t.externalId} size={40} />
            <div style={{ minWidth: 0 }}>
              <div className="t-title ellipsis" style={{ fontSize: 14 }}>
                {t.title}
              </div>
              <div className="caption muted ellipsis">
                {t.artist} · {fmtTime(t.duration)}
                {t.license ? (
                  <>
                    {' · '}
                    <a href={t.license} target="_blank" rel="noreferrer noopener" style={{ textDecoration: 'underline' }}>
                      {tr('лицензия', 'license')}
                    </a>
                  </>
                ) : null}
              </div>
            </div>
            <button
              className="icon-btn"
              disabled={pending || inLib || !t.playable}
              title={pending ? tr('Загружаю и проверяю полный трек…', 'Downloading and verifying full track…') : inLib ? tr('Трек уже в медиатеке', 'Already in library') : tr('Подготовить для AutoMix', 'Prepare for AutoMix')}
              aria-label={pending ? tr(`Подготовка: ${t.title}`, `Preparing: ${t.title}`) : inLib ? tr('Уже в медиатеке', 'Already in library') : tr(`Добавить в медиатеку: ${t.title}`, `Add to library: ${t.title}`)}
              onClick={async () => {
                setPreparing((s) => new Set(s).add(t.externalId));
                try {
                  const result = await api.providerImport(p.id, t);
                  setAdded((s) => new Map(s).set(t.externalId, result.trackId));
                  await useApp.getState().loadLibrary();
                  toast(tr(`«${t.title}» в медиатеке`, `"${t.title}" added to library`), 'success');
                } catch (e) {
                  toast((e as Error).message, 'error');
                } finally {
                  setPreparing((s) => { const next = new Set(s); next.delete(t.externalId); return next; });
                }
              }}
            >
              {pending ? <SpinnerGap size={18} /> : inLib ? <Check size={18} /> : <Plus size={18} />}
            </button>
            {readyId && <button className="icon-btn" aria-label={tr(`Слушать: ${t.title}`, `Play: ${t.title}`)} onClick={() => {
              const ids = items.map((i) => i.libraryTrackId ?? added.get(i.externalId)).filter((id): id is string => !!id);
              void controller.playTracks(ids, ids.indexOf(readyId), { type: 'search', label: p.name });
            }}><Play size={18} weight="fill" /></button>}
          </div>
        );
      })}
      </div>
    </div>
  );
}
