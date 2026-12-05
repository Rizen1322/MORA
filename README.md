<div align="center">

<img src="logo.png" width="116" alt="MORA" />

# MORA

**Музыкальный плеер нового поколения с DJ-сведением (AutoMix), персональной «Моей волной» и Hi-Res аудиодвижком**

*Desktop music player built with Tauri 2, Rust DSP engine, and 26 intelligent AutoMix DJ transitions*

<p>
  <a href="https://github.com/Rizen1322/MORA/releases/latest">
    <img src="https://img.shields.io/github/v/release/Rizen1322/MORA?style=for-the-badge&color=4ade80&label=Release" alt="Latest Release" />
  </a>
  <a href="https://github.com/Rizen1322/MORA/releases">
    <img src="https://img.shields.io/github/downloads/Rizen1322/MORA/total?style=for-the-badge&color=2dd4bf&label=Downloads" alt="Downloads" />
  </a>
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4?style=for-the-badge&logo=windows&logoColor=white" alt="Windows 10/11" />
  <img src="https://img.shields.io/badge/Tauri%202%20%2B%20Rust-Native%20Audio-f97316?style=for-the-badge&logo=tauri&logoColor=white" alt="Tauri 2 + Rust" />
  <img src="https://img.shields.io/badge/UI-RU%20%2F%20EN-6366f1?style=for-the-badge" alt="Languages RU / EN" />
</p>

