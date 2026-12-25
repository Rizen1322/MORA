use super::*;
use mora_audio::plan::{fnv1a, rating_features};
use std::sync::Arc;

pub const REASONS: [&str; 5] = [
    "голоса наложились",
    "провал громкости",
    "резко",
    "сбился ритм",
    "обрезало начало",
];

fn targeted(reason: &str, feature: &str) -> bool {
    let prefix = feature.split(':').next().unwrap_or_default();
    prefix == "pair-recipe"
        || match reason {
            "обрезало начало" => prefix == "entry",
            "голоса наложились" => matches!(prefix, "mid-overlap" | "vocals"),
            "резко" => matches!(prefix, "slope" | "cut" | "entry"),
            "сбился ритм" => matches!(prefix, "bpm" | "rhythm"),
            _ => matches!(prefix, "gain-floor" | "shape" | "preset"),
        }
}

fn collect_ratings(db: &Connection, stats: &mut Value) -> rusqlite::Result<()> {
    let mut statement = db.prepare("SELECT rating,rating_reason,plan,outcome FROM transition_log WHERE rating IN ('good','bad') ORDER BY id")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let rating: String = row.get(0)?;
        let reason: Option<String> = row.get(1)?;
        let reason = reason
            .as_deref()
            .filter(|s| rating == "bad" && REASONS.contains(s));
        let Ok(plan) = serde_json::from_str::<Value>(&row.get::<_, String>(2)?) else {
            continue;
        };
        if !plan["method"].is_string() {
            continue;
        }
        let outcome: Value = serde_json::from_str(&row.get::<_, String>(3)?).unwrap_or_default();
        let snapshot = &outcome["listenerFeatures"];
        let mut features: Vec<String> = (snapshot["version"] == 4)
            .then(|| serde_json::from_value(snapshot["features"].clone()).ok())
            .flatten()
            .unwrap_or_else(|| rating_features(&plan, &Value::Null, &Value::Null));
        features.sort_unstable();
        features.dedup();
        for f in features {
            let counts = if let Some(reason) = reason {
                if !targeted(reason, &f) {
                    continue;
                }
                &mut stats["reasons"][reason][&f]
            } else {
                &mut stats["features"][&f]
            };
            if counts.is_null() {
                *counts = json!({"good":0,"bad":0});
            }
            counts[&rating] = json!(counts[&rating].as_u64().unwrap_or_default() + 1);
        }
    }
    Ok(())
}

impl Store {
    pub fn feedback(&self) -> Arc<Value> {
        self.ratings
            .get_or_init(|| {
                let mut stats = json!({"features":{},"reasons":{}});
                for db in std::iter::once(&self.db).chain(self.legacy.iter()) {
                    // Older profiles may not have a transition log.
                    let _ = collect_ratings(db, &mut stats);
                }
                if stats["features"] == json!({}) && stats["reasons"] == json!({}) {
                    return Arc::new(Value::Null);
                }
                stats.sort_all_objects();
                stats["version"] =
                    json!(format!("listener-ratings-4-{}", fnv1a(&stats.to_string())));
                Arc::new(stats)
            })
            .clone()
    }

    pub fn dj_history(&self) -> Vec<String> {
        let mut history = vec![];
        let mut limit = 12;
        for db in std::iter::once(&self.db).chain(self.legacy.iter()) {
            let Ok(mut query) = db.prepare("SELECT CASE WHEN json_valid(plan) THEN json_extract(plan,'$.debug.djLab.style') END FROM transition_log ORDER BY id DESC LIMIT ?") else {continue};
            let Ok(rows) = query.query_map([limit], |r| r.get::<_, Option<String>>(0)) else {
                continue;
            };
            for row in rows {
                limit -= 1;
                if let Ok(Some(style)) = row {
                    if history.last() != Some(&style) {
                        history.push(style);
                    }
                }
            }
        }
        history.truncate(10);
        history.reverse();
        history
    }

    pub fn rate(&mut self, id: i64, rating: Option<&str>, reason: Option<&str>) -> Result<()> {
        self.db.execute(
            "UPDATE transition_log SET rating=?,rating_reason=? WHERE id=?",
            params![rating, reason, id],
        )?;
        self.ratings.take();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn complaints_only_teach_matching_dimensions_and_allow_edits() {
        let mut s = Store::open(None).unwrap();
        let plan = json!({"method":"echo_out","debug":{"djLab":{"style":"echo"}}});
        let outcome = json!({"listenerFeatures":{"version":4,"features":["bpm:x","bpm:x","entry:y","pair-recipe:z"]}});
        let id = s.transition(&plan, &outcome).unwrap();
        assert!(s.feedback().is_null());
        s.rate(id, Some("bad"), Some("сбился ритм")).unwrap();
        let f = s.feedback();
        assert_eq!(f["features"], json!({}));
        let reason = &f["reasons"]["сбился ритм"];
        assert_eq!(reason["bpm:x"]["bad"], 1);
        assert!(reason["entry:y"].is_null());
        assert_eq!(reason["pair-recipe:z"]["bad"], 1);
        s.rate(id, Some("good"), None).unwrap();
        assert_eq!(s.feedback()["features"]["entry:y"]["good"], 1);
        assert_ne!(s.feedback()["version"], f["version"]);
        s.rate(id, None, None).unwrap();
        assert!(s.feedback().is_null());
        s.transition(&plan, &outcome).unwrap();
        s.transition(&json!({"debug":{"djLab":{"style":"blend"}}}), &outcome)
            .unwrap();
        assert_eq!(s.dj_history(), vec!["echo", "blend"]);
    }
}
