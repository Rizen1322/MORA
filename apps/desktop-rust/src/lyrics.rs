//! Same recording keys and offset convention as the existing MORA library.
mod lookup;
mod parse;
mod timing;
pub use lookup::{alternatives, automatic, local, search};
pub use parse::parse;

use crate::Track;
use serde::{Deserialize, Serialize};

const LIMIT: usize = 1 << 20;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Word {
    #[serde(alias = "start")]
    pub t: f64,
    pub end: f64,
    #[serde(alias = "word")]
    pub text: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Line {
    pub t: f64,
    pub text: String,
    #[serde(default)]
    pub words: Vec<Word>,
}

#[derive(Default, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct Sheet {
    pub lines: Vec<Line>,
    pub plain: String,
    pub lrc: Option<String>,
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub translation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub romanized: Option<String>,
    #[serde(skip)]
    pub translated_lines: Vec<Line>,
    #[serde(skip)]
    pub romanized_lines: Vec<Line>,
}

impl Sheet {
    pub fn active(&self, time: f64) -> Option<usize> {
        self.lines
            .partition_point(|line| line.t <= time)
            .checked_sub(1)
    }
}

pub fn key(t: &Track) -> String {
    safe_key(if t.hash.is_empty() { &t.id } else { &t.hash })
}

fn safe_key(identity: &str) -> String {
    identity
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

/// Older media entries used remote:<provider>:<external id>, including
/// Yandex album editions. Native tracks use the recording's base ID.
pub fn keys(t: &Track) -> Vec<String> {
    use crate::{catalog::Catalog, library::Source};
    let mut keys = vec![key(t)];
    let mut add = |value: &str| {
        let name = safe_key(value);
        if !keys.contains(&name) {
            keys.push(name);
        }
    };
    match &t.source {
        Source::Remote(Catalog::Yandex, id) => {
            let base = id.split(':').next().unwrap_or(id);
            add(&format!("yandex:{base}"));
            add(&format!("remote:yandex:{id}"));
            add(&format!("remote:yandex:{base}"));
        }
        Source::Remote(Catalog::YouTube | Catalog::Music, id) => {
            add(&format!("remote:youtube:{id}"))
        }
        Source::Remote(Catalog::SoundCloud, id) => {
            add(&format!("remote:soundcloud:{id}"));
            add(&format!("remote:soundcloud:soundcloud:tracks:{id}"));
        }
        Source::Spotify(uri) => {
            add(&format!("remote:spotify:{uri}"));
            add(&format!(
                "remote:spotify:{}",
                uri.trim_start_matches("spotify:track:")
            ));
        }
        _ => {}
    }
    keys
}
