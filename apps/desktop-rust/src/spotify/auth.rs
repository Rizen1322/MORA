//! OAuth authorization code with PKCE. The loopback listener runs only during
//! login. Only an opted-in refresh token is stored, in the system keychain.
use anyhow::{Context, Result, bail};
use librespot_core::config::SessionConfig;
use oauth2::{
    AuthType, AuthUrl, AuthorizationCode, ClientId, CsrfToken, EndpointNotSet, EndpointSet,
    PkceCodeChallenge, RedirectUrl, RefreshToken, Scope, TokenResponse, TokenUrl,
    basic::{BasicClient, BasicTokenResponse},
};
use reqwest::{Client, Url};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    time::timeout,
};

const CALLBACK: &str = "http://127.0.0.1:5588/login";
const SCOPES: &[&str] = &[
    "streaming",
    "user-library-read",
    "user-library-modify",
    "user-read-private",
    "playlist-read-private",
    "playlist-read-collaborative",
    "playlist-modify-private",
    "playlist-modify-public",
    "user-follow-modify",
    "user-top-read",
    "user-read-recently-played",
    "user-follow-read",
    "user-read-playback-state",
    "user-modify-playback-state",
    "user-read-currently-playing",
];

type OAuth = BasicClient<EndpointSet, EndpointNotSet, EndpointNotSet, EndpointNotSet, EndpointSet>;
fn client() -> OAuth {
    let id = std::env::var("MORA_SPOTIFY_CLIENT_ID")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| SessionConfig::default().client_id);
    BasicClient::new(ClientId::new(id))
        .set_auth_type(AuthType::RequestBody)
        .set_auth_uri(AuthUrl::new("https://accounts.spotify.com/authorize".into()).unwrap())
        .set_token_uri(TokenUrl::new("https://accounts.spotify.com/api/token".into()).unwrap())
        .set_redirect_uri(RedirectUrl::new(CALLBACK.into()).unwrap())
}

fn callback(line: &str, state: &str) -> Option<Result<AuthorizationCode>> {
    let path = line.strip_prefix("GET ")?.split_whitespace().next()?;
    if !path.starts_with("/login?") {
        return None;
    }
    let url = Url::parse(&format!("http://127.0.0.1{path}")).ok()?;
    let param = |name: &str| {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    if param("state")?.as_str() != state {
        return None;
    }
    Some(
        param("code")
            .filter(|s| !s.is_empty())
            .map(AuthorizationCode::new)
            .context("Вход в Spotify отменён"),
    )
}

async fn wait_for_code(listener: TcpListener, state: &str) -> Result<AuthorizationCode> {
    loop {
        let (mut socket, _) = listener.accept().await?;
        let mut line = String::new();
        let mut reader = BufReader::new((&mut socket).take(8192));
        if !matches!(
            timeout(Duration::from_secs(3), reader.read_line(&mut line)).await,
            Ok(Ok(_))
        ) {
            continue;
        }
        let code = callback(&line, state);
        let reply = match &code {
            None => "404 Not Found\r\nConnection: close\r\n\r\n",
            Some(_) => {
                "200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n\r\nМожно вернуться в MORA."
            }
        };
        let _ = socket
            .write_all(format!("HTTP/1.1 {reply}").as_bytes())
            .await;
        if let Some(result) = code {
            return result;
        }
    }
}

async fn interactive(http: &Client) -> Result<BasicTokenResponse> {
    let listener = TcpListener::bind("127.0.0.1:5588")
        .await
        .context("Порт входа Spotify 5588 занят")?;
    let client = client();
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let (url, state) = client
        .authorize_url(CsrfToken::new_random)
        .add_scopes(SCOPES.iter().map(|s| Scope::new((*s).into())))
        .set_pkce_challenge(challenge)
        .url();
    webbrowser::open(url.as_str())
        .map_err(|_| anyhow::anyhow!("Не удалось открыть браузер для входа в Spotify"))?;
    let code = timeout(
        Duration::from_secs(180),
        wait_for_code(listener, state.secret()),
    )
    .await
    .context("Истекло время входа в Spotify")??;
    client
        .exchange_code(code)
        .set_pkce_verifier(verifier)
        .request_async(http)
        .await
        .map_err(|_| anyhow::anyhow!("Spotify не подтвердил вход. Проверьте доступ приложения."))
}

async fn keychain<T: Send + 'static>(
    action: impl FnOnce(keyring::Entry) -> keyring::Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(move || {
        let path = crate::library::data_dir()
            .ok()
            .flatten()
            .unwrap_or_default();
        let user = format!(
            "spotify-{:x}",
            Sha256::digest(path.as_os_str().as_encoded_bytes())
        );
        action(keyring::Entry::new("MORA Desktop", &user)?)
    })
    .await?
    .context("Системное хранилище паролей недоступно")
}

