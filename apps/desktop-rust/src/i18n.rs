pub mod automix;

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Lang {
    #[default]
    Auto,
    Ru,
    En,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Locale {
    Ru,
    En,
}

static ACTIVE_LANG: AtomicU8 = AtomicU8::new(0);

impl Lang {
    fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Ru,
            2 => Self::En,
            _ => Self::Auto,
        }
    }

    fn as_u8(self) -> u8 {
        match self {
            Self::Auto => 0,
            Self::Ru => 1,
            Self::En => 2,
        }
    }
}

pub fn parse_locale(tag: &str) -> Locale {
    let trimmed = tag.trim();
    if trimmed
        .get(..2)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("ru"))
    {
        Locale::Ru
    } else {
        Locale::En
    }
}

pub fn detect_system_locale() -> Locale {
    #[cfg(not(test))]
    {
        static DETECTED: std::sync::OnceLock<Locale> = std::sync::OnceLock::new();
        *DETECTED.get_or_init(|| {
            if let Ok(val) = std::env::var("MORA_LANG")
                && !val.trim().is_empty()
            {
                return parse_locale(&val);
            }

            #[cfg(target_os = "windows")]
            {
                unsafe extern "system" {
                    fn GetUserDefaultUILanguage() -> u16;
                }
                // Primary language ID 0x19 is LANG_RUSSIAN.
                let lang_id = unsafe { GetUserDefaultUILanguage() };
                if lang_id & 0x3ff == 0x19 {
                    Locale::Ru
                } else {
                    Locale::En
                }
            }

            #[cfg(not(target_os = "windows"))]
            {
                for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
                    if let Ok(val) = std::env::var(var)
                        && !val.trim().is_empty()
                    {
                        return parse_locale(&val);
                    }
                }
                Locale::En
            }
        })
    }

    #[cfg(test)]
    {
        if let Ok(val) = std::env::var("MORA_LANG")
            && !val.trim().is_empty()
        {
            return parse_locale(&val);
        }
        Locale::Ru
    }
}

pub fn set_lang(lang: Lang) {
    ACTIVE_LANG.store(lang.as_u8(), Ordering::Relaxed);
}

pub fn lang() -> Lang {
    Lang::from_u8(ACTIVE_LANG.load(Ordering::Relaxed))
}

pub fn locale() -> Locale {
    match lang() {
        Lang::Auto => detect_system_locale(),
        Lang::Ru => Locale::Ru,
        Lang::En => Locale::En,
    }
}

pub fn tr<'a>(ru: &'a str, en: &'a str) -> &'a str {
    match locale() {
        Locale::Ru => ru,
        Locale::En => en,
    }
}

// Keep format arguments checked by the compiler in both languages.
macro_rules! format_tr {
    ($ru:literal, $en:literal $(, $($args:tt)*)?) => {
        match $crate::i18n::locale() {
            $crate::i18n::Locale::Ru => format!($ru $(, $($args)*)?),
            $crate::i18n::Locale::En => format!($en $(, $($args)*)?),
        }
    };
}
pub(crate) use format_tr;

