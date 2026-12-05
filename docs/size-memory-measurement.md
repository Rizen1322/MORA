# Размеры и память MORA: измерения

5 декабря 2026. Только фактические измерения этой сессии; всё, что измерить не удалось, перечислено отдельно и не заменено оценками. Ни одно число не взято из прежних отчётов Electron-эпохи (`docs/desktop-windows.md`) — те размеры относились к другой оболочке.

## Окружение

| Параметр | Значение | Как получено |
| --- | --- | --- |
| ОС | Microsoft Windows 10.0.26300 (x64) | `[System.Runtime.InteropServices.RuntimeInformation]::OSDescription` |
| CPU | AMD Ryzen 5 9600X 6-Core (12 логических) | `[Environment]::ProcessorCount`, реестр `HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0` |
| Свободная RAM в момент замера | 15 335 МБ | `Get-Counter '\Memory\Available MBytes'` (общий объём через CIM в этой сессии недоступен) |
| Node | v26.12.1 | `node --version` |
| Версия приложения | 0.4.48 | `apps/desktop-tauri/src-tauri/tauri.conf.json`, `dist-unified/latest.yml` |
| Время снимка размеров | 2026-12-05 23:54:07 +03:00 | `Get-Date` |
| Версия установщика в `latest.yml` | 0.4.48, releaseDate `2026-12-05T20:43:44.676Z` | `dist-unified/latest.yml` |

Все размеры — в байтах и в MiB (1 МиБ = 1 048 576 байт). PowerShell в русской локали печатает десятичную запятую — в таблицах ниже точка, чтобы не смешивать с разделителем тысяч.

## Команды

Размер каталога (рекурсивно, только файлы):

```powershell
Get-ChildItem -LiteralPath <путь> -Recurse -File | Measure-Object -Property Length -Sum
```

Размер файла и подпись:

```powershell
Get-Item -LiteralPath <файл> | Select-Object Length
Get-AuthenticodeSignature -LiteralPath <файл> | Select-Object Status
```

## 1. Артефакты текущей версии 0.4.48

| Артефакт | Файлы | Байты | MiB |
| --- | --- | --- | --- |
| `apps/desktop-tauri/dist-unified/MORA-Setup-0.4.48.exe` | 1 | 105 945 425 | 101.04 |
| `apps/desktop-tauri/dist-unified/MORA-Setup-0.4.48.exe.blockmap` | 1 | 111 052 | 0.11 |
| `apps/desktop-tauri/dist-unified/latest.yml` | 1 | 340 | 0.00 |
| `apps/desktop-tauri/dist-unified/MORA-Setup-0.4.48.exe.sha256` | 1 | 88 | 0.00 |

`Get-AuthenticodeSignature` для установщика 0.4.48 и для `mora-desktop-native.exe` возвращает `NotSigned` — подписи нет (см. `docs/code-signing.md`).

## 2. Каталоги

| Путь | Файлы | Байты | MiB | Комментарий |
| --- | --- | --- | --- | --- |
| `apps/desktop-tauri/dist-unified/` | 84 | 2 807 774 029 | 2 677.70 | **Все** исторические установщики 0.4.14–0.4.48, blockmap и sha256; не равно размеру одной поставки |
| `apps/desktop-tauri/src-tauri/target/release/resources/` | 609 | 350 077 017 | 333.86 | Текущий ресурсный payload (копируется в установщик) |
| `apps/desktop-tauri/build/` | 455 | 318 319 289 | 303.57 | Свежая сборка общих ресурсов до копирования в `target/release` |
| `apps/web/dist/` | 60 | 2 546 244 | 2.43 | Vite-сборка веб-клиента |
| `apps/server/dist/` | — | — | — | **Отсутствует**: backend собирается esbuild-ом в `build/backend`, отдельного `apps/server/dist` нет |

### 2.1. Ресурсы по каталогам (`target/release/resources/`)

