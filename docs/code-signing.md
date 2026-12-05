# Подпись кода MORA для Windows

5 декабря 2026. Сейчас установщик и исполняемый файл **не подписаны**: `Get-AuthenticodeSignature` возвращает `NotSigned`, SmartScreen показывает предупреждение. Это осознанное состояние сборки, а не ошибка конфигурации.

## Что именно не подписано

| Артефакт | Путь | Кто собирает |
| --- | --- | --- |
| Исполняемый файл приложения | `apps/desktop-tauri/src-tauri/target/release/mora-desktop-native.exe` | `tauri build --no-sign` в `package.mjs` |
| Установщик | `apps/desktop-tauri/dist-unified/MORA-Setup-<версия>.exe` | `unified-installer.mjs` через electron-builder (`signAndEditExecutable: false`) |
| Обновление | `latest.yml`, `.blockmap`, `.sha256` | `unified-installer.mjs` |

Подпись отключена в трёх местах:

- `apps/desktop-tauri/package.mjs`: `tauri build ... --no-sign`;
- `apps/desktop-tauri/unified-installer.mjs`: `signAndEditExecutable: false` и `CSC_IDENTITY_AUTO_DISCOVERY: 'false'`;
- `apps/desktop/electron-builder.json`: нет `win.certificateFile` / `signingHashAlgorithms`.

## Готовый помощник

В репозитории уже есть `apps/desktop-tauri/sign-windows.mjs`:

```powershell
node apps/desktop-tauri/sign-windows.mjs `
  apps/desktop-tauri/src-tauri/target/release/mora-desktop-native.exe `
  apps/desktop-tauri/dist-unified/MORA-Setup-0.4.48.exe
```

- Без `WINDOWS_CERT_PFX_BASE64`/`CSC_LINK` скрипт печатает `Windows signing skipped` и выходит с кодом 0 — его можно вызывать в любой сборке.
- С сертификатом подписывает каждый файл (`signtool sign /fd SHA256 /tr ... /td SHA256`) и сразу проверяет (`signtool verify /pa /all`); временный PFX удаляется.
- Понимает `WINDOWS_CERT_PFX_BASE64` + `WINDOWS_CERT_PASSWORD` и `CSC_LINK` (путь или `data:` URL) + `CSC_KEY_PASSWORD`; `SIGNTOOL_PATH` и `WINDOWS_TIMESTAMP_URL` — опционально.
- Тесты: `apps/desktop-tauri/test/sign-windows.test.ts` (8 тестов, без реального signtool).
- Важно: подпись **установщика** меняет его SHA-512, поэтому либо подписывайте до генерации `latest.yml`, либо разрешите electron-builder подписать NSIS сам (сертификат в env, без `CSC_IDENTITY_AUTO_DISCOVERY: 'false'`). Помощник для этого не пересчитывает `latest.yml`.

## Что нужно для подписи

1. **Сертификат Code Signing** для Windows: OV или EV, выпущенный публичным CA (DigiCert, Sectigo, GlobalSign и т.п.). EV даёт мгновенную репутацию SmartScreen, OV — со временем. Сертификат должен быть exportable в `.pfx` либо доступен через Azure Trusted Signing / Key Vault.
2. **Timestamp-сервер** RFC 3161, например `http://timestamp.digicert.com`.
3. **Секреты CI**: `WINDOWS_CERT_PFX_BASE64`, `WINDOWS_CERT_PASSWORD` (или доступ к Key Vault). В репозиторий секреты не попадают.
4. **Проверка**: `signtool verify /pa /all <file>` и `Get-AuthenticodeSignature <file>` → `Valid`.

## Вариант A: подпись через Tauri (сертификат в хранилище Windows)

В `apps/desktop-tauri/src-tauri/tauri.conf.json`:

```json
"bundle": {
  "windows": {
    "certificateThumbprint": "<SHA1 отпечаток сертификата>",
    "digestAlgorithm": "sha256",
    "timestampUrl": "http://timestamp.digicert.com"
  }
}
```

Затем в `package.mjs` убрать `--no-sign`. Tauri подпишет `mora-desktop-native.exe` до упаковки NSIS. Установщик NSIS, собранный electron-builder, всё равно нужно подписать отдельно (вариант B).

## Вариант B: подпись через electron-builder (установщик)

`unified-installer.mjs` собирает NSIS из уже готового exe. Чтобы electron-builder подписал установщик:

```js
win: {
  ...legacy.win,
  executableName: 'MORA',
  signAndEditExecutable: false, // exe подписывает Tauri/CI отдельно
  certificateFile: process.env.WINDOWS_CERT_PFX,
  certificatePassword: process.env.WINDOWS_CERT_PASSWORD,
  signingHashAlgorithms: ['sha256'],
  rfc3161TimeStampServer: 'http://timestamp.digicert.com',
  publisherName: 'MORA'
}
```

Либо оставить `CSC_LINK` / `CSC_KEY_PASSWORD` и убрать `CSC_IDENTITY_AUTO_DISCOVERY: 'false'` — electron-builder подхватит их сам.

## Вариант C: signtool в CI (универсально)

Перед `unified-installer.mjs`:

```powershell
$pfx = Join-Path $env:RUNNER_TEMP 'mora.pfx'
[IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:WINDOWS_CERT_PFX_BASE64))
& signtool.exe sign /fd SHA256 /f $pfx /p $env:WINDOWS_CERT_PASSWORD `
  /tr http://timestamp.digicert.com /td SHA256 `
  apps/desktop-tauri/src-tauri/target/release/mora-desktop-native.exe
```

После `unified-installer.mjs` — подписать `dist-unified/MORA-Setup-*.exe`. `latest.yml` и `.blockmap` пересчитать после подписи (SHA-512 в `latest.yml` должен соответствовать финальному файлу); `unified-installer.mjs` уже считает хеши, поэтому подпись установщика должна идти **до** генерации `latest.yml`, либо хеши нужно пересчитать.

## Порядок внедрения

1. Получить сертификат и проверить подпись вручную на одной сборке.
2. Добавить секреты в GitHub Actions (окружение `release`).
3. Встроить подпись exe до `unified-installer.mjs` и установщика — до `latest.yml`.
4. Проверить на чистой Windows VM: `Get-AuthenticodeSignature` для exe и setup, установка, обновление, отсутствие предупреждения SmartScreen (для EV — сразу, для OV — после накопления репутации).
5. Добавить в release checklist пункт «подпись проверена».

## Ограничения

- Без сертификата этот документ не меняет поведение сборки: она остаётся неподписанной.
- Подпись не заменяет проверку SHA-512 в автообновлении; это два независимых механизма.
- Для macOS понадобится отдельный Developer ID + notarization — см. `docs/adr-002-cross-platform.md`.
