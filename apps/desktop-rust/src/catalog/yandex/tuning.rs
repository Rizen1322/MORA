use super::*;

pub struct Group {
    pub name: String,
    pub choices: Vec<(String, String)>,
}
impl Group {
    pub fn select(&self, seeds: &mut Vec<String>, next: &str) {
        seeds.retain(|seed| !self.choices.iter().any(|(s, _)| s == seed));
        if self.choices.iter().any(|(s, _)| s == next) {
            seeds.push(next.into());
        }
    }
}
pub fn valid(seed: &str) -> bool {
    let Some((kind, value)) = seed.strip_prefix("setting").and_then(|s| s.split_once(':')) else {
        return false;
    };
    !kind.is_empty()
        && kind.bytes().all(|b| b.is_ascii_alphabetic())
        && (1..=80).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
fn parse(v: &Value) -> Vec<Group> {
    v["settingRestrictions"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, group)| {
            let choices: Vec<_> = rows(&group["possibleValues"])
                .iter()
                .filter_map(|option| {
                    let seed = option["serializedSeed"].as_str()?;
                    let label = option["name"].as_str()?;
                    valid(seed).then(|| (seed.into(), label.chars().take(120).collect()))
                })
                .collect();
            (!choices.is_empty()).then(|| Group {
                name: group["name"]
                    .as_str()
                    .unwrap_or(id)
                    .chars()
                    .take(120)
                    .collect(),
                choices,
            })
        })
        .collect()
}
#[derive(Default)]
pub struct Tuning {
    pub groups: Vec<Group>,
    pub error: Option<String>,
    pending: Option<mpsc::Receiver<Result<Value>>>,
    loaded: Option<std::time::Instant>,
}
impl Tuning {
    pub fn fetch(&mut self, accounts: &Accounts) {
        if accounts.yandex.is_none()
            || self.pending.is_some()
            || self
                .loaded
                .is_some_and(|at| at.elapsed() < Duration::from_secs(300))
        {
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        self.error = None;
        let accounts = accounts.clone();
        tokio::spawn(async move {
            let response = async {
                result(
                    api(
                        &client()?,
                        &accounts,
                        reqwest::Method::GET,
                        "rotor/wave/settings",
                    )?
                    .query(&[("seeds", "user:onyourwave")]),
                )
                .await
            }
            .await;
            let _ = tx.send(response);
        });
    }
    pub fn loading(&self) -> bool {
        self.pending.is_some()
    }
    pub fn poll(&mut self) {
        let Some(rx) = &self.pending else {
            return;
        };
        match rx.try_recv() {
            Ok(Ok(value)) => {
                self.groups = parse(&value);
                self.loaded = Some(std::time::Instant::now());
            }
            Ok(Err(e)) => self.error = Some(e.to_string()),
            Err(mpsc::TryRecvError::Disconnected) => {
                self.error = Some(crate::i18n::tr("Не удалось получить настройки Яндекса", "Could not get Yandex settings").into())
            }
            Err(mpsc::TryRecvError::Empty) => return,
        }
        self.pending = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_provider_values_replace_the_selected_group() {
        let groups = parse(
            &json!({"settingRestrictions":{"mood":{"name":"Настроение","possibleValues":[
                {"name":"Энергично","serializedSeed":"settingMood:active"},
                {"name":"Тихо","serializedSeed":"settingMood:calm"},
                {"name":"Invalid","serializedSeed":"user:bad"},
                {"serializedSeed":"settingMood:none"}
            ]}}}),
        );
        assert_eq!(groups[0].choices.len(), 2);
        let mut seeds = vec!["settingMood:calm".into(), "settingLanguage:ru".into()];
        groups[0].select(&mut seeds, "settingMood:active");
        assert_eq!(seeds, ["settingLanguage:ru", "settingMood:active"]);
        groups[0].select(&mut seeds, "");
        assert_eq!(seeds, ["settingLanguage:ru"]);
    }
}
