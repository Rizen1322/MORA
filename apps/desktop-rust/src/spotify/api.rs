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
    Limited(u32),
}
impl std::fmt::Display for Access {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Access::Unavailable => "Spotify недоступен. Проверьте подключение.",
            Access::Limited(seconds) => {
                return write!(f, "Лимит запросов Spotify. Повторите через {seconds} с.");
            }
            Access::Missing => "Объект не найден в Spotify",
            Access::Forbidden => {
                "Spotify не разрешил доступ. Проверьте права приложения и аккаунт."
            }
        })
    }
}
impl std::error::Error for Access {}

const BASE: &str = "https://api.spotify.com/v1/";

#[derive(Clone)]
pub struct Api {
    http: Client,
    token: Arc<Mutex<Token>>,
    retry_at: Arc<Mutex<Option<Instant>>>,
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
                #[cfg(test)]
                base: BASE.into(),
            },
            remembered,
        ))
    }

    pub async fn logout(&self) -> Result<()> {
        self.token.lock().await.logout().await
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
        let mut token = self.access().await?;
        let mut request = self.http.request(method, url);
        if let Some(data) = body {
            request = request.json(&data);
        }
        for attempt in 0..2 {
            if let Some(when) = *self.retry_at.lock().await
                && when > Instant::now()
            {
                bail!(Access::Limited(
                    when.saturating_duration_since(Instant::now())
                        .as_secs_f64()
                        .ceil()
                        .max(1.) as u32
                ));
            }
            let mut response = request
                .try_clone()
                .context("Пустой запрос Spotify")?
                .bearer_auth(&token)
                .send()
                .await
                .map_err(|_| Access::Unavailable)?;
            match response.status() {
                StatusCode::UNAUTHORIZED if attempt == 0 => {
                    token = self
                        .token
                        .lock()
                        .await
                        .access(&self.http, Some(&token))
                        .await?;
                    continue;
                }
                StatusCode::UNAUTHORIZED => bail!("Войдите в Spotify заново"),
                StatusCode::FORBIDDEN => bail!(Access::Forbidden),
                StatusCode::NOT_FOUND => bail!(Access::Missing),
                StatusCode::TOO_MANY_REQUESTS => {
                    let delay = response
                        .headers()
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.parse::<u32>().ok())
                        .unwrap_or(30)
                        .max(1);
                    let mut retry = self.retry_at.lock().await;
                    let until = Instant::now() + Duration::from_secs(delay.into());
                    *retry = Some(retry.map_or(until, |old| old.max(until)));
                    bail!(Access::Limited(delay));
                }
                status if status.is_server_error() => bail!(Access::Unavailable),
                StatusCode::NO_CONTENT => return Ok(Value::Null),
                status if !status.is_success() => {
                    bail!("Spotify вернул ошибку {}", status.as_u16())
                }
                _ => {}
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| Access::Unavailable)? {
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
