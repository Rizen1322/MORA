# ADR-002: macOS-first или Windows-only

- **Статус:** принято, Windows-only (2026-12-05).
- **Контекст:** MORA 0.4.48 — настольное приложение Windows x64: Tauri 2/WebView2, bundled Node backend, Rust-хелперы (`packages/audio-rust`, `decoder-rust`, `network-rust`), NSIS-установщик, автообновление через GitHub Releases, подписи нет.
- **Решение:** не начинать macOS-порт и не делать macOS первым. Продолжать Windows-only; сохранять платформенные швы, чтобы порт оставался возможным. iOS-клиент (`apps/ios`) — отдельный продукт, к этому решению не относится.
- **Пересмотреть:** при выполнении предусловий в конце документа.

## Что уже есть и насколько это привязано к Windows

| Слой | Состояние | Windows-привязка |
| --- | --- | --- |
| Web UI (`apps/web`) | React/Vite, платформенно-нейтрален | нет; WebGL2/Web Audio в WebView2 → в WKWebView нужна проверка |
| Backend (`apps/server`) | Fastify + `node:sqlite` + ffmpeg, чистый Node | нет; пути данных и `%LOCALAPPDATA%` приходят из shell |
| DSP/MIR (`packages/core`) | чистый TS, без зависимостей | нет |
| Аудио (`packages/audio-rust`) | `cpal` 0.16, микшер/планировщик в Rust | `cpal` кроссплатформенный (CoreAudio есть), но `smtc.rs` — Windows-only хелпер медиасессии |
| Декодер (`packages/decoder-rust`) | Symphonia 0.6.1 + rubato | нет; `#[cfg(windows)]` только в мелочах main |
| Сеть (`packages/network-rust`) | reqwest/rustls | WinHTTP-прокси и `windows-sys` под `#[cfg(windows)]`; на macOS нужен системный прокси через CFNetwork |
| Tauri shell (`apps/desktop-tauri/src-tauri`) | 6 файлов Rust | **глубокая**: DPAPI, Win32 job objects, `RegisterHotKey`, power notifications, WebView2 API, `%LOCALAPPDATA%`, NSIS/обновление |
| Упаковка и апдейт | `package.mjs`, `unified-installer.mjs`, `app-updater.mjs`, `fetch-*.mjs` | **полная**: LLVM-MinGW, `node.exe` win-x64, FFmpeg win64, `yt-dlp_win.zip`, NSIS, `latest.yml` с `MORA-Setup-*.exe` |

Конкретно в shell (`apps/desktop-tauri/src-tauri/src/`):

- `secrets.rs` — `CryptProtectData`/`CryptUnprotectData` (DPAPI) и чтение `os_crypt.encrypted_key` Chromium для переноса старых секретов. На macOS — Keychain (`security-framework`/`keyring`) + миграция существующих данных.
- `process.rs` — Win32 handles и job objects (`child.close_job()`), чтобы backend и его дети (ffmpeg, Python, Rust-хелперы) умирали вместе с оболочкой. На macOS — process groups и аккуратное дерево процессов.
- `power.rs` — `PowerRegisterSuspendResumeNotification`, `GetLastInputInfo`, `GetSystemPowerStatus`. На macOS — `IOPMConnection`/`NSWorkspace`/power assertions.
- `hotkeys.rs` — `RegisterHotKey` (Ctrl+Alt+P/←/→/M/↑/↓). На macOS глобальные горячие клавиши требуют `RegisterEventHotKey` или accessibility-разрешения; UX разрешений другой.
- `main.rs` — `env::var_os("LOCALAPPDATA")` для профиля, `WebView2Loader.dll`, `additional_browser_args`, `CoreWebView2().Settings()`, нативный обработчик file-drop для WebView2, job objects, `CREATE_NO_WINDOW` для дочерних процессов.
- `packages/audio-rust/src/smtc.rs` + `mora-smtc.exe` — Windows System Media Transport Controls. На macOS нужен отдельный хелпер `MPNowPlayingInfoCenter`/`MPRemoteCommandCenter`.
- `tauri.conf.json` — `bundle.targets: ["nsis"]`, `windows.nsis` (currentUser, ru/en), ресурсы `../build/` → `resources/`, без macOS-секции.

