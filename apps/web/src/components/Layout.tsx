import { WindowControls } from './WindowControls.tsx';
import { Fragment, useEffect, useState } from 'react';
import { House, Waveform, Books, Heart, GearSix, Plus, MagnifyingGlass, DotsThreeCircle, X, CheckCircle, WarningCircle, Info, CaretLeft, CaretRight, DownloadSimple, ChartBar, SidebarSimple } from '@phosphor-icons/react';
import { api } from '../lib/api.ts';
import { filesFromDrop, importFiles } from '../lib/importer.ts';
import { useRoute } from '../lib/router.ts';
import { desktop } from '../lib/desktop.ts';
import { blockFrameStyle } from '../lib/responsive-layout.ts';
import { usePlayerCustom } from '../lib/player-custom.ts';
import { useT } from '../i18n/index.ts';
import { CompactToggle } from './Player.tsx';
import { useApp } from '../store/app.ts';
import { isYandexConnected } from '../lib/yandex-connection.ts';
import { Cover, PromptModal } from './common.tsx';
import { CustomLayoutBlock } from './CustomLayoutBlock.tsx';
import { SETTINGS_PATHS } from './SettingsTabs.tsx';

function active(path: string, prefix: string, exact = false): 'page' | undefined {
  if (exact) return path === prefix ? 'page' : undefined;
  return path === prefix || path.startsWith(`${prefix}/`) ? 'page' : undefined;
}

const defaultSearchPath = (state: ReturnType<typeof useApp.getState>) =>
  desktop && isYandexConnected(state) ? '/yandex' : '/search';

export function openSearch() {
  const path = location.hash.slice(1).split('?')[0];
  if (path === '/search' || path === '/yandex') {
    document.querySelector<HTMLInputElement>('main [role="search"] input[type="search"]')?.focus();
    return;
  }
  location.hash = defaultSearchPath(useApp.getState());
}

