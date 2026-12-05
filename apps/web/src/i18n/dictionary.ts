/**
 * User-facing shell copy. Russian is the source of truth: `ru` defines the
 * message-key set, and every other language must provide every key.
 *
 * Keep keys grouped by surface (`nav.*`, `titlebar.*`, …) and interpolate with
 * `{name}` placeholders so translators can reorder them.
 */
export type Language = 'ru' | 'en';

export const ru = {
  'nav.sections': 'Разделы',
  'nav.brandHome': 'MORA — главная',
  'nav.home': 'Главная',
  'nav.search': 'Поиск',
  'nav.wave': 'Моя волна',
  'nav.wavePlaying': 'играет',
  'nav.yourMusic': 'Ваша музыка',
  'nav.library': 'Медиатека',
  'nav.liked': 'Любимое',
  'nav.stats': 'Статистика',
  'nav.more': 'Ещё',
  'nav.settings': 'Настройки',
  'nav.app': 'Приложение',

  'sidebar.hide': 'Скрыть боковую панель',
  'sidebar.show': 'Показать боковую панель',

  'playlists.title': 'Плейлисты',
  'playlists.import': 'Импорт плейлиста',
  'playlists.importHint': 'Импорт из Spotify, Apple Music, YouTube, файла',
  'playlists.create': 'Создать плейлист',
  'playlists.empty': 'Создайте первый плейлист: кнопка «+» или меню трека.',
  'playlists.item': 'Плейлист · {count}',
  'playlist.new': 'Новый плейлист',
  'playlist.name': 'Название',
  'playlist.create': 'Создать',

  'titlebar.back': 'Назад',
  'titlebar.backHint': 'Назад (Alt + ←)',
  'titlebar.forward': 'Вперёд',
  'titlebar.forwardHint': 'Вперёд (Alt + →)',
  'titlebar.search': 'Поиск музыки',

  'window.controls': 'Управление окном',
  'window.minimize': 'Свернуть окно',
  'window.minimizeTitle': 'Свернуть',
  'window.maximize': 'Развернуть или восстановить окно',
  'window.maximizeTitle': 'Развернуть / восстановить',
  'window.close': 'Закрыть окно',
  'window.closeTitle': 'Закрыть',

  'toast.dismiss': 'Закрыть уведомление',

  'import.active': 'Импорт: {done} из {total}',
  'import.done': 'Импорт завершён: {done} из {total}',
  'import.analysisContinues': 'Анализ звука продолжается в фоне. Слушать можно уже сейчас.',
  'import.failed': 'Не удалось добавить: {count} {arrow}',
  'common.hide': 'Скрыть',

  'drop.title': 'Отпустите, чтобы добавить',
  'drop.hint': 'Файлы и папки целиком. MP3, FLAC, WAV, OGG, Opus, M4A и другие.',

  'settings.tabs.label': 'Разделы настроек',
  'settings.tabs.general': 'Основные',
  'settings.tabs.automix': 'AutoMix',
  'settings.tabs.downloads': 'Загрузки',
  'settings.tabs.sources': 'Источники',
  'settings.tabs.history': 'История',
  'settings.tabs.diagnostics': 'Диагностика',

  'more.title': 'Ещё',
  'more.wave': 'Моя волна',
  'more.waveHint': 'Бесконечный поток под ваше настроение',
  'more.stats': 'Статистика',
  'more.statsHint': 'Топ треков, BPM, тональности и переходы',
  'more.history': 'История',
  'more.historyHint': 'Что звучало и как сменялись треки',
  'more.sources': 'Источники музыки',
  'more.sourcesHint': 'Свои файлы, YouTube Music, SoundCloud и Яндекс',
  'more.diagnostics': 'Диагностика AutoMix',
  'more.diagnosticsHint': 'Всё ли в порядке со звуком и переходами',
  'more.settings': 'Настройки',
  'more.settingsHint': 'Переходы, громкость и офлайн',

  'common.cancel': 'Отмена',
  'common.noCover': 'Нет обложки',

  'language.label': 'Язык интерфейса',
} as const;

export type MessageKey = keyof typeof ru;

/**
 * English product copy, not a literal translation of the Russian: it should
 * read the way an English-language player would phrase the same control.
 */
export const en: Record<MessageKey, string> = {
  'nav.sections': 'Sections',
  'nav.brandHome': 'MORA — home',
  'nav.home': 'Home',
  'nav.search': 'Search',
  'nav.wave': 'My Wave',
  'nav.wavePlaying': 'playing',
  'nav.yourMusic': 'Your music',
  'nav.library': 'Library',
  'nav.liked': 'Favorites',
  'nav.stats': 'Statistics',
  'nav.more': 'More',
  'nav.settings': 'Settings',
  'nav.app': 'App',

  'sidebar.hide': 'Hide sidebar',
  'sidebar.show': 'Show sidebar',

  'playlists.title': 'Playlists',
  'playlists.import': 'Import playlist',
  'playlists.importHint': 'Import from Spotify, Apple Music, YouTube, or a file',
  'playlists.create': 'Create playlist',
  'playlists.empty': 'Create your first playlist: use the + button or a track menu.',
  'playlists.item': 'Playlist · {count}',
  'playlist.new': 'New playlist',
  'playlist.name': 'Name',
  'playlist.create': 'Create',

  'titlebar.back': 'Back',
  'titlebar.backHint': 'Back (Alt + ←)',
  'titlebar.forward': 'Forward',
  'titlebar.forwardHint': 'Forward (Alt + →)',
  'titlebar.search': 'Search music',

  'window.controls': 'Window controls',
  'window.minimize': 'Minimize window',
  'window.minimizeTitle': 'Minimize',
  'window.maximize': 'Maximize or restore window',
  'window.maximizeTitle': 'Maximize / restore',
  'window.close': 'Close window',
  'window.closeTitle': 'Close',

  'toast.dismiss': 'Dismiss notification',

  'import.active': 'Importing {done} of {total}',
  'import.done': 'Import complete: {done} of {total}',
  'import.analysisContinues': 'Audio analysis continues in the background. You can start listening now.',
  'import.failed': "Couldn't add: {count} {arrow}",
  'common.hide': 'Hide',

  'drop.title': 'Drop to add',
  'drop.hint': 'Whole files and folders. MP3, FLAC, WAV, OGG, Opus, M4A, and more.',

  'settings.tabs.label': 'Settings sections',
  'settings.tabs.general': 'General',
  'settings.tabs.automix': 'AutoMix',
  'settings.tabs.downloads': 'Downloads',
  'settings.tabs.sources': 'Sources',
  'settings.tabs.history': 'History',
  'settings.tabs.diagnostics': 'Diagnostics',

  'more.title': 'More',
  'more.wave': 'My Wave',
  'more.waveHint': 'An endless stream for your mood',
  'more.stats': 'Statistics',
  'more.statsHint': 'Top tracks, BPM, keys, and transitions',
  'more.history': 'History',
  'more.historyHint': 'What played and how tracks blended',
  'more.sources': 'Music sources',
  'more.sourcesHint': 'Your files, YouTube Music, SoundCloud, and Yandex',
  'more.diagnostics': 'AutoMix diagnostics',
  'more.diagnosticsHint': 'Whether audio and transitions are healthy',
  'more.settings': 'Settings',
  'more.settingsHint': 'Transitions, volume, and offline',

  'common.cancel': 'Cancel',
  'common.noCover': 'No cover',

  'language.label': 'Interface language',
};

export const dictionaries: Record<Language, Record<MessageKey, string>> = { ru, en };
