//! All paged requests stay on the Spotify Web API origin. The bearer token
//! never follows redirects or links from playlists, artwork or search input.
use super::auth::Token;
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Method, StatusCode, Url};
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::Instant};

#[derive(Debug, Clone, Copy)]
pub(super) enum Access {
    ProfileDenied,
    InvalidResponse(&'static str),
    Missing,
    NotRegistered(&'static str),
    Forbidden {
        endpoint: &'static str,
        hint: &'static str,
    },
    Unavailable,
    TimedOut,
    Unauthorized,
    Limited(u32),
    Quota(u32),
}
impl std::fmt::Display for Access {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Access::InvalidResponse(endpoint) => return write!(f, "{}", crate::i18n::format_tr!("Не удалось прочитать ответ Spotify · {endpoint}. Проверьте подключение и повторите запрос.", "Could not read the Spotify response · {endpoint}. Check your connection and retry.")),
            Access::Unavailable => crate::i18n::tr("Spotify недоступен. Проверьте подключение.", "Spotify unavailable. Check your connection."),
            Access::TimedOut => crate::i18n::tr("Spotify не ответил вовремя. Проверьте сеть.", "Spotify timed out. Check your network."),
            Access::Unauthorized => crate::i18n::tr("Spotify отклонил обновлённый сеанс (401). Войдите заново.", "Spotify rejected the refreshed session (401). Sign in again."),
            Access::Quota(seconds) => return write!(f, "{}", crate::i18n::format_tr!("Spotify (429) сообщил об исчерпании квоты разработчика. Пауза {seconds} с. Повторный вход квоту не обновит.", "Spotify developer quota exhausted (429). Waiting {seconds} s. Signing in again will not reset the quota.")),
            Access::Limited(seconds) => {
                return write!(f, "{}", crate::i18n::format_tr!("Лимит запросов Spotify (429). Пауза {seconds} с.", "Spotify rate limit (429). Waiting {seconds} s."));
            }
            Access::Missing => crate::i18n::tr("Объект не найден в Spotify", "Item not found on Spotify"),
            Access::ProfileDenied => crate::i18n::tr("Spotify не открыл профиль (403 · /v1/me). Проверьте подключение к Web API и аккаунт приложения в Dashboard.", "Spotify denied profile access (403 · /v1/me). Check Web API access and your app account in the Dashboard."),
            Access::NotRegistered(endpoint) => {
                return write!(f, "{}", crate::i18n::format_tr!("Spotify отклонил запрос (403) · {endpoint}. Проверьте Client ID и аккаунт. Если это не владелец приложения, добавьте его точную почту в Dashboard → User Management.", "Spotify rejected the request (403) · {endpoint}. Check the Client ID and account. For non-owners, add the exact email under Dashboard → User Management."));
            }
            Access::Forbidden { endpoint, hint } => {
                return write!(f, "{}", crate::i18n::format_tr!("Spotify отклонил запрос (403) · {endpoint}. {hint}", "Spotify rejected the request (403) · {endpoint}. {hint}"));
            }
        })
    }
}
impl std::error::Error for Access {}

const BASE: &str = "https://api.spotify.com/v1/";

#[derive(Clone, Copy)]
struct Cooldown {
    until: Instant,
    quota: bool,
    endpoint: &'static str,
    retry_after: Option<u32>,
}

impl Cooldown {
    fn error(self) -> Option<Access> {
        let left = self.until.checked_duration_since(Instant::now())?;
        let seconds = left.as_secs_f64().ceil().max(1.) as u32;
        Some(if self.quota {
            Access::Quota(seconds)
        } else {
            Access::Limited(seconds)
        })
    }
}

