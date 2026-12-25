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

        set_lang(Lang::En);
        assert_eq!(lang(), Lang::En);
        assert_eq!(locale(), Locale::En);
        assert_eq!(tr("Привет", "Hello"), "Hello");

        set_lang(Lang::Auto);
        assert_eq!(lang(), Lang::Auto);
        assert_eq!(locale(), Locale::Ru);
        assert_eq!(tr("Привет", "Hello"), "Привет");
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
