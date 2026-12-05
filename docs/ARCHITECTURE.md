# Архитектура MORA

5 декабря 2026. Актуальная настольная сборка — **Tauri 2 + WebView2**, а не Electron. Старый отчёт `docs/desktop-windows.md` описывает первую Electron-сборку и оставлен как история; текущие детали сборки — в `apps/desktop-tauri/README.md`.

```mermaid
flowchart TB
    T[Tauri shell: окно, трей, hotkeys, single instance] --> W[WebView2: React UI]
    T -->|spawn + launch token| B[Node backend: Fastify]
    W -->|127.0.0.1 + token| B
    B --> DB[(SQLite: медиатека, настройки, история)]
    B --> A[Analysis workers]
    B --> F[FFmpeg / yt-dlp / Rust helpers]
    B -->|PCM, планы, события| W
    W --> AU[Audio engine: Rust/WASAPI + Web Audio]
    AU --> O[Звук]
```

## Компоненты

- **`apps/desktop-tauri`** — оболочка Tauri: окно и его bounds, трей, close-to-tray, компактное окно, глобальные клавиши, single instance, профиль, DPAPI-секреты, запуск и перезапуск backend, одноразовый launch token, NSIS-упаковка. Rust: `src-tauri/src/{main,process,profile,secrets,power,hotkeys}.rs`.
- **`apps/server`** — Fastify + `node:sqlite`: библиотека, импорт, метаданные и обложки, PCM-кэш, анализ в worker threads, провайдеры источников, плейлисты, история прослушиваний, переходы, загрузки, радио, LAN/Handoff, резервные копии.
- **`apps/web`** — React + Vite: интерфейс, очередь, полноэкранный/мини-плеер, тексты, настройки, диагностика; аудио-движок и AudioWorklet.
- **`packages/core`** — DSP/MIR без зависимостей: анализ (BPM, биты, фразы, тональность, громкость), планировщик `TransitionPlan`, микшер, рекомендации.
- **`packages/audio-rust`, `decoder-rust`, `network-rust`** — нативные помощники: WASAPI/вывод, Symphonia-декодер, сеть.
- **`apps/desktop`** — только упаковка и legacy-тесты: `electron-builder.json`, `assets`, `THIRD_PARTY.md`, `scripts/build.mjs`, `fetch-*.mjs`, `build/`. Исходников приложения здесь нет: runtime и общие модули — в `apps/desktop-tauri` (`lib/`, `scripts/`). План полного выноса упаковки — `docs/legacy-electron-removal.md`.
- **`apps/ios`, `apps/mobile`** — мобильные приложения; используют общий план переходов и backend по LAN.

## Запуск и границы доверия

1. Tauri создаёт профиль в `%LOCALAPPDATA%\MORA` (данные — `…\MORA\data`), генерирует 32-байтовый launch token и запускает backend на `127.0.0.1` со случайным портом.
2. WebView загружает тот же origin, что и API; token добавляется к запросам только к своему origin и не виден странице.
3. Backend проверяет `Host` (защита от DNS rebinding), `Origin` (403 для чужих страниц) и токен (401). Секреты провайдеров шифруются AES-256-GCM ключом, который main хранит через DPAPI, и удаляются из окружения до запуска ffmpeg/Python.
4. CSP: `script-src 'self'`, без eval; навигация за пределы origin блокируется, внешние ссылки открываются системным браузером.

## Данные и звук

- SQLite (`automix.sqlite`): `tracks`, `track_sources`, `analysis`, `plays`, `playlists`, `transition_log`, `providers`, `kv` и др. Схема версионируется миграциями (см. `apps/server/src/db.ts`).
- PCM-кэш ограничен по размеру; текущий и следующий трек защищены от вытеснения. Перемотка назад повторно загружает вытесненный PCM.
- Звук живёт в renderer: очередь, подготовка следующего трека и переходы не зависят от видимости окна. Backend отдаёт PCM и планы; при падении backend Tauri перезапускает его и продолжает воспроизведение из кэша.

## Источники

`ProviderRegistry` (`apps/server/src/providers/index.ts`) объединяет: `local`, `youtube`, `soundcloud`, `yandex`, `subsonic` (Navidrome/Subsonic), `jamendo`, `audius`, `spotify` (метаданные). Провайдер объявляет `Capabilities` (playback, analysis, mixing, caching), и AutoMix разрешён только там, где есть и анализ, и сведение.

## Интеграции

- **LAN/Handoff**: телефон в той же сети управляет плеером и забирает очередь; токен LAN хранится в БД.
- **Discord Rich Presence**: включается в настройках, Application ID задаётся пользователем.
- **MCP**: локальный endpoint `/mcp` для AI-агентов (search/play/queue/build-set), выключен по умолчанию.
- **Скробблинг**: Last.fm и ListenBrainz, выключен по умолчанию, секреты зашифрованы.
- **Авто-тегирование**: поиск в MusicBrainz, применение к записи медиатеки и, по выбору, запись тегов в локальный файл через `Library.writeTags` с переносом анализа на новый content hash и откатом при ошибке.

## Сборка

`node apps/desktop-tauri/package.mjs` собирает release-оболочку и NSIS; `node apps/desktop-tauri/unified-installer.mjs` собирает `dist-unified/MORA-Setup-<версия>.exe`, blockmap и `latest.yml`. Подпись сейчас отключена — см. `docs/code-signing.md`.
