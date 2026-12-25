//! Playback-only karaoke timing, matching the desktop lyrics-sync rules.
//! Explicit word boundaries take precedence. Estimated intervals are not
//! written to the original LRC or to the saved lyrics cache.
use super::*;
use regex::Regex;
use std::sync::LazyLock;

impl Sheet {
    pub fn prepare(&mut self, duration: f32) {
        estimate(&mut self.lines, duration);
        self.translated_lines = variant(self.translation.as_deref(), &self.lines, duration);
        self.romanized_lines = variant(self.romanized.as_deref(), &self.lines, duration);
    }
}

fn estimate(lines: &mut [Line], duration: f32) {
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\S+\s*").unwrap());
    for i in 0..lines.len() {
        let next = lines.get(i + 1).map(|l| l.t);
        let line = &mut lines[i];
        if !line.words.is_empty() || line.text.trim().is_empty() {
            continue;
        }
        let tokens: Vec<_> = TOKEN
            .find_iter(&line.text)
            .map(|m| (m.as_str(), m.as_str().trim().chars().count() as f64))
            .collect();
        let boundary = next.or_else(|| (duration as f64 > line.t).then_some(duration as f64));
        let span = (boundary.unwrap_or(f64::INFINITY) - line.t)
            .min(0.65_f64.max(tokens.len() as f64 * 0.62));
        let weights: f64 = tokens.iter().map(|(_, weight)| weight).sum();
        if span <= 0. || weights == 0. {
            continue;
        }
        let mut time = line.t;
        for (text, weight) in tokens {
            let t = time;
            time += span * weight / weights;
            line.words.push(Word {
                t,
                end: time,
                text: text.to_owned(),
            });
        }
    }
}

fn variant(raw: Option<&str>, base: &[Line], duration: f32) -> Vec<Line> {
    let Some(raw) = raw.filter(|v| v.len() <= LIMIT) else {
        return vec![];
    };
    let mut lines = parse(raw, "file").map(|s| s.lines).unwrap_or_default();
    if lines.is_empty() && !base.is_empty() {
        static HEADER: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)^\s*\[[a-z]+:[^\]]*\]\s*$").unwrap());
        let rows: Vec<_> = raw
            .split('\n')
            .filter(|row| !HEADER.is_match(row))
            .map(|row| parse::MARK.replace_all(row, ""))
            .collect();
        // Keep instrumental gaps if both versions contain the same rows.
        // Otherwise pair only non-empty rows, never inventing new timestamps.
        let aligned = rows.len() == base.len();
        let source = base.iter().filter(|l| aligned || !l.text.trim().is_empty());
        let target = rows
            .iter()
            .map(|row| row.trim())
            .filter(|row| aligned || !row.is_empty());
        lines = source
            .zip(target)
            .map(|(l, text)| Line {
                t: l.t,
                text: text.to_owned(),
                words: vec![],
            })
            .collect();
    }
    estimate(&mut lines, duration);
    lines
}

impl Line {
    pub fn secondary<'a>(&self, index: usize, translation: &'a [Line]) -> Option<&'a Line> {
        let distance = |line: &Line| (line.t - self.t).abs();
        if let Some(line) = translation.get(index).filter(|l| distance(l) <= 1.2) {
            return Some(line);
        }
        let i = translation.partition_point(|line| line.t < self.t);
        translation[i.saturating_sub(1)..(i + 1).min(translation.len())]
            .iter()
            .min_by(|a, b| distance(a).total_cmp(&distance(b)))
            .filter(|l| distance(l) < 1.2)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimated_words_preserve_spaces_use_character_weights_and_stop_at_line_end() {
        let mut data = parse("[00:01]Ж  abc\n[00:02]42", "file").unwrap();
        data.prepare(2.2);
        let words = &data.lines[0].words;
        assert_eq!(words[0].text, "Ж  ");
        assert_eq!(words[0].end, 1.25);
        assert_eq!(words[1].end, 2.);
        assert!((data.lines[1].words[0].end - 2.2).abs() < 0.00001);
    }

    #[test]
    fn explicit_boundaries_and_translated_instrumental_gaps_survive() {
        let mut data = parse(
            "[00:01]<00:01>a <00:01.1>b<00:01.9>\n[00:03]\n[00:05]c",
            "file",
        )
        .unwrap();
        data.translation = Some("1\n2".into());
        data.romanized = Some("[00:01.1]A\n[00:05.1]B".into());
        data.prepare(10.);
        assert_eq!(data.lines[0].words[0].end, 1.1);
        assert_eq!(data.translated_lines[1].t, 5.);
        assert!(data.lines[1].secondary(1, &data.translated_lines).is_none());
        assert_eq!(
            data.lines[2]
                .secondary(2, &data.romanized_lines)
                .unwrap()
                .text,
            "B"
        );
    }
}