| Каталог | Файлы | MiB | Что внутри (крупнейшее) |
| --- | --- | --- | --- |
| `ffmpeg/` | 12 | 154.67 | `avcodec-63.dll` 90.49, `avfilter-12.dll` 30.77, `avformat-63.dll` 21.92, `avdevice`/`avutil`/`swscale`/`swresample`, `ffmpeg.exe`, `ffprobe.exe` |
| `node/` | 2 | 83.14 | `node.exe` 83.00 (Node 22.23.4 win-x64), `LICENSE` |
| `web/` | 214 | 32.69 | SPA (текущая сборка ≈ 2.4 MiB) **плюс 209 устаревших хешированных бандлов** прошлых сборок |
| `yt-dlp/` | 142 | 29.64 | `yt-dlp.exe` 6.93, Python 3.10 и DLL-зависимости |
| `network/` | 15 | 9.80 | `mora-network.exe` 7.28 + лицензии Rust-библиотек |
| `decoder/` | 15 | 7.07 | `mora-decode.exe` 4.91 + лицензии |
| `backend/` | 178 | 6.89 | `tauri-backend.mjs` 3.73, `node_modules/node-taglib-sharp` (`index.cjs` 1.72), `analysisWorker.mjs` 0.10, `import.mjs`, `migrate.mjs` |
| `audio/` | 16 | 6.18 | `mora-audio.exe` 4.06, `mora-smtc.exe` 0.36 + лицензии |
| `shell-licenses/` | 14 | 3.76 | лицензии оболочки |
| `THIRD_PARTY.md` | 1 | 0.01 | 5 564 байт |

### 2.2. Реальный размер установки

Исполняемая часть вне `resources/`:

| Файл | Байты | MiB |
| --- | --- | --- |
| `apps/desktop-tauri/src-tauri/target/release/mora-desktop-native.exe` | 23 230 976 | 22.15 |
| `apps/desktop-tauri/src-tauri/target/release/WebView2Loader.dll` | 160 880 | 0.15 |

Оценка распакованной установки (exe + WebView2Loader + `resources/`):

- **как есть в этом рабочем каталоге: 333.86 + 22.15 + 0.15 ≈ 356 MiB**;
- **после чистой пересборки: ≈ 326 MiB** — в `resources/web/` лежат 209 устаревших бандлов на 30.3 MiB (`resources/web` 32.69 MiB против `build/web` 2.40 MiB; `resources` ровно на эти 30.29 MiB больше `build`). Это накопление инкрементальных сборок, а не содержимое одной поставки.

Сжатие установщика: 101.04 MiB NSIS против ≈ 326–356 MiB на диске. WebView2 в поставку не входит — используется системный (см. README десктопа).

## 3. Методика измерения RAM

Замерять можно только на одноразовом профиле. **Реальный профиль `%LOCALAPPDATA%\MORA` измерять нельзя** — это живые данные пользователя. Приложение умеет работать со своим каталогом: `AUTOMIX_PROFILE_DIR` (профиль + `tauri-secret.bin` + `desktop.json`) и `AUTOMIX_DATA_DIR` (медиатека). `AUTOMIX_TEST=1` скрывает окно, `MORA_PACKAGED=1` берёт ресурсы рядом с exe.

Подготовка (одноразовый профиль, музыка только из своей тестовой папки/демо-треков `npm run demo:tracks`):

```powershell
$profile = Join-Path $env:TEMP ("mora-ram-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $profile | Out-Null
$env:AUTOMIX_PROFILE_DIR = $profile
$env:AUTOMIX_TEST = '1'          # скрытое окно, не мешает пользователю
$env:MORA_PACKAGED = '1'
$env:MORA_BUILD_MODE = 'release'
$exe = Join-Path (Get-Location).Path 'apps\desktop-tauri\src-tauri\target\release\mora-desktop-native.exe'
$app = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
```

Снимок процессов: приложение запускает второй процесс (собственный Node-backend) и процессы WebView2. Дерево строится по `ParentProcessId`:

```powershell
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine
# дерево от $app.Id: итеративно добавить всех, чей ParentProcessId уже в наборе
Get-Process -Id <pid> | Select-Object WorkingSet64, PrivateMemorySize64
```