**[Скачать](#-скачать) · [Возможности](#-возможности) · [AutoMix](#-automix-и-dj-переходы) · [Галерея](#-галерея) · [Архитектура](#-архитектура) · [Сборка](#-быстрый-старт-и-сборка)**

<br />

<img src="docs/screenshots/v0.4/home.png" alt="MORA — Главный экран и Моя волна" width="100%" />

</div>

---

## 📥 Скачать

> [!TIP]
> Готовый установщик для Windows (`MORA-Setup-<версия>.exe`) доступен в разделе **[GitHub Releases](https://github.com/Rizen1322/MORA/releases/latest)**.  
> Внутри уже собраны **Node.js, Rust-аудиодвижок, декодеры и FFmpeg** — требуется только системный WebView2. Автообновление работает из приложения с проверкой SHA-256 и `.blockmap` ([подробнее](docs/desktop-auto-update.md)).

---

## ✨ Возможности

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🎛️ AutoMix и 26 DJ-переходов</h3>
      <ul>
        <li><strong>Умный планировщик <code>TransitionPlan</code></strong> — подбирает метод, точки входа/выхода, сдвиг темпа и кривые автоматизации по BPM, фразам, энергии и тональности.</li>
        <li><strong>26 фирменных стилей DJ Lab</strong> — сведение по битам с tempo glide, 3-полосный LR4-изолятор (250 Гц), моно-бас (&lt;120 Гц), DJ Drop, замедляющееся эхо, эхо-дроп, фильтр-чоппер.</li>
        <li><strong>Бит-гейт и вариации</strong> — ритмический gate-срез с авто-панорамой и две 4-тактовые ступенчатые схемы: <em>«вокал → бит»</em> и <em>«бит → вокал»</em>.</li>
        <li><strong>«Умный вход»</strong> — пропуск затяжных интро (0–75 сек) или режим «Сохранять начало» для альбомов и любимых треков.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🌊 Моя волна и источники</h3>
      <ul>
        <li><strong>Персональная «Моя волна»</strong> — бесконечный микс по медиатеке и Яндекс Музыке с настройкой энергии, характера подборки и защитой от дизлайков.</li>
        <li><strong>Работа без аккаунтов</strong> — поиск и воспроизведение публичных треков <strong>YouTube Music</strong>, <strong>YouTube</strong> и <strong>SoundCloud</strong>, онлайн-радио и офлайн-кэш.</li>
        <li><strong>Яндекс Музыка и Spotify</strong> — полный каталог артистов, волна, лайки, подмена на восстановленные записи и импорт плейлистов из Spotify, Apple Music и файлов.</li>
        <li><strong>Гибкая медиатека</strong> — локальные папки, дедупликация, версии треков, история, плейлисты и перенос базы.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🔊 Звук, тексты и DSP</h3>
      <ul>
        <li><strong>Нативный Rust-аудиодвижок</strong> — раздельная регулировка скорости и высоты тона (WSOLA с защитой атак), точный счётчик сэмплов, лимитер без клиппинга.</li>
        <li><strong>10-полосный эквалайзер</strong> — пресеты, баланс, моно-режим и автоматический запас по усилению (auto-headroom) поверх переходов AutoMix.</li>
        <li><strong>Синхронизированные тексты</strong> — поиск по LRCLIB и NetEase с очисткой служебных метаданных и режимом караоке на весь экран.</li>
        <li><strong>Hi-Res форматы</strong> — FLAC, WAV, ALAC, MP3, AAC/M4A, OGG/Opus, WavPack и другие форматы через нативный декодер и FFmpeg.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🔌 Экосистема и интеграции</h3>
      <ul>
        <li><strong>MCP-сервер</strong> — встроенный Model Context Protocol для AI-ассистентов: поиск, управление очередью, playback и «собери сет по настроению».</li>
        <li><strong>Скробблинг</strong> — нативная интеграция с <strong>Last.fm</strong> и <strong>ListenBrainz</strong> (Now Playing + отложенная очередь при офлайне).</li>
        <li><strong>Авто-тегирование</strong> — параллельный поиск метаданных и обложек высокого разрешения через <strong>MusicBrainz</strong> и <strong>YT Music</strong> в один клик.</li>
        <li><strong>Discord Rich Presence &amp; i18n</strong> — отображение текущего трека и стиля AutoMix в Discord, полный интерфейс на <strong>русском и английском (RU / EN)</strong>.</li>
      </ul>
    </td>
  </tr>
</table>

---

## 📸 Галерея

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/v0.4/wave.png" alt="Моя волна" width="100%" />
      <br /><sub><strong>Моя волна</strong> — адаптивный поток с тонкой настройкой энергии, характера и подбора для сведения</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/v0.4/sound.png" alt="10-полосный эквалайзер и DSP" width="100%" />
      <br /><sub><strong>Звук и DSP</strong> — скорость, высота тона и 10-полосный эквалайзер с авто-запасом поверх AutoMix</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/v0.4/library.png" alt="Медиатека и альбомы" width="100%" />
      <br /><sub><strong>Медиатека</strong> — альбомы, исполнители, жанры, анализ BPM/тональности и быстрый микс</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/v0.4/player.png" alt="Полноэкранный плеер MORA" width="100%" />
      <br /><sub><strong>Полноэкранный плеер</strong> — обложка, очередь «Далее», тексты и управление переходом</sub>
    </td>
  </tr>
</table>

---

## 🎧 AutoMix и DJ-переходы

Ядро [`packages/core`](packages/core) анализирует каждый трек без внешних системных зависимостей:

- **MIR-анализ:** BPM (с проверкой half/double), сетка долей и фраз (4/4), тональность, громкость BS.1770, тишина в начале/конце, профиль середины и баса.
- **Методы сведения:** плавный сдвиг темпа обеих дек (*tempo glide*, до ±12% по умолчанию), переходный темп-мост, **DJ Drop**, эхо-переходы, **Бит-гейт** (классический срез и ступенчатые варианты *«вокал → бит»* / *«бит → вокал»*), фильтр-чоппер, адаптивный кроссфейд и *gapless* для альбомов.
- **Управление в реальном времени:** настройки применяются даже к уже подготовленной паре, первое нажатие «Следующий» может запускать короткое сведение с текущей секунды, а перемотка во время наложения сохраняет затухание второй деки.

---

## 🧱 Архитектура

| Модуль | Назначение |
| --- | --- |
| [`packages/core`](packages/core) | Pure TypeScript DSP/MIR-ядро: анализ ритма/тональности/громкости, планировщик `TransitionPlan`, 2-дековый микшер, 26 DJ Lab стилей, рекомендатель «Моей волны». |
| [`apps/server`](apps/server) | Fastify + версионированная `node:sqlite` + worker threads: импорт, метаданные, авто-тегирование (MusicBrainz / YT Music), тексты, Last.fm / ListenBrainz, адаптеры каталогов и MCP-сервер. |
| [`apps/web`](apps/web) | React + Vite + Zustand: единый интерфейс для Windows-окна и локальной сети, RU/EN i18n, редактор переходов и AudioWorklet-микшер для браузера. |
| [`apps/desktop-tauri`](apps/desktop-tauri) | Оболочка Tauri 2 + WebView2, встроенный Node runtime (`apps/desktop-tauri/lib`), Discord RPC, автообновление и паковка единого установщика. |
| `crates/` / `audio-rust` | Нативный аудиодвижок на Rust, декодер форматов и сетевой слой без GIL и задержек браузера. |

> [!NOTE]
> Медиатека Windows-приложения хранится в `%LOCALAPPDATA%\MORA\data`; прежнюю папку (`data-dev`) можно перенести прямо в **Настройки → Перенести медиатеку**. Каталог `apps/desktop` содержит только упаковочные скрипты и утилиты сборки для Tauri.

---

## 🚀 Быстрый старт и сборка

### Веб-сервер и режим разработки (Windows, macOS, Linux)

Требуются **Node.js ≥ 22.13** и `ffmpeg` / `ffprobe` в `PATH` (или в `.env`):

```bash
git clone https://github.com/Rizen1322/MORA.git
cd MORA

npm ci
npm run demo:tracks   # синтетические демо-треки → examples/library
npm run build
npm start             # откройте http://localhost:4730
```

Для разработки с hot-reload:

```bash
npm run dev           # backend :4730 + Vite :5173
npm run typecheck     # проверка типов по всему монорепозиторию
npm test              # полный набор тестов
```

### Десктопный установщик для Windows (Tauri 2)

Требуются **Rust (GNU toolchain)**, **CMake**, **LLVM/Clang** и **Node.js ≥ 22.13**. Подробная пошаговая инструкция — в [`apps/desktop-tauri/README.md`](apps/desktop-tauri/README.md).

```bash
npm run demo:tracks
node apps/desktop/scripts/fetch-ytdlp.mjs
node apps/desktop-tauri/scripts/unified-installer.mjs
```

---

## 📚 Документация и проверки

- **Сборка и обновление десктопа:** [`apps/desktop-tauri/README.md`](apps/desktop-tauri/README.md) · [`docs/desktop-auto-update.md`](docs/desktop-auto-update.md) · [`docs/desktop-windows.md`](docs/desktop-windows.md)
- **Источники и интеграции:** [`docs/public-sources.md`](docs/public-sources.md) · [`docs/yandex-integration.md`](docs/yandex-integration.md) · [`docs/yandex-uncensored.md`](docs/yandex-uncensored.md)
- **Аудиоанализ и валидация:** [`docs/apple-automix.md`](docs/apple-automix.md) · [`docs/validation.md`](docs/validation.md) · [`docs/real-library-validation.md`](docs/real-library-validation.md)
- **Релизы:** [`docs/release-notes-0.4.49.md`](docs/release-notes-0.4.49.md)

### 📱 Доступ с телефона и локальная сеть

Веб-интерфейс адаптирован для мобильных экранов: достаточно запустить сервер с `HOST=0.0.0.0` и `ACCESS_TOKEN` для доступа по локальной сети (с поддержкой MediaSession на экране блокировки). Нативный клиент для iOS развивается в отдельной ветке `ios`.

---

## 📄 Лицензии

Собственный код проекта распространяется под лицензией проекта. Основные открытые зависимости: React, Vite, Fastify, music-metadata, zustand, Phosphor Icons (MIT), шрифты Inter и Oswald (SIL OFL), коэффициенты K-фильтра по схеме libebur128 (MIT), необязательный Hybrid Demucs (MIT). GPL/AGPL-аудиобиблиотеки (Mixxx, Essentia, Rubber Band) в кодовую базу не включаются; системный FFmpeg используется как внешний бинарный инструмент.
