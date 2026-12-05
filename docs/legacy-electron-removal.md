# Удаление legacy Electron: инвентаризация и план

5 декабря 2026. `apps/desktop` больше не является приложением: текущий десктоп — Tauri 2 в `apps/desktop-tauri`. Но папку нельзя удалить целиком: от неё зависят сборка установщика, CI и скрипты Tauri.

## Что лежит в `apps/desktop`

**Electron-оболочка (можно удалять после переноса):**
- `src/main.mjs`, `src/preload.cjs`, `src/error.html`, `src/app-update.mjs`, `src/discord-rpc.mjs`, `src/windows-media.mjs`, `src/idle-power.mjs`, `src/recovery.mjs`, `src/backend.ts`, `src/native-listening.ts`, `src/desktop-playback.ts`, `src/preparation-budget.ts`, `src/rust-audio.mjs`, `src/public-network.mjs`, `src/bounds.mjs`, `src/publish.mjs`, `src/migrate.mjs`, `src/resolver-update.mjs`;
- `test/` (тесты Electron-оболочки);
- `package.json` (Electron 44, electron-builder, electron-updater), `node_modules/` (не коммитится), `dist/` (не коммитится);
- корневые скрипты `desktop:dev`, `desktop:package`.

**Упаковка и общие ресурсы (используются Tauri-сборкой):**
- `electron-builder.json`, `installer.nsh`, `assets/`, `THIRD_PARTY.md` — читает `apps/desktop-tauri/unified-installer.mjs`;
- `build/` — готовые web/backend/ffmpeg/yt-dlp/audio/decoder/network/playback, читает `apps/desktop-tauri/package.mjs`;
- `scripts/build.mjs`, `fetch-ffmpeg.mjs`, `fetch-ytdlp.mjs` — вызываются из CI и из инструкции сборки Tauri;
- `scripts/cdp.mjs` — импортируют smoke-тесты Tauri (`shell-smoke.mjs`, `autonomy-smoke.mjs`);
- `src/publish.mjs`, `src/migrate.mjs`, `src/resolver-update.mjs`, `src/app-update.mjs` — импортирует `unified-installer.mjs` (это Node-модули, не Electron).

**Вывод:** «legacy Electron» — это оболочка и её тесты. Упаковка и четыре модуля остаются нужны, пока Tauri-сборка их использует.

## Почему нельзя просто `rm -rf apps/desktop`

- `apps/desktop-tauri/unified-installer.mjs` импортирует `../desktop/src/publish.mjs`, `migrate.mjs`, `resolver-update.mjs`, `app-update.mjs` и читает `electron-builder.json`, `assets/`, `THIRD_PARTY.md`.
- `apps/desktop-tauri/package.mjs` читает `apps/desktop/build` и `apps/desktop/THIRD_PARTY.md`.
- CI (`ci.yml`) вызывает `apps/desktop/scripts/fetch-ffmpeg.mjs`, `fetch-ytdlp.mjs`, `build.mjs`.
- Smoke-тесты Tauri импортируют `../desktop/scripts/cdp.mjs`.
- `fetch-ffmpeg.mjs` кладёт бинарники в `apps/desktop/vendor/ffmpeg`, откуда их берёт CI через `FFMPEG_PATH`.

## План поэтапного удаления

**Этап 1. Вынести общее (без изменения поведения).**
1. Создать `apps/packaging/` и перенести туда `electron-builder.json`, `installer.nsh`, `assets/`, `THIRD_PARTY.md`.
2. Создать `tools/desktop/` (или `apps/desktop-tauri/scripts/`) и перенести `build.mjs`, `fetch-ffmpeg.mjs`, `fetch-ytdlp.mjs`, `cdp.mjs`, `build-rust.mjs`.
3. Перенести `src/publish.mjs`, `src/migrate.mjs`, `src/resolver-update.mjs`, `src/app-update.mjs` в `apps/packaging/` или `apps/desktop-tauri/lib/`.
4. Обновить все импорты и пути в `unified-installer.mjs`, `package.mjs`, smoke-скриптах, CI.
5. Проверка: `node apps/desktop-tauri/unified-installer.mjs` на готовом `target/release` (или `--help`), `node apps/desktop-tauri/package.mjs` (долгая сборка), CI.

