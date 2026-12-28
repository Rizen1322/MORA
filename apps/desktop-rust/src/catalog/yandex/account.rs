use super::*;

mod session;
use session::Renewal;

#[derive(Serialize, Deserialize)]
pub struct Profile {
    pub uid: String,
    pub name: String,
    pub login: String,
}
impl Profile {
    fn parse(status: &Value) -> Result<Self> {
        let account = &status["account"];
        let uid = id_string(&account["uid"]).context(crate::i18n::tr("Нет профиля Яндекс Музыки", "No Yandex Music profile"))?;
        ensure!(
            uid.len() <= 20 && links::number(&uid) && uid != "0",
            "{}", crate::i18n::tr("Неверный профиль", "Invalid profile")
        );
        let text = |key: &str| {
            account[key]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| {
                    s.chars()
                        .filter(|c| !c.is_control())
                        .take(100)
                        .collect::<String>()
                })
        };
        let login = text("login").unwrap_or_default();
        let name = text("displayName")
            .or_else(|| text("fullName"))
            .or_else(|| text("firstName"))
            .unwrap_or_else(|| {
                if login.is_empty() {
                    crate::i18n::tr("Яндекс ID", "Yandex ID").into()
                } else {
                    login.clone()
                }
            });
        Ok(Self { uid, name, login })
    }
    pub(crate) async fn get(c: &Client, accounts: &Accounts) -> Result<Self> {
        let status = result(api(c, accounts, reqwest::Method::GET, "account/status")?).await?;
        Self::parse(&status)
    }
}

#[derive(Deserialize)]
pub struct Verified {
    pub(crate) renewal: Option<Renewal>,
    pub profile: Profile,
    pub token: String,
}

pub enum Event {
    Code(String, String),
    Checking,
    Done(Result<Verified>),
}

#[derive(Default)]
pub struct Authorization {
    pub current: Option<Profile>,
    session: session::Session,
    pub candidate: Option<Verified>,
    pub expanded: bool,
    pub scroll: bool,
    pub code: Option<(String, String)>,
    pub manual: bool,
    pub input: String,
    pub remember: bool,
    pub error: String,
    pub checking_current: bool,
    pub verifying: bool,
    #[cfg(test)]
    pub device_response: Option<(String, Value)>,
    worker: Option<(mpsc::Receiver<Event>, tokio::task::JoinHandle<()>)>,
}

pub(crate) fn manual_token(input: &str) -> Option<String> {
    let raw = input.trim();
    let raw = raw
        .split_once(char::is_whitespace)
        .filter(|(kind, _)| kind.eq_ignore_ascii_case("oauth"))
        .map_or(raw, |(_, value)| value.trim());
    // Extract the OAuth response locally. Never open the pasted URL.
    let token = if raw.contains("://") {
        let mut url = Url::parse(raw).ok()?;
        if !matches!(url.scheme(), "http" | "https") {
            return None;
        }
        let query = url.query().unwrap_or_default().to_owned();
        if let Some(fragment) = url.fragment() {
            url.set_query(Some(&format!("{fragment}&{query}")));
        }
        url.query_pairs()
            .find(|(k, _)| k == "access_token")?
            .1
            .into_owned()
    } else {
        raw.to_owned()
    };
    ((1..=8192).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_graphic()))
        .then_some(token)
}

impl Authorization {
    pub fn busy(&self) -> bool {
        self.worker.is_some()
    }
    pub fn cancel(&mut self) {
        if let Some((_, task)) = self.worker.take() {
            task.abort()
        }
        *self = Self {
            current: self.current.take(),
            session: std::mem::take(&mut self.session),
            ..Default::default()
        };
    }
    pub fn open(&mut self, saved: bool) {
        if !self.expanded {
            self.cancel();
            self.expanded = true;
            self.remember = saved;
        }
        self.scroll = true;
    }
    pub fn verify(&mut self, existing: Option<&str>) {
        if self.busy() {
            return;
        }
        let token = if let Some(token) = existing {
            Some(token.to_string())
        } else if self.manual {
            let value = std::mem::take(&mut self.input);
            let Some(token) = manual_token(&value) else {
                self.error = crate::i18n::tr("Проверьте токен Яндекс Музыки или ссылку после входа.", "Check your Yandex Music token or the link after sign-in.").into();
                return;
            };
            Some(token)
        } else {
            None
        };
        self.candidate = None;
        self.error.clear();
        self.checking_current = existing.is_some();
        self.verifying = token.is_some();
        let (tx, rx) = mpsc::channel();
        #[cfg(test)]
        if token.is_none() {
            let (token, status) = self.device_response.take().expect("unmocked device login");
            let result = Profile::parse(&status).map(|profile| Verified {
                profile,
                token,
                renewal: None,
            });
            tx.send(Event::Code("https://ya.ru/device".into(), "1234".into()))
                .unwrap();
            tx.send(Event::Checking).unwrap();
            tx.send(Event::Done(result)).unwrap();
            self.worker = Some((rx, tokio::spawn(async {})));
            return;
        }
        let task = tokio::spawn(async move {
            let result = authorize(token, &tx).await;
            let _ = tx.send(Event::Done(result));
        });
        self.worker = Some((rx, task));
    }
    pub fn poll(&mut self) {
        let Some((rx, _)) = &self.worker else { return };
        match rx.try_recv() {
            Ok(Event::Code(link, code)) => self.code = Some((link, code)),
            Ok(Event::Checking) => {
                self.code = None;
                self.verifying = true
            }
            Err(mpsc::TryRecvError::Empty) => (),
            result => {
                self.worker = None;
                self.code = None;
                match result {
                    Ok(Event::Done(Ok(auth))) if self.checking_current => {
                        self.current = Some(auth.profile);
                    }
                    Ok(Event::Done(Ok(auth))) => self.candidate = Some(auth),
                    _ => {
                        self.error = if self.verifying {
                            crate::i18n::tr("Не удалось проверить профиль Яндекс Музыки. Проверьте доступ и повторите вход.", "Could not verify your Yandex Music profile. Check access and sign in again.")
                        } else {
                            crate::i18n::tr("Вход не подтверждён или срок кода истёк. Получите новый код.", "Sign-in was not confirmed or the code expired. Get a new code.")
                        }.into()
                    }
                }
                self.verifying = false;
                self.checking_current = false;
            }
        }
    }
}