export function Sidebar() {
  const { path } = useRoute();
  const { t } = useT();
  const searchPath = useApp(defaultSearchPath);
  const pinned = useApp(s => s.sidebarPlaylistIds);
  const playlists = useApp(s => s.playlists).filter(p => pinned?.includes(p.id));
  const contextType = useApp((s) => s.player.context?.type);
  const setSidebarCollapsed = useApp((s) => s.setSidebarCollapsed);
  const [creating, setCreating] = useState(false);
  const waveOn = contextType === 'wave' || contextType === 'yandex-wave';
  const custom = usePlayerCustom();
  const hidden = new Set(custom.sidebar.hiddenItems);
  const sections = {
    primary: (
      <div className="nav nav-primary" data-sidebar-block="primary" data-layout-item style={blockFrameStyle(custom.frames?.sidebar?.primary)}>
        <a href="#/" aria-current={active(path, '/', true)}>
          <House size={22} weight={path === '/' ? 'fill' : 'regular'} />
          <span className="label-text">{t('nav.home')}</span>
        </a>
        <a href={`#${searchPath}`} onClick={(event) => {
          if ((!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) && (path === '/search' || path === '/yandex')) {
            event.preventDefault();
            openSearch();
          }
        }} aria-current={path.startsWith('/search') || path.startsWith('/catalog') || path.startsWith('/yandex') ? 'page' : undefined}>
          <MagnifyingGlass size={22} /><span className="label-text">{t('nav.search')}</span>
        </a>
        {!hidden.has('wave') && <a href="#/wave" aria-current={active(path, '/wave')}>
          <Waveform size={22} weight={path === '/wave' ? 'fill' : 'regular'} />
          <span className="label-text">{t('nav.wave')}</span>
          {waveOn && <span className="wave-dot" aria-label={t('nav.wavePlaying')} />}
        </a>}
      </div>
    ),
    library: (<>
      <div className="nav-group-label">{t('nav.yourMusic')}</div>
      <div className="nav nav-library" data-sidebar-block="library" data-layout-item style={blockFrameStyle(custom.frames?.sidebar?.library)}>
        <a href="#/library" aria-current={active(path, '/library')}>
          <Books size={22} weight={path.startsWith('/library') ? 'fill' : 'regular'} />
          <span className="label-text">{t('nav.library')}</span>
        </a>
        {!hidden.has('liked') && <a href="#/liked" aria-current={active(path, '/liked')}>
          <Heart size={22} weight={path === '/liked' ? 'fill' : 'regular'} />
          <span className="label-text">{t('nav.liked')}</span>
        </a>}
        {!hidden.has('stats') && <a href="#/stats" aria-current={active(path, '/stats')}>
          <ChartBar size={22} weight={path === '/stats' ? 'fill' : 'regular'} />
          <span className="label-text">{t('nav.stats')}</span>
        </a>}
      </div>
    </>),
    playlists: (
      <div className="side-section" data-sidebar-block="playlists" data-layout-item style={blockFrameStyle(custom.frames?.sidebar?.playlists)}>
        <div className="side-head">
          <span>{t('playlists.title')}</span>
          <span style={{ display: 'flex' }}>
            <a className="icon-btn" href="#/import" aria-label={t('playlists.import')} title={t('playlists.importHint')}><DownloadSimple size={17} style={{ transform: 'rotate(180deg)' }} /></a>
            <button className="icon-btn" aria-label={t('playlists.create')} onClick={() => setCreating(true)}>
              <Plus size={18} />
            </button>
          </span>
        </div>
        <div className="side-list">
          {playlists.length === 0 && <a href="#/library" className="caption dim" style={{ padding: '0 6px' }}>{t('playlists.empty')}</a>}
          {playlists.map((p) => (
            <a key={p.id} className="side-item" href={`#/playlist/${p.id}`} title={p.name} aria-label={p.name} aria-current={path === `/playlist/${p.id}` ? 'page' : undefined}>
              <Cover url={p.coverUrl} seed={p.id} size={40} />
              <span className="side-item-info">
                <div className="ellipsis" style={{ fontWeight: 600, color: 'var(--text)' }}>
                  {p.name}
                </div>
                <div className="meta">{t('playlists.item', { count: p.count })}</div>
              </span>
            </a>
          ))}
        </div>
      </div>
    ),
  };
  return (
    <nav className="sidebar" data-layout-area="sidebar" aria-label={t('nav.sections')}>
      <div className="sidebar-brand-row">
        <a className="brand" href="#/" aria-label={t('nav.brandHome')}>
          <img className="brand-logo" src="/logo-mark.png" alt="" aria-hidden="true" />
          <span>MORA</span>
        </a>
        {!desktop && (
          <button type="button" className="icon-btn sidebar-collapse-btn" aria-label={t('sidebar.hide')} title={t('sidebar.hide')} onClick={() => setSidebarCollapsed(true)}>
            <SidebarSimple size={18} weight="fill" />
          </button>
        )}
      </div>
      {custom.sidebar.order.filter(id => !custom.sidebar.hidden.includes(id)).map(id => {
        if (id in sections) return <Fragment key={id}>{sections[id as keyof typeof sections]}</Fragment>;
        const block = custom.blocks.find(entry => entry.id === id);
        return block ? <CustomLayoutBlock key={id} block={block} style={blockFrameStyle(custom.frames?.sidebar?.[id])} /> : null;
      })}
      <div className="nav nav-utility" aria-label={t('nav.app')}>
        <a href="#/settings" aria-current={SETTINGS_PATHS.some((p) => active(path, p)) ? 'page' : undefined}><GearSix size={20} weight={SETTINGS_PATHS.some((p) => active(path, p)) ? 'fill' : 'regular'} /><span className="label-text">{t('nav.settings')}</span></a>
      </div>
      {creating && (
        <PromptModal
          title={t('playlist.new')}
          label={t('playlist.name')}
          confirm={t('playlist.create')}
          onSubmit={async (name) => {
            const r = await api.createPlaylist(name);
            await useApp.getState().loadPlaylists();
            location.hash = `/playlist/${r.id}`;
          }}
          onClose={() => setCreating(false)}
        />
      )}
    </nav>
  );
}

/** Integrated title bar; Electron supplies native buttons, Tauri uses WindowControls. */
export function TitleBar() {
  useRoute(); // re-render on navigation so back/forward availability stays current
  const { t } = useT();
  const sidebarCollapsed = useApp((s) => s.sidebarCollapsed);
  const toggleSidebar = useApp((s) => s.toggleSidebar);
  if (!desktop) return null;
  const nav = (window as unknown as { navigation?: { canGoBack: boolean; canGoForward: boolean } }).navigation;
  return (
    <header className="titlebar">
      <button
        type="button"
        className="icon-btn sidebar-toggle-btn"
        aria-label={sidebarCollapsed ? t('sidebar.show') : t('sidebar.hide')}
        title={sidebarCollapsed ? t('sidebar.show') : t('sidebar.hide')}
        aria-pressed={!sidebarCollapsed}
        onClick={toggleSidebar}
      >
        <SidebarSimple size={18} weight={sidebarCollapsed ? 'regular' : 'fill'} />
      </button>
      <button className="icon-btn" aria-label={t('titlebar.back')} title={t('titlebar.backHint')} disabled={nav ? !nav.canGoBack : false} onClick={() => history.back()}>
        <CaretLeft size={16} weight="bold" />
      </button>
      <button className="icon-btn" aria-label={t('titlebar.forward')} title={t('titlebar.forwardHint')} disabled={nav ? !nav.canGoForward : false} onClick={() => history.forward()}>
        <CaretRight size={16} weight="bold" />
      </button>
      <span className="compact-only titlebar-compact"><CompactToggle /></span>
      <button className="titlebar-search" onClick={openSearch}>
        <MagnifyingGlass size={15} aria-hidden="true" />
        <span>{t('titlebar.search')}</span>
        <kbd>/</kbd>
      </button>
      <WindowControls />
    </header>
  );
}