**Этап 2. Удалить оболочку.**
1. Удалить `apps/desktop/src/*` (кроме перенесённых), `apps/desktop/test/`, `apps/desktop/package.json`, `apps/desktop/tsconfig.json`, `apps/desktop/.gitignore`.
2. Убрать `apps/desktop` из корневого `typecheck`.
3. Удалить `desktop:dev`, `desktop:package` из корневого `package.json`.
4. Удалить `node_modules/electron`, `electron-builder`, `electron-updater` из lockfile, если больше нигде не используются. **Внимание:** electron-builder ещё нужен для NSIS — перенести зависимость на `apps/packaging`.

**Этап 3. Документация.**
1. `docs/ARCHITECTURE.md` — только Tauri-схема.
2. README — убрать упоминания старой оболочки.
3. `apps/desktop-tauri/README.md` — пути к скриптам после переноса.

**Критерии готовности:** `npm run typecheck` без `apps/desktop`; CI собирает установщик; `shell-smoke.mjs` проходит; в репозитории нет `apps/desktop/src/main.mjs` и `preload.cjs`; `grep -r "apps/desktop"` находит только исторические документы (или ничего).

## Что сделано (6 декабря 2026)

- Четыре общих Node-модуля перенесены в `apps/desktop-tauri/lib/`: `publish.mjs`, `migrate.mjs`, `resolver-update.mjs`, `app-update.mjs`. Импорты в `backend.ts`, `import.mjs`, `migrate-wrapper.mjs` и `test/app-updater.test.ts` обновлены.
- `scripts/cdp.mjs` перенесён в `apps/desktop-tauri/scripts/`; `shell-smoke.mjs` и `autonomy-smoke.mjs` больше не зависят от `apps/desktop`.
- В старых путях (`apps/desktop/src/*.mjs`, `apps/desktop/scripts/cdp.mjs`) оставлены тонкие re-export shim'ы для legacy-тестов.
- **Electron-оболочка удалена:** `src/main.mjs`, `src/preload.cjs`, `src/error.html` больше нет; из `apps/desktop/package.json` убраны `main` и скрипты `dev`/`package`, из корневого `package.json` — `desktop:dev`/`desktop:package`. Добавлен только `desktop:build` для общих ресурсов.
- Проверено: `node --check` и динамический импорт новых путей и shim'ов; `tsc -p apps/desktop-tauri` и `tsc -p apps/desktop` — 0; 24 теста перенесённых модулей и 38 тестов общего runtime (`bounds`, `idle-power`, `recovery`, `discord-rpc`, `windows-media`, `rust-audio`, `public-network`, `preparation-budget`, `native-listening`) проходят.
- **Третий этап:** `bounds.mjs`, `idle-power.mjs`, `public-network.mjs` перенесены в `apps/desktop-tauri/lib`; все `apps/desktop/test` обновлены на новые пути. Legacy `src/backend.ts` и его esbuild-entry удалены: Tauri собирает `tauri-backend.mjs` в `prepare.mjs`, а `build.mjs` теперь собирает только `analysisWorker`. Удалены Electron-инструменты `check-backend.mjs`/`check-reviewed-backend.mjs`. Каталог `apps/desktop/src` удалён полностью.
- Проверено: 49 из 51 теста перенесённых модулей проходят; два теста `migrate` в песочнице дают `status: null` из-за запрета piped-spawn (рядовой запуск wrapper'а подтверждает импорт и структуру ошибки). `tsc` всех пакетов — 0.
- **Не сделано:** в `apps/desktop` остались упаковочные `electron-builder.json`, `installer.nsh`, `assets/`, `THIRD_PARTY.md`, `scripts/build.mjs`, `fetch-*.mjs`, `vendor/`, `test/` и `build/`. Их нельзя удалить или перенести без полной Tauri/NSIS-сборки, которую песочница не позволяет проверить.
