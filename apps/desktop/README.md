# apps/desktop — упаковка и legacy-тесты

Исходников Electron-приложения здесь больше нет: `src/` удалён, `main.mjs`/`preload.cjs`/`error.html` и legacy `backend.ts` тоже. Текущее приложение — Tauri 2 в [`apps/desktop-tauri`](../desktop-tauri/README.md); его runtime и общие модули живут в [`apps/desktop-tauri/lib`](../desktop-tauri/lib/).

Здесь остались:

1. **Упаковка:** `electron-builder.json`, `installer.nsh`, `assets/`, `THIRD_PARTY.md` — их читает `apps/desktop-tauri/unified-installer.mjs`, чтобы собрать NSIS-установщик из готового Tauri-exe.
2. **Общие ресурсы:** `build/` — web, analysis worker, playback, ffmpeg, yt-dlp, Rust-хелперы; их готовит `scripts/build.mjs` (`desktop:build`) и читает `apps/desktop-tauri/package.mjs`.
3. **Legacy-тесты:** `test/` проверяет модули, которые уже перенесены в `apps/desktop-tauri/lib`; сами тесты пока остаются здесь.
4. **Скрипты загрузки:** `scripts/fetch-ffmpeg.mjs`, `fetch-ytdlp.mjs`, `build-rust.mjs`, `build.mjs`.

`build.mjs` больше не собирает `build/backend/backend.mjs` (legacy Electron backend): Tauri собирает свой `tauri-backend.mjs` в `apps/desktop-tauri/prepare.mjs`. Команды `desktop:dev`/`desktop:package` удалены; используйте [инструкцию Tauri](../desktop-tauri/README.md).

Оставшийся план — вынести упаковочные ресурсы и удалить каталог: [`docs/legacy-electron-removal.md`](../../docs/legacy-electron-removal.md).
