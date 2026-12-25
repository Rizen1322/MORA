use super::*;
use regex::{Captures, Regex};
use std::sync::LazyLock;

static OFFSET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\[offset:\s*([+-]?[0-9]+)\s*\]").unwrap());
static STAMP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([0-9]{1,3}):([0-9]{1,2}(?:[.:][0-9]{1,3})?)\]").unwrap());
pub(super) static MARK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<([0-9]{1,3}):([0-9]{1,2}(?:[.:][0-9]{1,3})?)>").unwrap());
static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\]]*\]").unwrap());

fn seconds(c: &Captures<'_>) -> f64 {
    c[1].parse::<f64>().unwrap() * 60. + c[2].replace(':', ".").parse::<f64>().unwrap()
}

fn words(body: &str, text: &str, shift: f64) -> Vec<Word> {
    let mut parts = MARK.captures_iter(body).peekable();
    let mut result = vec![];
    while let Some(mark) = parts.next() {
        let t = (seconds(&mark) + shift).max(0.);
        let (end, word) = if let Some(next) = parts.peek() {
            (
                (seconds(next) + shift).max(0.),
                &body[mark.get(0).unwrap().end()..next.get(0).unwrap().start()],
            )
        } else {
            (t + 0.6, &body[mark.get(0).unwrap().end()..])
        };
        if end > t && !word.trim().is_empty() {
            result.push(Word {
                t,
                end,
                text: word.to_string(),
            });
        }
    }
    let full: String = result.iter().map(|w| w.text.as_str()).collect();
    if full.trim() == text { result } else { vec![] }
}

pub(super) fn metadata(line: &str) -> bool {
    if !line.contains('{') {
        return false;
    }
    let body = STAMP.replace_all(line, "");
    serde_json::from_str::<serde_json::Value>(body.trim())
        .is_ok_and(|v| v["t"].is_number() && v["c"].is_array())
}

pub fn parse(input: &str, source: &str) -> Option<Sheet> {
    if input.len() > LIMIT {
        return None;
    }
    let cleaned = input
        .trim_start_matches('\u{feff}')
        .lines()
        .filter(|s| !metadata(s))
        .collect::<Vec<_>>()
        .join("\n");
    let offset = OFFSET
        .captures(&cleaned)
        .and_then(|c| c[1].parse::<i32>().ok())
        .unwrap_or_default() as f64
        / 1000.;
    let mut sheet = Sheet {
        source: Some(source.to_owned()),
        ..Default::default()
    };
    let mut size = 0;
    for raw in cleaned.lines() {
        let mut stamps = STAMP.captures_iter(raw).map(|c| seconds(&c)).peekable();
        let Some(&first) = stamps.peek() else {
            continue;
        };
        let body = TAG.replace_all(raw, "");
        let text = MARK.replace_all(&body, "");
        let text = text.trim();
        for stamp in stamps {
            // Multiple stamps repeat a line. Bound the expanded result too.
            size += body.len() + 1;
            if size > LIMIT || sheet.lines.len() >= 10000 {
                return None;
            }
            sheet.lines.push(Line {
                t: (stamp - offset).max(0.),
                text: text.to_owned(),
                words: words(&body, text, stamp - first - offset),
            });
        }
    }
    if sheet.lines.is_empty() {
        sheet.plain = cleaned.trim().to_owned();
    } else {
        sheet.lines.sort_by(|a, b| a.t.total_cmp(&b.t));
        sheet.plain = sheet
            .lines
            .iter()
            .map(|l| l.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        sheet.lrc = Some(cleaned);
    }
    (!sheet.plain.trim().is_empty()).then_some(sheet)
}

#[test]
fn repeated_lines_offset_and_complete_word_markers_match_the_previous_parser() {
    let input = "\u{feff}[offset:+250]\n[00:00.0]{\"t\":12,\"c\":[]}\n[0:10:500][00:03.5]<0:10.50>A <0:11.5>B<0:12>\n[0:04]<0:04>C<0:05>D\n[00:00.1]00";
    let x = parse(input, "file").unwrap();
    assert_eq!(x.plain, "00\nA B\nCD\nA B");
    assert_eq!(x.lines[0].t, 0.);
    assert_eq!(x.lines[1].t, 3.25);
    assert_eq!(x.lines[1].words[1].end, 4.75);
    assert_eq!(x.lines[2].words.len(), 2);
    assert_eq!(x.lines[2].words[1].text, "D");
    assert_eq!(x.lines[2].words[1].t, 4.75);
    assert!(x.lines[2].words[1].end > 4.75);
    assert_eq!(x.active(10.24), Some(2));
    assert_eq!(x.active(10.25), Some(3));
    assert!(parse(&"[00:01]".repeat(10001), "edit").is_none());
}