pub struct Token {
    access: String,
    expires: Instant,
    refresh: RefreshToken,
    pub remembered: bool,
    signed_out: bool,
}

impl Token {
    pub async fn login(http: &Client, restore: bool, remember: bool) -> Result<Self> {
        if restore {
            let saved = keychain(|entry| entry.get_password())
                .await
                .context("Войдите в Spotify заново")?;
            let mut token = Self {
                access: String::new(),
                expires: Instant::now(),
                refresh: RefreshToken::new(saved),
                remembered: true,
                signed_out: false,
            };
            token.access(http, None).await?;
            return Ok(token);
        }
        let response = interactive(http).await?;
        let refresh = response
            .refresh_token()
            .cloned()
            .context("Spotify не выдал токен обновления")?;
        let mut token = Self {
            access: response.access_token().secret().clone(),
            expires: Instant::now() + response.expires_in().unwrap_or(Duration::from_secs(3600)),
            refresh,
            remembered: remember,
            signed_out: false,
        };
        token.save().await;
        Ok(token)
    }

    async fn save(&mut self) {
        if self.remembered {
            let value = self.refresh.secret().clone();
            self.remembered = keychain(move |entry| entry.set_password(&value))
                .await
                .is_ok();
        }
    }

    pub async fn logout(&mut self) -> Result<()> {
        self.signed_out = true;
        self.access.clear();
        if self.remembered {
            self.remembered = false;
            keychain(|entry| entry.delete_credential()).await?;
        }
        Ok(())
    }

    // Only the request holding the stale token should refresh it on a 401.
    pub async fn access(&mut self, http: &Client, rejected: Option<&str>) -> Result<String> {
        if self.signed_out {
            bail!("Вход в Spotify завершён");
        }
        if self.expires <= Instant::now() + Duration::from_secs(30)
            || rejected == Some(&self.access)
        {
            let response = client()
                .exchange_refresh_token(&self.refresh)
                .request_async(http)
                .await
                .map_err(|_| {
                    anyhow::anyhow!("Не удалось обновить сеанс Spotify. Войдите заново.")
                })?;
            self.access = response.access_token().secret().clone();
            self.expires =
                Instant::now() + response.expires_in().unwrap_or(Duration::from_secs(3600));
            if let Some(updated) = response.refresh_token() {
                self.refresh = updated.clone();
                self.save().await;
            }
        }
        Ok(self.access.clone())
    }

    #[cfg(test)]
    pub fn fixture() -> Self {
        Self {
            access: "test".into(),
            expires: Instant::now() + Duration::from_secs(600),
            refresh: RefreshToken::new(String::new()),
            remembered: false,
            signed_out: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_accepts_the_matching_loopback_request() {
        let parse = |s| callback(s, "abc");
        assert!(parse("GET /login?state=bad&code=x HTTP/1.1").is_none());
        assert!(parse("GET /other?state=abc&code=x HTTP/1.1").is_none());
        assert!(
            parse("GET /login?state=abc&error=access_denied HTTP/1.1")
                .unwrap()
                .is_err()
        );
        assert_eq!(
            parse("GET /login?code=ok%2B1&state=abc HTTP/1.1")
                .unwrap()
                .unwrap()
                .secret(),
            "ok+1"
        );
    }
}