fn route(url: &Url) -> &'static str {
    match url.path() {
        "/v1/me" => "/v1/me",
        "/v1/me/playlists" => "/v1/me/playlists",
        "/v1/me/shows" => "/v1/me/shows",
        "/v1/me/player/recently-played" => "/v1/me/player/recently-played",
        "/v1/me/tracks" => "/v1/me/tracks",
        "/v1/me/albums" => "/v1/me/albums",
        "/v1/me/top/artists" => "/v1/me/top/artists",
        "/v1/me/top/tracks" => "/v1/me/top/tracks",
        "/v1/me/episodes" => "/v1/me/episodes",
        "/v1/search" => "/v1/search",
        "/v1/me/player" => "/v1/me/player",
        "/v1/me/player/devices" => "/v1/me/player/devices",
        "/v1/me/player/queue" => "/v1/me/player/queue",
        "/v1/me/player/play" => "/v1/me/player/play",
        "/v1/me/player/pause" => "/v1/me/player/pause",
        "/v1/me/player/volume" => "/v1/me/player/volume",
        "/v1/me/player/seek" => "/v1/me/player/seek",
        path if path.starts_with("/v1/artists/") && path.ends_with("/albums") => {
            "/v1/artists/…/albums"
        }
        path if path.starts_with("/v1/artists/") => "/v1/artists/…",
        path if path.starts_with("/v1/me/player") => "/v1/me/player/…",
        _ => "/v1/…",
    }
}

fn retry_seconds(header: Option<&str>) -> Option<u32> {
    header?.trim().parse().ok()
}

fn transport(error: reqwest::Error) -> Access {
    if error.is_timeout() {
        Access::TimedOut
    } else {
        Access::Unavailable
    }
}

// Error pages may be HTML, malformed, oversized or empty. Never log a body,
// URL, user identifier, query, authorization header or token.
async fn error_body(response: &mut reqwest::Response) -> Value {
    let mut body = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if body.len() + chunk.len() > 8192 {
            return Value::Null;
        }
        body.extend_from_slice(&chunk);
    }
    parse_error(&body)
}

fn parse_error(body: &[u8]) -> Value {
    // The documented allowlist rejection can be plain text, not a JSON error.
    serde_json::from_slice(body)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(body).into_owned()))
}

