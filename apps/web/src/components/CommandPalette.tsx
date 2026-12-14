import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Books,
  ChartBar,
  ChartLine,
  ClockCounterClockwise,
  DownloadSimple,
  GearSix,
  Globe,
  Heart,
  House,
  MagnifyingGlass,
  MusicNotes,
  PaintBrush,
  Pause,
  Play,
  Playlist,
  Plugs,
  Queue,
  ShareNetwork,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  UsersThree,
  Waveform,
  X,
} from '@phosphor-icons/react';
import { controller, useApp } from '../store/app.ts';
import { go } from '../lib/router.ts';
import { useT } from '../i18n/index.ts';
import { useDialogFocus } from './common.tsx';
import { OPEN_APPEARANCE_EDITOR } from '../lib/player-custom.ts';
import { OPEN_COMMAND_PALETTE, openCommandPalette } from '../lib/command-palette.ts';

export { OPEN_COMMAND_PALETTE, openCommandPalette };

interface CommandItem {
  id: string;
  group: string;
  label: string;
  sub?: string;
  keywords?: string;
  Icon: typeof Play;
  run: () => void | Promise<void>;
}

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const { tr, language, setLanguage } = useT();
  const backdropRef = useRef<HTMLDialogElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useDialogFocus(dialogRef, onClose);

  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);

  const order = useApp((s) => s.order);
  const tracks = useApp((s) => s.tracks);
  const blocked = useApp((s) => s.hiddenTracks);
  const playlists = useApp((s) => s.playlists);
  const settings = useApp((s) => s.settings);
  const saveSettings = useApp((s) => s.saveSettings);
  const playing = useApp((s) => s.player.status === 'playing');
  const shuffle = useApp((s) => s.player.shuffle);
  const panel = useApp((s) => s.panel);

  useEffect(() => {
    const dlg = backdropRef.current;
    dlg?.showModal();
    inputRef.current?.focus();
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      dlg?.close();
      document.body.style.overflow = prev;
    };
  }, []);

  const items = useMemo<CommandItem[]>(() => {
    const q = query.trim().toLocaleLowerCase();
    const navGroup = tr('Разделы', 'Navigation');
    const actionGroup = tr('Действия', 'Quick actions');
    const playlistGroup = tr('Плейлисты', 'Playlists');
    const trackGroup = tr('Треки в медиатеке', 'Library tracks');

    const navItems: CommandItem[] = [
      { id: 'nav:home', group: navGroup, label: tr('Главная', 'Home'), sub: '#/', Icon: House, run: () => go('/') },
      { id: 'nav:wave', group: navGroup, label: tr('Моя волна', 'My Wave'), sub: '#/wave', Icon: Waveform, run: () => go('/wave') },
      { id: 'nav:search', group: navGroup, label: tr('Поиск', 'Search'), sub: '#/search', Icon: MagnifyingGlass, run: () => go('/search') },
      { id: 'nav:library', group: navGroup, label: tr('Коллекция', 'Collection'), sub: '#/library', Icon: Books, run: () => go('/library') },
      { id: 'nav:liked', group: navGroup, label: tr('Любимое', 'Liked'), sub: '#/liked', Icon: Heart, run: () => go('/liked') },
      { id: 'nav:stats', group: navGroup, label: tr('Статистика', 'Statistics'), sub: '#/stats', Icon: ChartBar, run: () => go('/stats') },
      { id: 'nav:settings', group: navGroup, label: tr('Настройки', 'Settings'), sub: '#/settings', Icon: GearSix, run: () => go('/settings') },
      { id: 'nav:automix', group: navGroup, label: tr('Настройки AutoMix', 'AutoMix settings'), sub: '#/settings/automix', Icon: Waveform, run: () => go('/settings/automix') },
      { id: 'nav:integrations', group: navGroup, label: tr('Интеграции', 'Integrations'), sub: '#/settings/integrations', Icon: ShareNetwork, run: () => go('/settings/integrations') },
      { id: 'nav:room', group: navGroup, label: tr('Совместная комната (Listen Together)', 'Listen Together Room'), sub: '#/room', Icon: UsersThree, run: () => go('/room') },
      { id: 'nav:downloads', group: navGroup, label: tr('Загрузки', 'Downloads'), sub: '#/downloads', Icon: DownloadSimple, run: () => go('/downloads') },
      { id: 'nav:sources', group: navGroup, label: tr('Источники', 'Sources'), sub: '#/sources', Icon: Plugs, run: () => go('/sources') },
      { id: 'nav:history', group: navGroup, label: tr('История', 'History'), sub: '#/history', Icon: ClockCounterClockwise, run: () => go('/history') },
      { id: 'nav:diagnostics', group: navGroup, label: tr('Диагностика AutoMix', 'AutoMix diagnostics'), sub: '#/diagnostics', Icon: ChartLine, run: () => go('/diagnostics') },
    ];

    const actionItems: CommandItem[] = [
      {
        id: 'act:toggle',
        group: actionGroup,
        label: playing ? tr('Пауза', 'Pause') : tr('Продолжить воспроизведение', 'Resume playback'),
        sub: 'Space',
        Icon: playing ? Pause : Play,
        run: () => controller.toggle(),
      },
      { id: 'act:next', group: actionGroup, label: tr('Следующий трек', 'Next track'), sub: 'Shift+→', Icon: SkipForward, run: () => controller.nextTrack() },
      { id: 'act:prev', group: actionGroup, label: tr('Предыдущий трек', 'Previous track'), sub: 'Shift+←', Icon: SkipBack, run: () => controller.prevTrack() },
      {
        id: 'act:shuffle',
        group: actionGroup,
        label: shuffle ? tr('Выключить перемешивание', 'Disable shuffle') : tr('Включить перемешивание', 'Enable shuffle'),
        Icon: Shuffle,
        run: () => controller.toggleShuffle(),
      },
      {
        id: 'act:sound',
        group: actionGroup,
        label: panel === 'sound' ? tr('Закрыть панель звука и EQ', 'Close Sound & EQ panel') : tr('Открыть звук и 10-полосный EQ', 'Open Sound & 10-band EQ'),
        Icon: SlidersHorizontal,
        run: () => useApp.getState().setPanel(panel === 'sound' ? null : 'sound'),
      },
      {
        id: 'act:queue',
        group: actionGroup,
        label: tr('Открыть / скрыть очередь', 'Toggle queue panel'),
        sub: 'Q',
        Icon: Queue,
        run: () => useApp.getState().setQueueOpen(!useApp.getState().queueOpen),
      },
      {
        id: 'act:customizer',
        group: actionGroup,
        label: tr('Открыть редактор оформления', 'Open appearance editor'),
        sub: 'Ctrl+Shift+,',
        Icon: PaintBrush,
        run: () => window.dispatchEvent(new Event(OPEN_APPEARANCE_EDITOR)),
      },
      {
        id: 'act:lang',
        group: actionGroup,
        label: language === 'ru' ? 'Switch interface to English (EN)' : 'Переключить интерфейс на русский (RU)',
        Icon: Globe,
        run: () => setLanguage(language === 'ru' ? 'en' : 'ru'),
      },
    ];

    if (settings) {
      const themes: Array<['dark' | 'amoled' | 'dynamic' | 'light', string, string]> = [
        ['dark', 'Тема: Тёмная', 'Theme: Dark'],
        ['amoled', 'Тема: AMOLED Чёрная', 'Theme: AMOLED Black'],
        ['dynamic', 'Тема: Динамическая обложка', 'Theme: Dynamic Cover'],
        ['light', 'Тема: Светлая', 'Theme: Light'],
      ];
      for (const [id, ru, en] of themes) {
        actionItems.push({
          id: `theme:${id}`,
          group: actionGroup,
          label: tr(ru, en),
          Icon: PaintBrush,
          run: () => void saveSettings({ ui: { ...settings.ui, theme: id } }),
        });
      }
      actionItems.push({
        id: 'act:automix',
        group: actionGroup,
        label: settings.automix.enabled ? tr('Выключить AutoMix', 'Turn off AutoMix') : tr('Включить AutoMix', 'Turn on AutoMix'),
        Icon: Waveform,
        run: () => void saveSettings({ automix: { ...settings.automix, enabled: !settings.automix.enabled } }),
      });
    }

    const playlistItems: CommandItem[] = playlists.map((p) => ({
      id: `pl:${p.id}`,
      group: playlistGroup,
      label: p.name,
      sub: tr(`${p.count} треков`, `${p.count} tracks`),
      Icon: Playlist,
      run: () => go(`/playlist/${p.id}`),
    }));

    const base = [...actionItems, ...navItems, ...playlistItems];
    if (!q) return base.slice(0, 14);

    const matchedStatic = base.filter((item) => {
      const hay = `${item.label} ${item.sub ?? ''} ${item.keywords ?? ''}`.toLocaleLowerCase();
      return hay.includes(q);
    });

    const matchedTracks: CommandItem[] = [];
    for (const id of order) {
      if (blocked.has(id)) continue;
      const t = tracks.get(id);
      if (!t) continue;
      const hay = `${t.title} ${t.artist} ${t.album}`.toLocaleLowerCase();
      if (!hay.includes(q)) continue;
      matchedTracks.push({
        id: `tr:${t.id}`,
        group: trackGroup,
        label: t.title,
        sub: t.album ? `${t.artist} · ${t.album}` : t.artist,
        Icon: MusicNotes,
        run: () => void controller.playTracks([t.id], 0, { type: 'library', label: t.title }),
      });
      if (matchedTracks.length >= 12) break;
    }

    return [...matchedTracks, ...matchedStatic].slice(0, 20);
  }, [query, tr, language, setLanguage, order, tracks, blocked, playlists, settings, saveSettings, playing, shuffle, panel]);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  const execute = (item: CommandItem | undefined) => {
    if (!item) return;
    onClose();
    void item.run();
  };

  return (
    <dialog
      ref={backdropRef}
      className="cmd-backdrop"
      aria-label={tr('Быстрые команды и поиск', 'Command palette')}
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div ref={dialogRef} className="cmd-modal">
        <div className="cmd-head">
          <MagnifyingGlass size={18} className="cmd-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            className="cmd-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setCursor((i) => (items.length ? (i + 1) % items.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setCursor((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
              } else if (e.key === 'Enter' && items[cursor]) {
                e.preventDefault();
                execute(items[cursor]);
              }
            }}
            placeholder={tr('Поиск треков, разделов и быстрых команд…', 'Search tracks, pages, and quick actions…')}
            aria-label={tr('Поиск команд и треков', 'Search commands and tracks')}
          />
          <button type="button" className="icon-btn" aria-label={tr('Закрыть', 'Close')} onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <div className="cmd-list" role="listbox" aria-label={tr('Результаты', 'Results')}>
          {items.length === 0 ? (
            <p className="caption muted" style={{ padding: '18px 16px', margin: 0 }}>
              {tr('Ничего не найдено', 'No matches found')}
            </p>
          ) : (
            items.map((item, idx) => {
              const prevGroup = idx > 0 ? items[idx - 1].group : null;
              const Icon = item.Icon;
              return (
                <div key={item.id}>
                  {item.group !== prevGroup && <div className="cmd-group">{item.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={cursor === idx}
                    className={`cmd-item ${cursor === idx ? 'active' : ''}`}
                    onMouseEnter={() => setCursor(idx)}
                    onClick={() => execute(item)}
                  >
                    <Icon size={17} aria-hidden="true" />
                    <span className="cmd-item-main">
                      <span className="cmd-item-label ellipsis">{item.label}</span>
                      {item.sub && <span className="cmd-item-sub ellipsis">{item.sub}</span>}
                    </span>
                  </button>
                </div>
              );
            })
          )}
        </div>
        <div className="cmd-foot caption dim">
          <span><kbd className="cmd-kbd">↑↓</kbd> {tr('выбор', 'navigate')}</span>
          <span><kbd className="cmd-kbd">Enter</kbd> {tr('выполнить', 'run')}</span>
          <span><kbd className="cmd-kbd">Esc</kbd> {tr('закрыть', 'close')}</span>
        </div>
      </div>
    </dialog>
  );
}
