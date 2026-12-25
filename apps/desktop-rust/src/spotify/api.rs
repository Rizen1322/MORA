//! All paged requests stay on the Spotify Web API origin. The bearer token
//! never follows redirects or links from playlists, artwork or search input.
use super::auth::Token;
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Method, StatusCode, Url};
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::sync::Mutex;

#[derive(Debug)]
pub(super) enum Access {
    Missing,
    Forbidden,
}
impl std::fmt::Display for Access {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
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
    #[cfg(test)]
    pub(crate) base: String,
}

impl Api {
    pub(super) async fn login(
        restore: bool,
        remember: bool,
        link: super::auth::SignInLink,
    ) -> Result<(Self, bool)> {
        let http = Client::builder()
            .timeout(Duration::from_secs(16))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let token = Token::login(&http, restore, remember, link).await?;
        let remembered = token.remembered;
        Ok((
            Self {
                http,
                token: Arc::new(Mutex::new(token)),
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
            let response = request
                .try_clone()
                .context("Пустой запрос Spotify")?
                .bearer_auth(&token)
                .send()
                .await
                .map_err(|_| anyhow::anyhow!("Spotify недоступен. Проверьте подключение."))?;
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
                        .unwrap_or(30);
                    bail!("Лимит запросов Spotify. Повторите через {delay} с.");
                }
                StatusCode::NO_CONTENT => return Ok(Value::Null),
                status if !status.is_success() => {
                    bail!("Spotify вернул ошибку {}", status.as_u16())
                }
                _ => {}
            }
            let bytes = response
                .bytes()
                .await
                .context("Не удалось получить ответ Spotify")?;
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
            base,
        }
    }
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
