> **MORA для Windows работает на нативном Rust (`egui` + `Symphonia` + `mora-audio`)** — без Node.js, Tauri, Electron, WebView2 и тяжёлого FFmpeg-бандла.  
> Ветка [`old-build`](https://github.com/Rizen1322/MORA/tree/old-build) сохраняет исходники прошлой версии `0.5.24`. Подробнее о десктопном клиенте — в [apps/desktop-rust/README.md](apps/desktop-rust/README.md).

<div align="center">

<img src="logo.png" width="116" alt="MORA" />

# MORA

**Нативный музыкальный плеер на Rust с AutoMix DJ-сведением, «Моей волной», локальной библиотекой и iOS-клиентом**

*Native Rust + egui desktop music player with 26 AutoMix DJ transitions, Symphonia audio engine, and iOS companion*

<p>
  <a href="https://github.com/Rizen1322/MORA/releases/latest">
    <img src="https://img.shields.io/github/v/release/Rizen1322/MORA?style=for-the-badge&color=4ade80&label=Release" alt="Latest Release" />
  </a>
  <a href="https://github.com/Rizen1322/MORA/releases">
    <img src="https://img.shields.io/github/downloads/Rizen1322/MORA/total?style=for-the-badge&color=2dd4bf&label=Downloads" alt="Downloads" />
  </a>
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011-0078D4?style=for-the-badge&logo=windows&logoColor=white" alt="Windows 10/11" />
  <img src="https://img.shields.io/badge/Rust%20%2B%20egui-Native%20Audio-f97316?style=for-the-badge&logo=rust&logoColor=white" alt="Rust + egui" />
  <img src="https://img.shields.io/badge/UI-RU%20%2F%20EN-6366f1?style=for-the-badge" alt="Languages RU / EN" />
</p>

**[Скачать](#-скачать) · [Почему Rust](#-нативный-rust-против-0524) · [Возможности](#-возможности) · [Кастомизация и ИИ](#-кастомизация-и-ии-стили) · [Архитектура](#-архитектура) · [Сборка](#-сборка-из-исходников)**

</div>

---

## 📥 Скачать

> [!TIP]
> Готовый установщик для Windows (`MORA-Setup-<версия>.exe`, ~28 МиБ) доступен в **[GitHub Releases](https://github.com/Rizen1322/MORA/releases/latest)**.  
> - **Автообновление:** клиент проверяет `latest.yml`, скачивает установщик в фоне с проверкой **SHA-512** и предлагает перезапуск в один клик. Пользователи `0.5.24` (Tauri) обновляются на нативную ветку автоматически.  
> - **Совместимость данных:** при переходе с `0.5.24` медиатека (`automix.sqlite`), плейлисты, лайки, история и настройки читаются на месте без потери данных.

---

## ⚡ Нативный Rust против `0.5.24`

| Показатель (Windows x64) | `0.5.24` (Tauri + Node + WebView2) | `0.6.x` (Native Rust + egui) | Разница |
|---|---:|---:|---|
| **Память в простое** | 308,7 МиБ (дерево процессов) | **51,5 МиБ** (1 процесс) | **−83% (−6×)** |
| **Память в трее** | — | **47,3 МиБ** | — |
| **30 открытий плеера (PSS / FD)** | 825,5 МиБ / 407 FD | **156,3 МиБ / 22 FD** | **−81% / −95% FD** |
| **Размер установщика** | 96,46 МиБ | **~27,9 МиБ** | **−71%** |

---

## ✨ Возможности

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🎛️ AutoMix и 26 DJ-переходов</h3>
      <ul>
        <li><strong>Умный планировщик</strong> — подбирает метод, точки входа/выхода, сдвиг темпа и кривые автоматизации по BPM, фразам, энергии и тональности.</li>
        <li><strong>26 стилей DJ Lab</strong> — сведение по битам с tempo glide, 3-полосный LR4-изолятор, моно-бас, DJ Drop, эхо-переходы, бит-гейт и фильтр-чоппер.</li>
        <li><strong>«Умный вход»</strong> — пропуск затяжных интро (0–75 с) или режим сохранения начала для альбомов и любимых треков.</li>
        <li><strong>Экспорт микса</strong> — сохранение сведённого микса или альбома нативно в WAV (и в MP3/M4A при наличии <code>ffmpeg</code> в <code>PATH</code>).</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🌊 Источники и Моя волна</h3>
      <ul>
        <li><strong>Яндекс Музыка</strong> — Моя волна с тонкой настройкой, любимые треки, плейлисты, синхронизация лайков/дизлайков и <strong>«Восстановленные треки»</strong> (каталоги <code>FckCensorData</code> / <code>FkCensorData</code> с фоновым кэшем и откатом).</li>
        <li><strong>Spotify, YouTube Music, SoundCloud, Subsonic / Navidrome</strong> — поиск, стриминг, импорт плейлистов и офлайн-кэш.</li>
        <li><strong>Локальная медиатека</strong> — папки с автосканированием, анализ BPM/тональности/громкости, дедупликация и умные плейлисты.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🔊 Звук, тексты и iOS</h3>
      <ul>
        <li><strong>Symphonia + WSOLA</strong> — нативное декодирование FLAC, WAV, ALAC, MP3, AAC/M4A, OGG/Opus, MKV; раздельная скорость и высота тона, лимитер и 10-полосный эквалайзер.</li>
        <li><strong>Синхронизированные тексты</strong> — поиск по Яндекс Музыке, LRCLIB и NetEase с редактором таймингов и полноэкранным караоке.</li>
        <li><strong>MORA для iOS</strong> — нативный клиент в <a href="apps/ios"><code>apps/ios</code></a> и <a href="apps/mobile"><code>apps/mobile</code></a> на общем аудиоядре <code>packages/audio-rust</code>.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🔌 Комнаты, Discord и RU / EN</h3>
      <ul>
        <li><strong>Совместное прослушивание</strong> — комнаты через LAN или Relay-сервер с быстрым поллингом (500 мс), мгновенной доводкой позиции после загрузки и фильтром RTT-всплесков.</li>
        <li><strong>Discord Rich Presence и голосовой бот</strong> — отображение обложки трека (с авто-поиском через iTunes / Deezer) и трансляция локальных треков в голосовой канал (<code>discord-voice</code>).</li>
        <li><strong>Last.fm &amp; ListenBrainz</strong> — нативный скробблинг с офлайн-очередью.</li>
        <li><strong>RU / EN локализация</strong> — автоопределение языка ОС или ручное переключение в настройках.</li>
      </ul>
    </td>
  </tr>
</table>

---

## 🎨 Кастомизация и ИИ-стили

Редактор оформления (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>,</kbd>) позволяет менять весь внешний вид плеера в реальном времени:

- **4 темы:** Тёмная, AMOLED Чёрная, Динамическая (по цветам обложки) и Светлая.
- **Конструктор макета (Drag & Drop):** перестановка и скрытие блоков на Главной, в Моей волне, полном плеере, боковом меню и нижней панели, 9 анимированных фонов плеера.
- **CSS / JSON V2 и промпт для нейросети:** парсер CSS поддерживает `#hex`, `rgb()`/`rgba()`, `hsl()`/`hsla()`, `var(--token)`, `px`/`rem`/`em` и markdown-блоки (```` ```css ```` / ```` ```json ````). В редакторе есть кнопка копирования готового **промпта для нейросети** (с опцией прикрепить текущий профиль) и кнопка **«Проверить»** с диагностикой.
- **Виджеты:** текстовые виджеты на Главную, в плеер и док с готовым промптом для генерации через ИИ.

---

## 🧱 Архитектура

| Модуль | Назначение |
| --- | --- |
| [`apps/desktop-rust`](apps/desktop-rust) | Основное десктопное приложение MORA на Rust + `egui`: UI, воспроизведение, локализация, комнаты, Discord, автообновление. |
| [`packages/audio-rust`](packages/audio-rust) | Нативное аудиоядро: MIR-анализ (BPM, фразы, тональность, LUFS), планировщик переходов и 2-дековый микшер. |
| [`packages/decoder-rust`](packages/decoder-rust) | Потоковый декодер форматов поверх `symphonia`. |
| [`apps/ios`](apps/ios) · [`apps/mobile`](apps/mobile) | Нативное приложение MORA для iOS. |
| [`apps/desktop-tauri`](apps/desktop-tauri) · [`apps/desktop`](apps/desktop) | Конфигурация NSIS-установщика и проверка совместимости обновлений с `0.5.24`. |
| Ветка [`old-build`](https://github.com/Rizen1322/MORA/tree/old-build) | Архивная версия `0.5.24` (Tauri + Node.js + React). |

> [!NOTE]
> Профиль Windows хранится в `%LOCALAPPDATA%\MORA\data` (`native.sqlite`, при наличии `automix.sqlite` читается в режиме read-only).

---

## 🛠️ Сборка из исходников

Требуются: **Rust** (edition 2024), **CMake** (для `opus` в фиче `discord-voice`) и **Node.js ≥ 22** (только для сборки NSIS-установщика).

```powershell
# Запуск тестов
$env:CMAKE_POLICY_VERSION_MINIMUM = "3.5"
cargo --config apps/desktop-rust/.cargo/config.toml test --features discord-voice --locked --manifest-path apps/desktop-rust/Cargo.toml

# Релизная сборка Windows-бинарника (LTO + strip)
cargo --config apps/desktop-rust/.cargo/config.toml build --release --features discord-voice --locked --manifest-path apps/desktop-rust/Cargo.toml
```

Сборка NSIS-установщика:

```powershell
npm ci --ignore-scripts
node apps/desktop-rust/package-windows.mjs <каталог-с-MORA.exe> <каталог-ресурсов-с-yt-dlp>
```