Если `Get-CimInstance` недоступен (в этой сессии он отдаёт «Отказано в доступе»), допустим запасной путь: `Get-Process` до запуска приложения зафиксировать уже существующие pid-ы, после запуска брать только новые процессы с `Name` из `mora-desktop-native/node/msedgewebview2` и сравнивать `StartTime` с моментом запуска. Колонки отчёта: роль (shell / backend / renderer / GPU / network / utility), PID, `WorkingSet64` (WS), `PrivateMemorySize64` (private), `CommandLine` для определения `--type=` у WebView2.

Сценарии (каждый — на свежем профиле, окно поверх остальных, иначе Chromium/WebView2 перестаёт рисовать):

1. **Простой, 60 с.** Запуск, дождаться готовности плеера, ничего не играет, снять snapshot на 20-й и 60-й секунде (второй — после стабилизации).
2. **Воспроизведение, 5 мин.** Импортировать 2–3 локальных трека (лучше lossless), включить AutoMix, играть 5 минут с переходами; snapshot каждые 10 с, в отчёт — медиана и пик по WS/private и число underrun из состояния движка.
3. **Трей.** Включить «Закрывать окно в трей», закрыть окно (WM_CLOSE), музыка играет; через 60 с — snapshot; отдельно проверить, что renderer не приостановлен.
4. **Анализ на импорте** (если нужен CPU/память воркеров): импорт пачки и snapshot во время анализа.

Для каждого сценария писать: сценарий, время после старта, сумма WS/private по дереву и по ролям, версию сборки, профиль (обязательно одноразовый).

## 4. Что измерить не удалось и почему

- **RAM приложения не измерена.** В этой сессии запуск packaged-сборки 0.4.48 с одноразовым профилем дошёл до старта shell, но backend упал: `backend start failed Error: spawn EPERM ... at startRustNetwork (.../resources/backend/tauri-backend.mjs)` → `Tauri startup: spawn EPERM`. Причина — ограничение окружения: дочерним процессам запрещены pipes/named pipes, поэтому backend не поднимает `mora-network.exe`; приложение остаётся в состоянии ошибки запуска. Единственный измеренный процесс (`mora-desktop-native.exe`, 19.5 MiB WS) — это неудавшийся старт, а не рабочее приложение; использовать это число как «память MORA» нельзя. Нужен обычный интерактивный сеанс Windows.
- **Воспроизведение 5 минут и трей** не измерялись по той же причине: без backend нет медиатеки и звука.
- **Установленный размер** не проверен установкой на чистую машину: установщик только измерен на диске. Установка пишет в `%LOCALAPPDATA%\Programs\MORA`; на этой машине она не выполнялась.
- **Дисковые кэши после работы** (PCM-кэш, SQLite, профиль Chromium/WebView2) не измерялись — они появляются только в рабочем сеансе. Прежние числа (PCM 329 МБ, база 0.9 МБ, профиль 17 МБ) относятся к Electron-сборке 0.1.0 и к Tauri не применимы.
- **`dist-unified` в целом (2.68 ГиБ)** — это склад всех версий; для оценки поставки использовать только артефакты 0.4.48.
- Общий объём RAM машины не прочитан (CIM запрещён в сессии); свободная RAM в момент снимка — 15 335 МБ.

## 5. Воспроизведение размеров

```powershell
Set-Location <репозиторий>
$paths = @(
  'apps/desktop-tauri/dist-unified',
  'apps/desktop-tauri/src-tauri/target/release/resources',
  'apps/desktop-tauri/build',
  'apps/web/dist'
)
foreach ($p in $paths) {
  $s = Get-ChildItem -LiteralPath $p -Recurse -File | Measure-Object -Property Length -Sum
  "{0}`tfiles={1}`tbytes={2}`tMiB={3:N2}" -f $p, $s.Count, $s.Sum, ($s.Sum / 1MB)
}
```

Ожидаемые значения на момент снимка: 84/2 807 774 029, 609/350 077 017, 455/318 319 289, 60/2 546 244. Числа меняются после каждой пересборки, поэтому их нужно перечитывать, а не переносить из этого документа.