export function TabBar() {
  const { path } = useRoute();
  const { t } = useT();
  const searchPath = useApp(defaultSearchPath);
  const items = [
    // The wave starts from the large card on Home, so its page belongs to that tab.
    { href: '#/', label: t('nav.home'), Icon: House, on: path === '/' || path === '/wave' },
    { href: '#/liked', label: t('nav.liked'), Icon: Heart, on: path === '/liked' },
    { href: '#/library', label: t('nav.library'), Icon: Books, on: (path.startsWith('/library') && path !== '/library/search') || path.startsWith('/playlist') || path.startsWith('/album') || path.startsWith('/artist') },
    { href: `#${searchPath}`, label: t('nav.search'), Icon: MagnifyingGlass, on: path === '/library/search' || path === '/search' || path === '/yandex' || path.startsWith('/catalog') },
    { href: '#/more', label: t('nav.more'), Icon: DotsThreeCircle, on: path === '/more' || SETTINGS_PATHS.includes(path) },
  ];
  return (
    <nav className="tabbar" aria-label={t('nav.sections')}>
      {items.map(({ href, label, Icon, on }) => (
        <a key={href} href={href} aria-current={on ? 'page' : undefined}>
          <Icon size={24} weight={on ? 'fill' : 'regular'} />
          {label}
        </a>
      ))}
    </nav>
  );
}

export function Toasts() {
  const { t, tr } = useT();
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  return (
    <div className="toasts">
      {toasts.map((toast) => toast.kind === 'error' ? (
        <div key={toast.id} className="toast error">
          <span className="toast-error-icon" aria-hidden="true"><WarningCircle size={20} weight="duotone" /></span>
          <div className="toast-error-content" role="alert">
            <strong>{tr('Ошибка', 'Error')}</strong>
            <span>{toast.text}</span>
          </div>
          <button type="button" className="toast-error-dismiss" aria-label={t('toast.dismiss')} onClick={() => dismiss(toast.id)}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div key={toast.id} className={`toast ${toast.kind}`}>
          {toast.kind === 'success' ? <CheckCircle size={18} color="var(--ok)" /> : <Info size={18} />}
          <span role="status" style={{ flex: 1 }}>{toast.text}</span>
          <button className="icon-btn" style={{ width: 24, height: 24 }} aria-label={t('toast.dismiss')} onClick={() => dismiss(toast.id)}>
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function UploadCard() {
  const { t } = useT();
  const u = useApp((s) => s.upload);
  const set = useApp((s) => s.setUpload);
  const [open, setOpen] = useState(false);
  if (!u) return null;
  const pct = u.total ? (u.done / u.total) * 100 : 0;
  return (
    <div className="upload-card" role="status" aria-live="polite">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <strong>{u.active ? t('import.active', { done: u.done, total: u.total }) : t('import.done', { done: u.total - u.failed.length, total: u.total })}</strong>
        {!u.active && (
          <button className="icon-btn" style={{ width: 28, height: 28 }} aria-label={t('common.hide')} onClick={() => set(null)}>
            <X size={14} />
          </button>
        )}
      </div>
      <div className="progress">
        <i style={{ width: `${pct}%` }} />
      </div>
      {u.current && <div className="caption dim ellipsis" style={{ marginTop: 6 }}>{u.current}</div>}
      {!u.active && <div className="caption dim" style={{ marginTop: 6 }}>{t('import.analysisContinues')}</div>}
      {u.failed.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <button className="small" style={{ color: 'var(--danger)', fontWeight: 600 }} onClick={() => setOpen(!open)}>
            {t('import.failed', { count: u.failed.length, arrow: open ? '▴' : '▾' })}
          </button>
          {open && (
            <ul className="caption" style={{ margin: '6px 0 0', paddingLeft: 16, maxHeight: 140, overflow: 'auto' }}>
              {u.failed.map((f, i) => (
                <li key={i}>
                  <span style={{ fontWeight: 600 }}>{f.name}</span>: <span className="muted">{f.error}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** Window-wide drag-and-drop of files and folders. */
export function DropTarget() {
  const { t } = useT();
  const [over, setOver] = useState(false);
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setOver(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setOver(false);
    };
    const overFn = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const drop = async (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setOver(false);
      const files = await filesFromDrop(e.dataTransfer!);
      void importFiles(files);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', overFn);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', overFn);
      window.removeEventListener('drop', drop);
    };
  }, []);
  if (!over) return null;
  return (
    <div className="drop-overlay">
      <div className="drop-box">
        <Waveform size={40} color="var(--accent-soft)" />
        <h2>{t('drop.title')}</h2>
        <p className="muted">{t('drop.hint')}</p>
      </div>
    </div>
  );
}
