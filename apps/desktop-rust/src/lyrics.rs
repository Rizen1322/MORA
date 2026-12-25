//! Same recording keys and offset convention as the existing MORA library.
mod lookup;
mod parse;
mod timing;
pub use lookup::{local, search};
pub use parse::parse;

use crate::Track;
use serde::{Deserialize, Serialize};

const LIMIT: usize = 1 << 20;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Word {
    pub t: f64,
    pub end: f64,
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
    let identity = if t.hash.is_empty() { &t.id } else { &t.hash };
    identity
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}