async fn authorize(token: Option<String>, tx: &mpsc::Sender<Event>) -> Result<Verified> {
    let (token, renewal) = match token {
        Some(token) => (token, None),
        None => {
            let client = yamuse::Client::anonymous()?;
            let options = yamuse::DeviceAuthOptions {
                device_name: "MORA Desktop".into(),
                ..Default::default()
            };
            let grant = client
                .device_auth(options, |device| {
                    if let Some(code) = device.user_code.as_ref() {
                        let link = device
                            .verification_url
                            .as_deref()
                            .and_then(|u| cover(u, &["yandex.ru", "yandex.com", "ya.ru"]))
                            .unwrap_or_else(|| "https://ya.ru/device".into());
                        let _ = tx.send(Event::Code(link, code.clone()));
                    }
                })
                .await
                .map_err(|_| anyhow::anyhow!("{}", crate::i18n::tr("Вход не подтверждён", "Sign-in not confirmed")))?;
            let _ = tx.send(Event::Checking);
            Renewal::from_grant(grant, None)?
        }
    };
    verify_profile(token, renewal).await
}

async fn verify_profile(token: String, renewal: Option<Renewal>) -> Result<Verified> {
    let accounts = Accounts {
        yandex: Some(token),
        ..Default::default()
    };
    let profile = Profile::get(&client()?, &accounts).await?;
    Ok(Verified {
        profile,
        token: accounts.yandex.unwrap(),
        renewal,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manual_credentials_accept_only_the_token_from_an_oauth_callback() {
        for raw in [
            "OAuth synthetic+value",
            "oauth   synthetic+value",
            "https://example.invalid/?access_token=synthetic%2Bvalue",
            "https://example.invalid/?access_token=old#access_token=synthetic%2Bvalue&token_type=bearer",
        ] {
            assert_eq!(manual_token(raw).as_deref(), Some("synthetic+value"));
        }
        for raw in [
            "",
            "https://example.invalid/",
            "https://example.invalid/#access_token=%0Dwrong",
            "file:///tmp/info?access_token=wrong",
            "OAuth token two",
        ] {
            assert!(manual_token(raw).is_none());
        }
    }

    #[test]
    fn only_a_valid_profile_can_be_confirmed() {
        for uid in [
            json!(""),
            json!(0),
            json!("192.168"),
            json!("user/name"),
            Value::Null,
        ] {
            assert!(Profile::parse(&json!({"account":{"uid":uid}})).is_err());
        }
        let profile = Profile::parse(
            &json!({"account":{"uid":12345,"displayName":"  Имя ","login":"second"}}),
        )
        .unwrap();
        assert_eq!(profile.uid, "12345");
        assert_eq!(profile.name, "Имя");
        assert_eq!(profile.login, "second");
    }

    #[tokio::test]
    async fn cancellation_drops_the_old_receiver_and_pending_code() {
        let mut a = Authorization::default();
        a.open(false);
        let (tx, rx) = mpsc::channel();
        a.worker = Some((rx, tokio::spawn(std::future::pending())));
        tx.send(Event::Code("https://ya.ru/device".into(), "1234".into()))
            .unwrap();
        a.poll();
        assert!(a.code.is_some());
        a.cancel();
        assert!(!a.busy() && a.code.is_none() && a.candidate.is_none());
        assert!(tx.send(Event::Checking).is_err());
    }
}
