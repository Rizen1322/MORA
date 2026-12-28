//! All paged requests stay on the Spotify Web API origin. The bearer token
//! never follows redirects or links from playlists, artwork or search input.
use super::auth::Token;
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Method, StatusCode, Url};
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::Instant};

#[derive(Debug)]
pub(super) enum Access {
    Missing,
    Forbidden,
    Unavailable,
    TimedOut,
    Unauthorized,
    Limited(u32),
    Quota(u32),
}
impl std::fmt::Display for Access {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Access::Unavailable => "Spotify недоступен. Проверьте подключение.",
            Access::TimedOut => "Spotify не ответил вовремя. Проверьте сеть.",
            Access::Unauthorized => "Spotify отклонил обновлённый сеанс (401). Войдите заново.",
            Access::Quota(seconds) => return write!(f, "Spotify (429) сообщил об исчерпании квоты разработчика. Пауза {seconds} с. Повторный вход квоту не обновит."),
            Access::Limited(seconds) => {
                return write!(f, "Лимит запросов Spotify (429). Пауза {seconds} с.");
            }
            Access::Missing => "Объект не найден в Spotify",
            Access::Forbidden => {
                "Spotify запретил доступ (403). Проверьте User Management, права приложения, тариф API и Premium."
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
async fn quota_error(response: &mut reqwest::Response) -> bool {
    let mut body = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if body.len() + chunk.len() > 8192 {
            return false;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice::<Value>(&body).is_ok_and(|v| v["error"]["reason"] == "QUOTA_EXCEEDED")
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

    pub fn wait_message(&self) -> Option<String> {
        let active = (*self.retry_at.lock().unwrap())?;
        let error = active.error()?;
        let delay = active.retry_after.map_or_else(
            || "без Retry-After, пауза MORA 30 с".into(),
            |seconds| format!("Retry-After {seconds} с"),
        );
        Some(format!(
            "{error} MORA приостановила запросы. Ответ {} · {delay}",
            active.endpoint
        ))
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
            "Неверная ссылка Spotify"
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
                .context("Пустой запрос Spotify")?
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
                StatusCode::FORBIDDEN => bail!(Access::Forbidden),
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
                    let quota = quota_error(&mut response).await;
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
                    bail!("Spotify вернул ошибку {}", status.as_u16())
                }
                _ => {}
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(transport)? {
                ensure!(
                    bytes.len() + chunk.len() <= 16 * 1024 * 1024,
                    "Слишком большой ответ Spotify"
                );
                bytes.extend_from_slice(&chunk);
            }
            return if bytes.is_empty() {
                Ok(Value::Null)
            } else {
                serde_json::from_slice(&bytes).context("Не удалось прочитать ответ Spotify")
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
