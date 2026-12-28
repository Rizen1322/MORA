//! The stable library is read-only. Before confirmation select only the
//! provider names and Subsonic origin, never the saved credential.
use super::*;
use anyhow::ensure;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Provider {
    Yandex,
    Subsonic,
    Lastfm,
    ListenBrainz,
    #[cfg(feature = "discord-voice")]
    Discord,
}

impl Provider {
    pub fn id(self) -> &'static str {
        match self {
            Self::Yandex => "yandex",
            Self::Subsonic => "subsonic",
            Self::Lastfm => "lastfm",
            Self::ListenBrainz => "listenbrainz",
            #[cfg(feature = "discord-voice")]
            Self::Discord => "discord-bot",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Yandex => crate::i18n::tr("Яндекс Музыка", "Yandex Music"),
            Self::Subsonic => "Navidrome / Subsonic",
            Self::Lastfm => "Last.fm",
            Self::ListenBrainz => "ListenBrainz",
            #[cfg(feature = "discord-voice")]
            Self::Discord => crate::i18n::tr("Музыкальный бот Discord", "Discord music bot"),
        }
    }
}

pub(crate) struct Offer {
    pub provider: Provider,
    pub origin: String,
    pub selected: bool,
}

pub(crate) struct Record {
    pub provider: Provider,
    pub config: Value,
    pub value: String,
}

fn server_origin(config: &str) -> Option<String> {
    let data: Value = serde_json::from_str(config).ok()?;
    let url = reqwest::Url::parse(data["url"].as_str()?.trim()).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none())
    .then(|| url.origin().ascii_serialization())
}

impl Store {
    pub(crate) fn previous_logins(&self) -> Result<Vec<Offer>> {
        let Some(db) = &self.legacy else {
            return Ok(vec![]);
        };
        let mut offers = Vec::new();
        if db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='providers')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            let mut query = db.prepare(
                "SELECT id, enabled, CASE WHEN id='subsonic' THEN config ELSE '' END
                 FROM providers WHERE id IN ('yandex','subsonic','lastfm','listenbrainz')
                   AND secret GLOB 'enc1:*' AND length(secret) BETWEEN 45 AND 65536
                   AND length(config) <= 8192 AND (enabled=1 OR id IN ('lastfm','listenbrainz'))
                 ORDER BY CASE id WHEN 'yandex' THEN 0 WHEN 'subsonic' THEN 1 ELSE 2 END,id",
            )?;
            let mut rows = query.query([])?;
            while let Some(row) = rows.next()? {
                let provider = match row.get::<_, String>(0)?.as_str() {
                    "yandex" => Provider::Yandex,
                    "subsonic" => Provider::Subsonic,
                    "lastfm" => Provider::Lastfm,
                    "listenbrainz" => Provider::ListenBrainz,
                    _ => continue,
                };
                let origin = if provider == Provider::Subsonic {
                    let Some(server) = server_origin(&row.get::<_, String>(2)?) else {
                        continue;
                    };
                    server
                } else {
                    String::new()
                };
                offers.push(Offer {
                    provider,
                    origin,
                    selected: provider != Provider::Subsonic && row.get(1)?,
                });
            }
        }
        #[cfg(feature = "discord-voice")]
        if db.query_row(
            "SELECT EXISTS(SELECT 1 FROM kv WHERE key='discord.bot'
             AND CASE WHEN length(value)<=16384 AND json_valid(value)
             THEN length(json_extract(value,'$.token')) BETWEEN 15 AND 512 ELSE 0 END)",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            offers.push(Offer {
                provider: Provider::Discord,
                origin: String::new(),
                selected: false,
            });
        }
        Ok(offers)
    }

    pub(crate) fn read_selected_login(&self, offer: &Offer) -> Result<Record> {
        let db = self
            .legacy
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("{}", crate::i18n::tr("Профиль недоступен", "Profile unavailable")))?;
        let provider = offer.provider;
        #[cfg(feature = "discord-voice")]
        if provider == Provider::Discord {
            let value = db.query_row(
                "SELECT json_extract(value,'$.token') FROM kv WHERE key='discord.bot' AND length(value)<=16384",
                [],|r|r.get(0))?;
            return Ok(Record {
                provider,
                config: Value::Null,
                value,
            });
        }
        let (config, value): (String, String) = db.query_row(
            "SELECT config,secret FROM providers WHERE id=? AND secret GLOB 'enc1:*'
             AND length(secret) BETWEEN 45 AND 65536 AND length(config)<=8192
             AND (enabled=1 OR id IN ('lastfm','listenbrainz'))",
            [provider.id()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if provider == Provider::Subsonic {
            ensure!(
                server_origin(&config).as_deref() == Some(offer.origin.as_str()),
                "{}", crate::i18n::tr("Адрес сервера изменился", "Server URL changed")
            );
        }
        Ok(Record {
            provider,
            config: serde_json::from_str(&config)?,
            value,
        })
    }
}
