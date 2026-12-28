//! OAuth authorization code with PKCE. The loopback listener runs only during
//! login. Only an opted-in refresh token is stored, in the system keychain.
use crate::credentials::keychain;
use anyhow::{Context, Result, bail};
use librespot_core::config::SessionConfig;
use oauth2::{
    AuthType, AuthUrl, AuthorizationCode, ClientId, CsrfToken, EndpointNotSet, EndpointSet,
    PkceCodeChallenge, RedirectUrl, RefreshToken, Scope, TokenResponse, TokenUrl,
    basic::{BasicClient, BasicTokenResponse},
};
use reqwest::{Client, Url};
use std::time::{Duration, Instant};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    time::timeout,
};

pub const CALLBACK: &str = "http://127.0.0.1:5588/login";
pub(crate) const SCOPES: &[&str] = &[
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
pub(crate) fn valid_id(input: &str) -> bool {
    input.trim().len() == 32 && input.trim().bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn client_id(input: &str) -> Result<String> {
    let id = input.trim();
    if id.is_empty() {
        // Only for restoring legacy sessions. New grants require a Developer ID.
        return Ok(SessionConfig::default().client_id);
    }
    if !valid_id(id) {
        bail!("{}", crate::i18n::tr("Нужен Client ID из 32 шестнадцатеричных символов", "Client ID must be 32 hexadecimal characters"));
    }
    Ok(id.into())
}

fn client(id: &str) -> OAuth {
    BasicClient::new(ClientId::new(id.to_owned()))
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
            .context(crate::i18n::tr("Вход в Spotify отменён", "Spotify sign-in canceled")),
    )
}

async fn wait_for_code(listener: TcpListener, state: &str) -> Result<AuthorizationCode> {
    loop {
        let (mut socket, _) = listener.accept().await?;
        let mut line = String::new();
        let mut reader = BufReader::new((&mut socket).take(8192));
        let headers = async {
            reader.read_line(&mut line).await.ok()?;
            let mut field = String::new();
            loop {
                field.clear();
                if reader.read_line(&mut field).await.ok()? == 0 {
                    return None;
                }
                if matches!(field.as_str(), "\n" | "\r\n") {
                    return Some(());
                }
            }
        };
        if !matches!(timeout(Duration::from_secs(3), headers).await, Ok(Some(()))) {
            continue;
        }
        let code = callback(&line, state);
        let reply = match &code {
            None => "404 Not Found\r\nConnection: close\r\n\r\n",
            Some(Ok(_)) => {
                crate::i18n::tr("200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n\r\nМожно вернуться в MORA.", "200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n\r\nYou can return to MORA.")
            }
            Some(Err(_)) => {
                crate::i18n::tr("200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n\r\nВход отменён. Вернитесь в MORA.", "200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n\r\nSign-in canceled. Return to MORA.")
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

pub(super) type SignInLink = tokio::sync::watch::Sender<Option<Url>>;

async fn interactive(
    http: &Client,
    client: &OAuth,
    listener: TcpListener,
    link: SignInLink,
) -> Result<BasicTokenResponse> {
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let (url, state) = client
        .authorize_url(CsrfToken::new_random)
        .add_scopes(SCOPES.iter().map(|s| Scope::new((*s).into())))
        .add_extra_param("show_dialog", "true")
        .set_pkce_challenge(challenge)
        .url();
    // Keep an explicit browser link available even without a default handler.
    link.send_replace(Some(url.clone()));
    #[cfg(not(test))]
    let _ = webbrowser::open(url.as_str());
    let code = timeout(
        Duration::from_secs(180),
        wait_for_code(listener, state.secret()),
    )
    .await
    .context(crate::i18n::tr("Истекло время входа в Spotify", "Spotify sign-in timed out"))??;
    link.send_replace(None);
    client
        .exchange_code(code)
        .set_pkce_verifier(verifier)
        .request_async(http)
        .await
        .map_err(|_| anyhow::anyhow!("{}", crate::i18n::tr("Spotify не подтвердил вход. Проверьте доступ приложения.", "Spotify did not confirm sign-in. Check app access.")))
}

pub struct Token {
    oauth: OAuth,
    access: String,
    expires: Instant,
    refresh: RefreshToken,
    pub remembered: bool,
    signed_out: bool,
    // Optional on refresh. Only keep known permission names, never the response.
    granted: Option<Vec<&'static str>>,
}

fn granted_scopes(response: &BasicTokenResponse) -> Option<Vec<&'static str>> {
    let scopes = response.scopes()?;
    Some(
        SCOPES
            .iter()
            .copied()
            .filter(|name| scopes.iter().any(|s| s.as_str() == *name))
            .collect(),
    )
}

impl Token {
    pub(super) fn profile_summary(&self) -> String {
        let Some(granted) = &self.granted else {
            return crate::i18n::tr("Профиль доступен. Spotify не вернул список разрешений.", "Profile accessible. Spotify returned no permission list.").into();
        };
        let missing: Vec<_> = [
            ("user-read-recently-played", crate::i18n::tr("история", "history")),
            ("user-library-read", crate::i18n::tr("библиотека", "library")),
            ("user-top-read", crate::i18n::tr("топ", "top items")),
            ("playlist-read-private", crate::i18n::tr("личные плейлисты", "private playlists")),
            ("user-read-playback-state", crate::i18n::tr("устройства", "devices")),
            ("user-modify-playback-state", crate::i18n::tr("управление плеером", "playback control")),
        ]
        .into_iter()
        .filter_map(|(scope, label)| (!granted.contains(&scope)).then_some(label))
        .collect();
        if missing.is_empty() {
            crate::i18n::tr("Профиль доступен. Разрешения на чтение медиатеки и управление плеером выданы.", "Profile accessible. Library read and playback control permissions granted.").into()
        } else {
            crate::i18n::format_tr!("Профиль доступен. Не выданы права на следующие разделы — {}. Войдите заново и подтвердите доступ.", "Profile accessible. Missing permissions for {}. Sign in again and grant access.",
                missing.join(", ")
            )
        }
    }

    pub async fn login(
        http: &Client,
        id: &str,
        restore: bool,
        remember: bool,
        link: SignInLink,
    ) -> Result<Self> {
        let oauth = client(id);
        if restore {
            let saved = keychain("spotify", |entry| entry.get_password())
                .await
                .context(crate::i18n::tr("Войдите в Spotify заново", "Sign in to Spotify again"))?;
            let mut token = Self {
                oauth,
                access: String::new(),
                expires: Instant::now(),
                refresh: RefreshToken::new(saved),
                remembered: true,
                signed_out: false,
                granted: None,
            };
            token.access(http, None).await?;
            return Ok(token);
        }
        let listener = TcpListener::bind("127.0.0.1:5588")
            .await
            .context(crate::i18n::tr("Порт входа Spotify 5588 занят", "Spotify sign-in port 5588 is busy"))?;
        let response = interactive(http, &oauth, listener, link).await?;
        let refresh = response
            .refresh_token()
            .cloned()
            .context(crate::i18n::tr("Spotify не выдал токен обновления", "Spotify returned no refresh token"))?;
        let mut token = Self {
            oauth,
            access: response.access_token().secret().clone(),
            expires: Instant::now() + response.expires_in().unwrap_or(Duration::from_secs(3600)),
            refresh,
            remembered: remember,
            signed_out: false,
            granted: granted_scopes(&response),
        };
        token.save().await;
        Ok(token)
    }

    async fn save(&mut self) {
        if self.remembered {
            let value = self.refresh.secret().clone();
            self.remembered = keychain("spotify", move |entry| entry.set_password(&value))
                .await
                .is_ok();
        }
    }

    pub async fn logout(&mut self) -> Result<()> {
        self.signed_out = true;
        self.access.clear();
        if self.remembered {
            self.remembered = false;
            keychain("spotify", |entry| entry.delete_credential()).await?;
        }
        Ok(())
    }

    // Only the request holding the stale token should refresh it on a 401.
    pub async fn access(&mut self, http: &Client, rejected: Option<&str>) -> Result<String> {
        if self.signed_out {
            bail!("{}", crate::i18n::tr("Вход в Spotify завершён", "Spotify sign-in complete"));
        }
        if self.expires <= Instant::now() + Duration::from_secs(30)
            || rejected == Some(&self.access)
        {
            let response = self
                .oauth
                .exchange_refresh_token(&self.refresh)
                .request_async(http)
                .await
                .map_err(|_| {
                    anyhow::anyhow!("{}", crate::i18n::tr("Не удалось обновить сеанс Spotify. Войдите заново.", "Could not refresh Spotify session. Sign in again."))
                })?;
            if let Some(scopes) = granted_scopes(&response) {
                self.granted = Some(scopes);
            }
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
    pub fn fixture(base: &str) -> Self {
        Self {
            oauth: client("00000000000000000000000000000001")
                .set_token_uri(TokenUrl::new(format!("{base}token")).unwrap()),
            access: "test".into(),
            expires: Instant::now() + Duration::from_secs(600),
            refresh: RefreshToken::new("test-refresh".into()),
            remembered: false,
            signed_out: false,
            granted: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_restore_and_custom_client_validation() {
        assert_eq!(client_id(" ").unwrap(), SessionConfig::default().client_id);
        let custom = "0123456789abcdef0123456789abcdef";
        assert_eq!(client_id(&format!(" {custom} ")).unwrap(), custom);
        assert!(client_id(&custom[1..]).is_err());
        assert!(client_id(&custom.replace('a', "g")).is_err());
    }
    #[tokio::test]
    async fn loopback_flow_ignores_stray_requests_and_exchanges_the_code_with_pkce() {
        let (api,server)=super::super::tests::fixture(vec![(200,serde_json::json!({"access_token":"test","token_type":"Bearer","refresh_token":"rotated"}))]).await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let callback = format!("http://{address}/login");
        let oauth = Token::fixture(&api.base)
            .oauth
            .set_redirect_uri(RedirectUrl::new(callback.clone()).unwrap());
        let http = Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = tokio::sync::watch::channel(None);
        let browser = async {
            rx.changed().await.unwrap();
            let target: Url = rx.borrow().clone().unwrap();
            let params: std::collections::HashMap<_, _> = target.query_pairs().collect();
            assert_eq!(params["code_challenge_method"], "S256");
            assert_eq!(params["show_dialog"], "true");
            assert_eq!(params["client_id"], "00000000000000000000000000000001");
            assert_eq!(params["redirect_uri"], callback);
            assert_eq!(params["scope"], SCOPES.join(" "));
            assert!(!params.contains_key("client_secret"));
            assert!(!params.contains_key("code_verifier"));
            assert_eq!(
                http.get(&callback)
                    .query(&[("state", "old"), ("code", "dummy")])
                    .send()
                    .await
                    .unwrap()
                    .status(),
                404
            );
            let res = http
                .get(&callback)
                .query(&[("state", params["state"].as_ref()), ("code", "accepted")])
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), 200);
            assert!(!res.text().await.unwrap().contains("accepted"));
        };
        let (token, ()) = timeout(Duration::from_secs(3), async {
            tokio::join!(interactive(&http, &oauth, listener, tx), browser)
        })
        .await
        .unwrap();
        assert_eq!(token.unwrap().access_token().secret(), "test");
        assert!(rx.borrow().is_none());
        let requests = server.await.unwrap();
        assert!(requests[0].contains("code_verifier=") && requests[0].contains("code=accepted"));
        assert!(requests[0].contains("client_id=00000000000000000000000000000001"));
        assert!(!requests[0].contains("client_secret"));
    }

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