fn forbidden(endpoint: &'static str, body: &Value) -> Access {
    // Whitelist known causes. Do not copy upstream messages or personal data into the UI.
    let reason = body["error"]["reason"].as_str().unwrap_or_default();
    let message = body["error"]["message"]
        .as_str()
        .or_else(|| body["message"].as_str())
        .or_else(|| body["error_description"].as_str())
        .or_else(|| body["error"].as_str())
        .or_else(|| body.as_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if message.contains("user may not be registered") || message.contains("user not registered") {
        // Unlike a missing endpoint scope, this denial affects the whole account.
        return Access::NotRegistered(endpoint);
    }
    let hint = if reason == "PREMIUM_REQUIRED" || message.contains("premium required") {
        crate::i18n::tr("Для этого действия Spotify требует Premium.", "Spotify Premium is required for this action.")
    } else if reason == "INSUFFICIENT_SCOPE" || message.contains("insufficient client scope") {
        crate::i18n::tr("Недостаточно прав. Подключите Spotify заново и подтвердите разрешения.", "Insufficient permissions. Reconnect Spotify and grant access.")
    } else if message.contains("user management") {
        crate::i18n::tr("Проверьте аккаунт в Developer Dashboard → User Management для указанного Client ID.", "Check the account for this Client ID in Developer Dashboard → User Management.")
    } else if matches!(reason, "RESTRICTION_VIOLATED" | "DEVICE_NOT_CONTROLLABLE") {
        crate::i18n::tr("Команда недоступна на выбранном устройстве. Проверьте устройство Spotify Connect.", "Command unavailable on the selected device. Check your Spotify Connect device.")
    } else if endpoint == "/v1/me" {
        return Access::ProfileDenied;
    } else if endpoint == "/v1/me/player/recently-played" {
        crate::i18n::tr("Нет доступа к разделу истории. Проверьте разрешения Spotify.", "Cannot access listening history. Check Spotify permissions.")
    } else if endpoint.starts_with("/v1/me/player") {
        crate::i18n::tr("Проверьте доступ к управлению Spotify Connect и выбранное устройство.", "Check Spotify Connect permissions and the selected device.")
    } else {
        crate::i18n::tr("Проверьте права на этот раздел и доступ к профилю в настройках Spotify.", "Check permissions for this section and profile access in Spotify settings.")
    };
    Access::Forbidden { endpoint, hint }
}

#[derive(Clone)]
pub struct Api {
    http: Client,
    token: Arc<Mutex<Token>>,
    retry_at: Arc<std::sync::Mutex<Option<Cooldown>>>,
    pub(super) sections: Arc<super::catalog::Sections>,
    #[cfg(test)]
    pub(crate) base: String,
}

impl Api {
    pub(super) async fn login(
        id: &str,
        restore: bool,
        remember: bool,
        link: super::auth::SignInLink,
    ) -> Result<(Self, bool)> {
        let http = Client::builder()
            .timeout(Duration::from_secs(16))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let token = Token::login(&http, id, restore, remember, link).await?;
        let remembered = token.remembered;
        Ok((
            Self {
                http,
                token: Arc::new(Mutex::new(token)),
                retry_at: Default::default(),
                sections: Default::default(),
                #[cfg(test)]
                base: BASE.into(),
            },
            remembered,
        ))
    }

    pub(super) fn cooldown(&self) -> Option<Access> {
        self.retry_at.lock().unwrap().and_then(Cooldown::error)
    }

    // A developer quota is not a short rate limit. Background consumers
    // must wait for a successful foreground request even after Retry-After.
    pub(crate) fn quota_exhausted(&self) -> bool {
        self.retry_at.lock().unwrap().is_some_and(|c| c.quota)
    }

    pub fn wait_message(&self) -> Option<String> {
        let active = (*self.retry_at.lock().unwrap())?;
        let error = active.error()?;
        let delay = active.retry_after.map_or_else(
            || crate::i18n::tr("без Retry-After, пауза MORA 30 с", "no Retry-After, MORA will wait 30 s").into(),
            |seconds| crate::i18n::format_tr!("Retry-After {seconds} с", "Retry-After {seconds} s"),
        );
        Some(crate::i18n::format_tr!("{error} MORA приостановила запросы. Ответ {} · {delay}", "{error} MORA paused requests. Response {} · {delay}",
            active.endpoint
        ))
    }

    pub(crate) async fn check_access(&self) -> Result<String> {
        self.check_profile().await?;
        Ok(self.token.lock().await.profile_summary())
    }

    pub async fn logout(&self) -> Result<()> {
        let result = self.token.lock().await.logout().await;
        self.sections.clear().await;
        result
    }
    pub async fn access(&self) -> Result<String> {
        self.token.lock().await.access(&self.http, None).await
    }

    pub(super) fn url(&self, path: &str) -> Result<Url> {
        #[cfg(not(test))]
        let base = BASE;
        #[cfg(test)]
        let base = self.base.as_str();
        let base = Url::parse(base)?;
        let url = base.join(path)?;
        ensure!(
            url.origin() == base.origin()
                && url.path().starts_with("/v1/")
                && url.username().is_empty()
                && url.password().is_none(),
            "{}", crate::i18n::tr("Неверная ссылка Spotify", "Invalid Spotify link")
        );
        Ok(url)
    }

    pub(super) async fn request(
        &self,
        method: Method,
        url: Url,
        body: Option<Value>,
    ) -> Result<Value> {
        self.url(url.as_str())?;
        if let Some(error) = self.cooldown() {
            bail!(error);
        }
        let mut token = self.access().await?;
        let endpoint = route(&url);
        let mut request = self.http.request(method, url);
        if let Some(data) = body {
            request = request.json(&data);
        }
        for attempt in 0..2 {
            if let Some(error) = self.cooldown() {
                bail!(error);
            }
            let mut response = request
                .try_clone()
                .context(crate::i18n::tr("Пустой запрос Spotify", "Empty Spotify query"))?
                .bearer_auth(&token)
                .send()
                .await
                .map_err(transport)?;
            if response.status().is_client_error()
                && response.status() != StatusCode::TOO_MANY_REQUESTS
            {
                eprintln!(
                    "Spotify Web API {endpoint} HTTP {}",
                    response.status().as_u16()
                );
            }
            if response.status().is_success() {
                let mut retry = self.retry_at.lock().unwrap();
                if retry.is_some_and(|c| c.until <= Instant::now()) {
                    *retry = None;
                }
            }
            match response.status() {
                StatusCode::UNAUTHORIZED if attempt == 0 => {
                    if let Some(error) = self.cooldown() {
                        bail!(error);
                    }
                    token = self
                        .token
                        .lock()
                        .await
                        .access(&self.http, Some(&token))
                        .await?;
                    continue;
                }
                StatusCode::UNAUTHORIZED => bail!(Access::Unauthorized),
                StatusCode::FORBIDDEN => {
                    let body = error_body(&mut response).await;
                    bail!(forbidden(endpoint, &body));
                }
                StatusCode::NOT_FOUND => bail!(Access::Missing),
                StatusCode::TOO_MANY_REQUESTS => {
                    let retry_after = retry_seconds(
                        response
                            .headers()
                            .get("retry-after")
                            .and_then(|v| v.to_str().ok()),
                    );
                    let delay = retry_after.unwrap_or(30).max(1);
                    let until = Instant::now() + Duration::from_secs(delay.into());
                    // Block other consumers immediately, even if the body stalls.
                    {
                        let mut retry = self.retry_at.lock().unwrap();
                        if retry.is_none_or(|old| old.until < until) {
                            *retry = Some(Cooldown {
                                until,
                                quota: false,
                                endpoint,
                                retry_after,
                            });
                        }
                    }
                    let quota =
                        error_body(&mut response).await["error"]["reason"] == "QUOTA_EXCEEDED";
                    eprintln!(
                        "Spotify Web API {endpoint} HTTP 429 quota={quota} retry_after={retry_after:?} wait_seconds={delay}"
                    );
                    if quota
                        && let Some(active) = self.retry_at.lock().unwrap().as_mut()
                        && active.until == until
                    {
                        active.quota = true;
                    }
                    bail!(if quota {
                        Access::Quota(delay)
                    } else {
                        Access::Limited(delay)
                    });
                }
                status if status.is_server_error() => bail!(Access::Unavailable),
                StatusCode::NO_CONTENT => return Ok(Value::Null),
                status if !status.is_success() => {
                    bail!("{}", crate::i18n::format_tr!("Spotify вернул ошибку {}", "Spotify returned error {}", status.as_u16()))
                }
                _ => {}
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(transport)? {
                ensure!(
                    bytes.len() + chunk.len() <= 16 * 1024 * 1024,
                    "{}", crate::i18n::tr("Слишком большой ответ Spotify", "Spotify response too large")
                );
                bytes.extend_from_slice(&chunk);
            }
            return if bytes.iter().all(u8::is_ascii_whitespace) {
                Ok(Value::Null)
            } else {
                serde_json::from_slice(&bytes).context(Access::InvalidResponse(endpoint))
            };
        }
        unreachable!()
    }
    pub(super) async fn get(&self, path: &str, params: &[(&str, &str)]) -> Result<Value> {
        let mut url = self.url(path)?;
        if !params.is_empty() {
            url.query_pairs_mut().extend_pairs(params);
        }
        self.request(Method::GET, url, None).await
    }
    #[cfg(test)]
    pub(super) fn fixture(base: String) -> Self {
        Self {
            http: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
            token: Arc::new(Mutex::new(Token::fixture(&base))),
            retry_at: Default::default(),
            sections: Default::default(),
            base,
        }
    }
}

#[tokio::test]
async fn retry_after_applies_across_ui_queue_and_connect_requests() {
    let (api, server) = super::tests::fixture(vec![(429, Value::Null)]).await;
    for session in [api.clone(), api] {
        let error = session.devices().await.err().unwrap();
        assert!(matches!(
            error.downcast_ref::<Access>(),
            Some(Access::Limited(_))
        ));
    }
    assert_eq!(server.await.unwrap().len(), 1);
}

#[tokio::test]
async fn concurrent_rejections_do_not_refresh_a_rotated_token_twice() {
    let (api, server) = super::tests::fixture(vec![(
        200,
        serde_json::json!({"access_token":"renewed","token_type":"Bearer","expires_in":3600}),
    )])
    .await;
    let refresh = || async {
        api.token
            .lock()
            .await
            .access(&api.http, Some("test"))
            .await
            .unwrap()
    };
    let (one, two) = tokio::join!(refresh(), refresh());
    assert_eq!(one, "renewed");
    assert_eq!(one, two);
    assert_eq!(server.await.unwrap().len(), 1);
}

#[test]
fn retry_after_and_safe_route_diagnostics() {
    assert_eq!(retry_seconds(Some(" 86400 ")), Some(86400));
    assert_eq!(retry_seconds(Some("0")), Some(0));
    for h in [Some(""), Some("oops"), Some("-1"), None] {
        assert_eq!(retry_seconds(h), None);
    }
    assert_eq!(
        route(&Url::parse("https://api.spotify.com/v1/search?q=private").unwrap()),
        "/v1/search"
    );
    assert_eq!(
        route(&Url::parse("https://api.spotify.com/v1/playlists/private").unwrap()),
        "/v1/…"
    );
}

#[tokio::test]
async fn timeout_is_distinct_from_quota_and_unsent_cooldown_expires() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut api = Api::fixture(format!("http://{}/v1/", listener.local_addr().unwrap()));
    api.http = Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(100))
        .build()
        .unwrap();
    let err = api.get("me", &[]).await.unwrap_err();
    assert!(matches!(
        err.downcast_ref::<Access>(),
        Some(Access::TimedOut)
    ));
    assert!(api.wait_message().is_none());
    let (api, server) = super::tests::fixture(vec![
        (429, Value::Null),
        (200, serde_json::json!({"ok":true})),
    ])
    .await;
    let err = api.get("me", &[]).await.unwrap_err();
    assert!(matches!(
        err.downcast_ref::<Access>(),
        Some(Access::Limited(30))
    ));
    assert!(api.wait_message().unwrap().contains("без Retry-After"));
    assert!(api.get("me", &[]).await.is_err());
    api.retry_at.lock().unwrap().as_mut().unwrap().until = Instant::now() - Duration::from_secs(1);
    assert!(api.wait_message().is_none());
    assert_eq!(api.get("me", &[]).await.unwrap()["ok"], true);
    assert_eq!(server.await.unwrap().len(), 2);
}

#[test]
fn plain_text_allowlist_rejection_is_account_wide() {
    let body = parse_error(b"Check settings on https://developer.spotify.com/dashboard, the user may not be registered.");
    let error = forbidden("/v1/me/tracks", &body);
    assert!(matches!(error, Access::NotRegistered(_)));
    assert!(error.to_string().contains("User Management"));
    assert!(!error.to_string().contains("https://"));
}

#[tokio::test]
async fn quota_stays_paused_after_retry_after_until_successful_manual_read() {
    let (api, server) = super::tests::fixture(vec![
        (
            429,
            serde_json::json!({"error":{"reason":"QUOTA_EXCEEDED"}}),
        ),
        (200, serde_json::json!({"ok":true})),
    ])
    .await;
    assert!(api.get("me", &[]).await.is_err());
    assert!(api.quota_exhausted());
    api.retry_at.lock().unwrap().as_mut().unwrap().until = Instant::now() - Duration::from_secs(1);
    assert!(api.wait_message().is_none() && api.quota_exhausted());
    assert_eq!(api.get("me", &[]).await.unwrap()["ok"], true);
    assert!(!api.quota_exhausted());
    assert_eq!(server.await.unwrap().len(), 2);
}