// These labels belong to constant tables or double as persisted identifiers.
// Translate them only when presenting them, never when matching stored data.
pub fn label(text: &str) -> &str {
    if locale() == Locale::Ru {
        return text;
    }
    match text {
        "По характеру" | "Характер" => "Selection",
        "По языку" | "Язык" => "Language",
        "Под настроение" | "Настроение" => "Mood",
        "Любое" | "Любой" => "Any",
        "Незнакомое" => "New to you",
        "Популярное" => "Popular",
        "Русский" => "Russian",
        "Иностранный" => "Other languages",
        "Без слов" => "Instrumental",
        "Бодрое" | "Энергично" => "Energetic",
        "Весёлое" | "Веселое" => "Cheerful",
        "Спокойное" | "Тихо" => "Calm",
        "Грустное" => "Sad",
        "Ровно" => "Flat",
        "Больше баса" => "Bass boost",
        "Вокал" => "Vocals",
        "Тихое прослушивание" => "Quiet listening",
        "Электроника" => "Electronic",
        "Соединение с Discord потеряно. Запустите бота заново." => {
            "Lost connection to Discord. Restart the bot."
        }
        "Discord не открыл голосовое соединение. Проверьте права бота и доступ к сети." => {
            "Discord could not connect to voice. Check bot permissions and network access."
        }
        "Discord подключён" => "Discord connected",
        "Ожидание настольного Discord…" => "Waiting for Discord desktop…",
        "Discord отклонил статус" => "Discord rejected the status",
        "Треки" => "Tracks",
        "Артисты" => "Artists",
        "Альбомы" => "Albums",
        "Плейлисты" => "Playlists",
        "Подкасты" => "Podcasts",
        "Выпуски" => "Episodes",
        "голоса наложились" => "overlapping vocals",
        "провал громкости" => "volume dip",
        "резко" => "too abrupt",
        "сбился ритм" => "off beat",
        "обрезало начало" => "intro cut off",
        "Текучий свет" => "Liquid light",
        "Цвета обложки меняются вместе с музыкой" => {
            "Cover colors move with the music"
        }
        "Размытая обложка" => "Blurred cover",
        "Мягкий свет и плавное смешение цветов" => {
            "Soft light and smooth color blends"
        }
        "Чёрный фон с деликатным свечением на басах" => {
            "Black background with a subtle bass glow"
        }
        "Спектр" => "Spectrum",
        "Полосы показывают энергию разных частот" => {
            "Bars show energy across frequencies"
        }
        "Северное сияние" => "Northern lights",
        "Свет над обложкой в цветах трека" => {
            "Light above the cover in the track’s colors"
        }
        "ASCII-градиент" => "ASCII gradient",
        "Поле символов" => "Character field",
        "Неоновые символы" => "Neon characters",
        "Мягкий свет" => "Soft light",
        "Контурные волны" => "Contour waves",
        "Линии и контуры" => "Lines and contours",
        "Микрорешётка" => "Microgrid",
        "Тонкая текстура" => "Fine texture",
        "Чистая полоса" => "Clean bar",
        "Винил-клуб" => "Vinyl club",
        "Минимал" => "Minimal",
        "Неоновая студия" => "Neon studio",
        "Тёплый аналог" => "Warm analog",
        "Полный плеер" => "Full player",
        "Главная" => "Home",
        "Моя волна" => "My Wave",
        "Боковое меню" => "Sidebar",
        "Нижний плеер" => "Bottom player",
        "Название, артист и альбом" => "Title, artist and album",
        "Полоса прогресса" => "Progress bar",
        "Кнопки воспроизведения" => "Playback controls",
        "Действия с треком и громкость" => "Track actions and volume",
        "Следующий трек" => "Next track",
        "Приветствие и поиск" => "Greeting and search",
        "Продолжить прослушивание" => "Continue listening",
        "Карточка Моей волны" => "My Wave card",
        "Недавнее прослушивание" => "Recently played",
        "Для тебя" => "For you",
        "Быстрые ссылки" => "Quick links",
        "Любимое" => "Favorites",
        "Давно не звучали" => "Rediscover",
        "Добавление музыки" => "Add music",
        "Источник" => "Source",
        "Настроить звучание" => "Adjust sound",
        "В эфире" => "On air",
        "На подходе" => "Up next",
        "Как собирается подборка" => "How tracks are picked",
        "Главная, поиск и Волна" => "Home, Search and My Wave",
        "Коллекция, любимое и статистика" => {
            "Collection, Favorites and stats"
        }
        "Список плейлистов" => "Playlists",
        "Обложка и текущий трек" => "Cover and current track",
        "Воспроизведение и прогресс" => "Playback and progress",
        "Очередь и действия" => "Queue and actions",
        "янв." => "Jan",
        "февр." => "Feb",
        "мар." => "Mar",
        "апр." => "Apr",
        "мая" => "May",
        "июн." => "Jun",
        "июл." => "Jul",
        "авг." => "Aug",
        "сент." => "Sep",
        "окт." => "Oct",
        "нояб." => "Nov",
        "дек." => "Dec",
        "Как есть" => "As is",
        "Без цензуры" => "Explicit",
        "Альбомная" => "Album",
        "Ремикс" => "Remix",
        "Январь" => "January",
        "Февраль" => "February",
        "Март" => "March",
        "Апрель" => "April",
        "Май" => "May",
        "Июнь" => "June",
        "Июль" => "July",
        "Август" => "August",
        "Сентябрь" => "September",
        "Октябрь" => "October",
        "Ноябрь" => "November",
        "Декабрь" => "December",
        "янв" => "Jan",
        "фев" => "Feb",
        "мар" => "Mar",
        "апр" => "Apr",
        "май" => "May",
        "июн" => "Jun",
        "июл" => "Jul",
        "авг" => "Aug",
        "сен" => "Sep",
        "окт" => "Oct",
        "ноя" => "Nov",
        "дек" => "Dec",
        "Бумага" => "Paper",
        "Ночь" => "Night",
        "Роза" => "Rose",
        "Пауза и продолжение" => "Play or pause",
        "Назад на 5 с" => "Back 5 s",
        "Вперёд на 5 с" => "Forward 5 s",
        "Предыдущий трек" => "Previous track",
        "Громче" => "Volume up",
        "Тише" => "Volume down",
        "Без звука" => "Mute",
        "Нравится" => "Like",
        "Очередь" => "Queue",
        "Полноэкранный плеер" => "Full-screen player",
        "Поиск музыки" => "Search music",
        "Переместить трек в очереди выше" => "Move track up in queue",
        "Переместить трек в очереди ниже" => "Move track down in queue",
        "Экономия трафика" => "Data saver",
        "Сниженный битрейт для новых загрузок из всех онлайн-источников." => {
            "Lower bitrate for new downloads from all online sources."
        }
        "Хорошее" => "High",
        "Максимальный доступный битрейт для всех онлайн-источников." => {
            "Highest available bitrate from all online sources."
        }
        "Без потерь, если источник доступен в таком формате. Обработка и AutoMix работают на 44,1 кГц." => {
            "Lossless when available. Audio processing and AutoMix run at 44.1 kHz."
        }
        "Огонь" => "Fire",
        "Сердце" => "Heart",
        "Аплодисменты" => "Applause",
        "Разрыв" => "Mind blown",
        "Качает" => "Grooving",
        "До слёз" => "In tears",
        "Танцы" => "Dancing",
        "Мощно" => "Powerful",
        "Как в Windows" => "Windows default",
        "Как в системе" => "System default",
        "Подбор Яндекса из вашего аккаунта. Новые настройки сразу обновят текущий трек и всю очередь волны." => {
            "Yandex uses your account recommendations. Changing these settings immediately refreshes the current track and the entire Wave queue."
        }
        _ => text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct RestoreLang(Lang);
    impl Drop for RestoreLang {
        fn drop(&mut self) {
            set_lang(self.0);
        }
    }

    #[test]
    fn parse_locale_handles_russian_and_other_tags() {
        assert_eq!(parse_locale("ru"), Locale::Ru);
        assert_eq!(parse_locale("RU"), Locale::Ru);
        assert_eq!(parse_locale("ru-RU"), Locale::Ru);
        assert_eq!(parse_locale("ru_RU.UTF-8"), Locale::Ru);
        assert_eq!(parse_locale("  ru-BY "), Locale::Ru);

        assert_eq!(parse_locale("en"), Locale::En);
        assert_eq!(parse_locale("en-US"), Locale::En);
        assert_eq!(parse_locale("de_DE.UTF-8"), Locale::En);
        assert_eq!(parse_locale(""), Locale::En);
    }

    #[test]
    fn lang_resolution_and_tr() {
        let _guard = RestoreLang(lang());

        set_lang(Lang::Ru);
        assert_eq!(lang(), Lang::Ru);
        assert_eq!(locale(), Locale::Ru);
        assert_eq!(tr("Привет", "Hello"), "Привет");
        assert_eq!(label("По языку"), "По языку");

        set_lang(Lang::En);
        assert_eq!(lang(), Lang::En);
        assert_eq!(locale(), Locale::En);
        assert_eq!(tr("Привет", "Hello"), "Hello");
        assert_eq!(label("По языку"), "Language");
        assert_eq!(label("Свой плейлист"), "Свой плейлист");
        let n = 3;
        assert_eq!(
            format_tr!("Загружено · {n} из {}", "Loaded · {n} of {}", 5),
            "Loaded · 3 of 5"
        );

        set_lang(Lang::Auto);
        assert_eq!(lang(), Lang::Auto);
        assert_eq!(locale(), Locale::Ru);
        assert_eq!(tr("Привет", "Hello"), "Привет");
        assert_eq!(label("По языку"), "По языку");
    }

    #[test]
    fn lang_serde_roundtrip() {
        for (variant, expected_json) in [
            (Lang::Auto, "\"auto\""),
            (Lang::Ru, "\"ru\""),
            (Lang::En, "\"en\""),
        ] {
            let json = serde_json::to_string(&variant).unwrap();
            assert_eq!(json, expected_json);
            let parsed: Lang = serde_json::from_str(&json).unwrap();
            assert_eq!(parsed, variant);
        }
        assert_eq!(Lang::default(), Lang::Auto);
    }
}
