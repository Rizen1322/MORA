# Матрица форматов MORA

Дата: 2026-12-05. Сгенерировано `tools/format-matrix.mjs` (2026-12-05T20:57:31.494Z).

Проверка: синтетический тон 440 Гц, 2.5 с, стерео, с тегами title/artist/album (44.1 кГц; opus — 48 кГц, потому что libopus в этой сборке не принимает 44.1 кГц). Файл создаётся FFmpeg из репозитория, импортируется через настоящий `apps/server/src/library.ts` во временную медиатеку, затем проверяются теги, probe-метаданные и запуск фонового анализа. Пользовательские файлы не читаются и не копируются.

## Окружение

- Платформа: `win32-x64`, Node `v26.12.1`.
- FFmpeg: `apps/desktop/vendor/ffmpeg/ffmpeg.exe` (apps/desktop/vendor/ffmpeg), `ffmpeg version n9.1-7-gb19b76de55-20261130 Copyright (c) 2000-2026 the FFmpeg developers`.
- FFprobe: `apps/desktop/vendor/ffmpeg/ffprobe.exe`. Server видит: `ffmpeg version n9.1-7-gb19b76de55-20261130 Copyright (c) 2000-2026 the FFmpeg developers`.
- Замечание о запуске: сессионная песочница запрещает piped stdio дочерних процессов, поэтому этот запуск использовал preload: TS транспилируется typescript.transpileModule, вывод ffmpeg/ffprobe идёт через унаследованные файловые дескрипторы. Анализатор, медиатека, БД, теги и очередь анализа — настоящий код репозитория; в обычном терминале команда не требует preload

Наличие кодеков в этой сборке FFmpeg (не в системе):

| Формат | Кодек | Кодек есть | Контейнер есть |
| --- | --- | --- | --- |
| wav | pcm_s16le | да | да |
| flac | flac | да | да |
| mp3 | libmp3lame | да | да |
| m4a | aac | да | да |
| ogg | libvorbis | да | да |
| opus | libopus | да | да |

## Результаты

| Формат | Статус | Размер | Кодек (probe) | Длительность | Теги (title/artist) | Анализ | BPM/ключ | Заметки |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| wav | OK | 441212 Б | pcm_s16le 44100 Гц/2 канала | 2.500 с | совпали (MORA format matrix wav / MORA format matrix) | done (1043 мс) | — / unknown | PCM 16 bit |
| flac | OK | 47109 Б | flac 44100 Гц/2 канала | 2.500 с | совпали (MORA format matrix flac / MORA format matrix) | done (257 мс) | — / unknown | FLAC lossless |
| mp3 | OK | 61630 Б | mp3 44100 Гц/2 канала | 2.500 с | совпали (MORA format matrix mp3 / MORA format matrix) | done (265 мс) | — / unknown | MP3 192 kbps |
| m4a | OK | 56556 Б | aac 44100 Гц/2 канала | 2.500 с | совпали (MORA format matrix m4a / MORA format matrix) | done (261 мс) | — / unknown | AAC 192 kbps in MP4 |
| ogg | OK | 11067 Б | vorbis 44100 Гц/2 канала | 2.500 с | совпали (MORA format matrix ogg / MORA format matrix) | done (265 мс) | — / A minor | Vorbis |
| opus | OK | 38111 Б | opus 48000 Гц/2 канала | 2.506 с | совпали (MORA format matrix opus / MORA format matrix) | done (259 мс) | — / A minor | Opus 96 kbps, 48 kHz (libopus rejects 44.1 kHz here) |

## Что проверено и что нет

- Импорт и метаданные прошли: wav, flac, mp3, m4a, ogg, opus.
- Пропущены: нет.
- Ошибки импорта/метаданных: нет.
- Фоновый анализ дошёл до done: wav, flac, mp3, m4a, ogg, opus.
- Фоновый анализ не дошёл до done: нет.

- Фикстуры — чистый тон 440 Гц, а не музыка: BPM, тональность и энергия доказывают только то, что анализатор запускается, и ничего не говорят о качестве анализа или переходов.
- Покрыт только путь импорта локального файла: HTTP-API импорта, загрузки из источников, воспроизведение, gapless и извлечение обложек не проверялись.
- Анализ файла 2.5 с по устройству получает предупреждение "short" (анализатор считает короткими всё, что меньше 30 с).
- Пользовательские файлы не читались и не копировались: всё сгенерировано во временной папке и удалено.
- Opus сгенерирован на 48 кГц: libopus в этой сборке FFmpeg принимает только 48/24/16/12/8 кГц и отклоняет 44.1 кГц, что для Opus нормально.

## Битые файлы

Отдельный тест `apps/server/test/corrupt-formats.test.ts` проверяет, что повреждённый или неподходящий файл отклоняется до записи в медиатеку, с типизированной ошибкой и без «полуимпортированной» строки:

| Вход | Ожидаемая ошибка | Строк в `tracks` |
| --- | --- | --- |
| Пустой `.mp3` | `empty` | 0 |
| `.txt` с текстом | `format` | 0 |
| `.mp3` с неразбираемыми байтами | `corrupt` | 0 |
| Валидный контейнер без аудиодорожки | `no-audio` | 0 |

Запись тегов проверена отдельно, на реальном файле: `apps/server/test/tag-write.test.ts` пишет WAV через `Library.writeTags`, затем читает теги обратно через `node-taglib-sharp` и проверяет, что `content_hash` изменился, а строка `analysis` перенесена на новый хеш. Это же путь использует авто-тегирование с включённой записью в файл.

## Воспроизведение

```powershell
node tools/format-matrix.mjs
node tools/format-matrix.mjs --keep-temp --duration=2.5 --format=wav,flac,mp3,m4a,ogg,opus
```

Полные данные: [format-matrix.json](format-matrix.json).