Обновление (`app-updater.mjs`) вообще Windows-специфично: адаптер читает `latest.yml`, требует файл по regex `^MORA-Setup-\d+\.\d+\.\d+\.exe$`, скачивает его и отдаёт shell для тихой установки NSIS. Для macOS нужен другой артефакт и другой поток установки (`.app.tar.gz` + подпись апдейтера либо Sparkle), т.е. это не «портировать пару строк», а новый канал обновлений.

Скрипты загрузки тулчейна тоже Windows-only и это зафиксировано проверками:

- `apps/desktop-tauri/fetch-node.mjs` — `if (process.platform !== 'win32' || process.arch !== 'x64') throw`, архив `node-v22.23.4-win-x64.zip`;
- `apps/desktop-tauri/fetch-toolchain.mjs` — Windows x64, LLVM-MinGW `20260908-ucrt-x86_64`;
- `apps/desktop/scripts/fetch-ffmpeg.mjs` — `ffmpeg-n9.1-…-win64-lgpl-shared`;
- `apps/desktop/scripts/fetch-ytdlp.mjs` — `yt-dlp_win.zip`.

CI тоже Windows-only: `.github/workflows/ci.yml` — единственная job `windows-latest` с таймаутом 60 минут, которая собирает три Rust-хелпера, гоняет тесты, собирает Tauri и NSIS-установщик и загружает артефакт.

## Что стоит macOS

Ниже — оценка работ (дни одного разработчика, знакомого с кодовой базой; это оценка, а не замер). Суммарно **30–50 рабочих дней** до первой публичной сборки, реалистично 6–10 недель с QA.

| Работа | Дни | Комментарий |
| --- | --- | --- |
| Keychain вместо DPAPI + миграция секретов | 1–2 | новая зависимость Rust, тесты на расшифровку/ошибки |
| Пути профиля и данных (`~/Library/Application Support/MORA`) | 1 | Tauri path API вместо `%LOCALAPPDATA%`, перенос правил выбора профиля |
| Супервизия процессов (job objects → process groups) | 2–3 | убивать дерево backend/ffmpeg/Python без утечек |
| Power/idle | 1–2 | сон, простой, пауза анализа на батарее |
| Глобальные горячие клавиши | 2 | плюс объяснение разрешений пользователю |
| Медиасессия (MPNowPlayingInfoCenter + MPRemoteCommandCenter) | 3–5 | отдельный Rust-хелпер и тесты, аналог SMTC |
| WebView-специфика (WKWebView): настройки, drag&drop, fullscreen | 3–5 | WebGL2/AudioWorklet/MediaSession в WKWebView отличаются от WebView2 |
| Загрузка тулчейна под darwin arm64/x64 (node, ffmpeg, yt-dlp) | 2–3 | два набора бинарей или universal; FFmpeg для macOS надо собирать/брать отдельно (BtbN win64 не подходит) |
| Упаковка `.app`/`.dmg`, universal binary, вложенные dylib | 3–5 | `codesign --deep` не годится для вложенных хелперов, нужен пофайловый порядок |
| Подпись Developer ID + notarization + staple | 3–5 | Apple Developer Program, hardened runtime, entitlements |
| Новый канал обновлений для macOS | 4–7 | `.app.tar.gz`/Sparkle, подпись апдейтера, установка в `/Applications` |
| CI: macOS-job, матрица, секреты, нотаризация | 2–3 | отдельный runner и время нотаризации |
| QA: arm64 + Intel, аудиоустройства, сон, трей, обновление, Gatekeeper | 5–10 | нужен реальный Mac и внешний ЦАП/интерфейс для аудиопроверок |

Деньги и инфраструктура:

- **Apple Developer Program — $99/год** (обязательно для Developer ID и notarization).
- **Mac для сборки/тестов обязателен.** Сборка Tauri-приложения под macOS на Windows невозможна; CI-раннер macOS не заменяет проверку звука, трея, сна и обновления.
- **CI-минуты.** В GitHub Actions macOS-раннер тарифицируется в 10× минут (Windows — 2×, Linux — 1×); текущая Windows-job собирает установщик до 60 минут. Для публичного репозитория минуты бесплатны, но лимит потребления macOS-минут всё равно 10×. Точную стоимость нужно считать после появления первой macOS-job.
- **Подпись Windows тоже нужна** (см. `docs/code-signing.md`): выпускать macOS раньше, чем подписан Windows, значит иметь два неподписанных продукта и два недоверенных канала обновлений.

## Почему не «macOS first»

1. Продукт сейчас — Windows-приложение: NSIS, `%LOCALAPPDATA%`, Win32 job objects, SMTC, WebView2, WinHTTP-прокси. «Сначала macOS» означало бы переписать 5 из 6 файлов shell и весь конвейер упаковки, не имея на руках Mac-сборки и Mac-пользователей.
2. macOS добавляет то, чего у Windows пока нет: нотаризацию, Developer ID, hardened runtime и полностью новый канал обновлений. Логичнее сначала закрыть более дешёвый Windows-долг (подпись, SmartScreen, стабильность автообновления), затем переносить зрелый продукт.
3. Аудио и AutoMix нельзя считать «перенесёнными» без реального Mac и внешнего аудиоинтерфейса: единый CoreAudio, смена устройства, сон, Bluetooth и частота дискретизации требуют отдельной матрицы проверок.
4. Юридика упаковки: FFmpeg для macOS — другая сборка и другая LGPL-обвязка; yt-dlp — отдельный macOS-бинарь, который в `.app` надо подписывать и нотаризовать вместе с приложением.

## Предусловия и триггеры для macOS

Начинать порт, только когда выполнено всё:

1. Windows-релиз **подписан** (OV/EV), SmartScreen стабилен; автообновление отработало ≥ 3 релизов подряд без ручного вмешательства.
2. Есть владелец macOS-направления с реальным Mac (Apple Silicon обязателен; Intel — по спросу) и внешним аудиоинтерфейсом для проверки звука.
3. Куплен Apple Developer Program и проверена ручная нотаризация тестовой `.app`; в CI добавлены секреты.
4. Проект пересмотрен на платформенные швы: в `main.rs` не появляется нового Win32 вне `#[cfg(windows)]`; `smtc`, `power`, `hotkeys`, `secrets`, `process` остаются отдельными модулями.
5. Решён вопрос обновлений macOS (Tauri updater с подписью или Sparkle) — до первой публичной сборки, не после.
6. Зарезервировано 6–10 недель и время на QA; это не отнимает ресурс у Windows-стабильности.
7. Юридически проверена поставка FFmpeg/yt-dlp/Node под macOS (лицензии, нотаризация, распространение).
8. Определена стратегия архитектур: сначала arm64 (новые Mac), затем Intel или universal — с решением по размеру поставки (сейчас ресурсы 333.86 MiB на Windows; на macOS будет сопоставимо на каждую архитектуру).

## Последствия

- Публичных macOS-сборок, `.dmg`, нотаризации и macOS-канала обновлений нет; в README и интерфейсе не обещаем macOS.
- Порт остаётся возможным: web/server/core/audio-mixer/decoder уже кроссплатформенны, shell изолирует Win32 в отдельных модулях.
- Нельзя добавлять новую Windows-специфику в общий код (`apps/server`, `apps/web`, `packages/core`): только в shell через платформенные модули.
- Первым шагом к macOS, если он когда-нибудь понадобится, будет не порт, а подготовка: CI-матрица, вынос платформенных интерфейсов, документированный список Windows-вызовов (этот документ — его черновик).
