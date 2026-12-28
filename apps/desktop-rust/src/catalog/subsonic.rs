//! Subsonic 1.16 token authentication. Signed URLs never enter the library.
use super::*;
use md5::{Digest, Md5};

#[derive(Default, Serialize, Deserialize)]
pub struct Server {
    pub url: String,
    pub username: String,
    pub password: String,
}

pub fn environment() -> Option<String> {
    Server {
        url: std::env::var("MORA_SUBSONIC_URL").ok()?,
        username: std::env::var("MORA_SUBSONIC_USER").ok()?,
        password: std::env::var("MORA_SUBSONIC_PASSWORD").ok()?,
    }
    .encode()
    .ok()
}

pub fn account_scope(accounts: &Accounts) -> Option<String> {
    Server::connected(accounts).ok().map(|s| s.scope())
}

pub fn on_server(scope: &str, id: &str) -> bool {
    match id.split_once(':') {
        Some((prefix, _)) if prefix.starts_with("mora-") && prefix.len() == 69 => prefix == scope,
        _ => true,
    }
}

fn client() -> Result<Client> {
    static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    // User-configured LAN servers may use HTTP. Do not follow redirects
    // or use this transport for any public API or CDN.
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(30))
        .build()?;
    let _ = CLIENT.set(client.clone());
    Ok(client)
}

impl Server {
    fn validate(&self) -> Result<()> {
        let u = Url::parse(self.url.trim()).context(crate::i18n::tr("Неверный адрес Subsonic", "Invalid Subsonic URL"))?;
        ensure!(
            matches!(u.scheme(), "http" | "https")
                && u.host().is_some()
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none(),
            "{}", crate::i18n::tr("Укажите адрес сервера без параметров и логина", "Enter the server URL without parameters or credentials")
        );
        ensure!(
            !self.username.trim().is_empty() && !self.password.is_empty(),
            "{}", crate::i18n::tr("Введите имя пользователя и пароль", "Enter your username and password")
        );
        Ok(())
    }
    pub fn encode(&self) -> Result<String> {
        self.validate()?;
        Ok(serde_json::to_string(self)?)
    }
    fn connected(accounts: &Accounts) -> Result<Self> {
        let server: Self = serde_json::from_str(
            accounts
                .subsonic
                .as_deref()
                .context(crate::i18n::tr("Подключите сервер Subsonic", "Connect a Subsonic server"))?,
        )?;
        server.validate()?;
        Ok(server)
    }

    // A numeric song ID is meaningful only on the server that issued it.
    // Keep references stable across password changes, without saving a URL.
    fn scope(&self) -> String {
        let name = format!(
            "{}\n{}",
            self.url.trim().trim_end_matches('/'),
            self.username.trim()
        );
        format!("mora-{:x}", sha2::Sha256::digest(name))
    }
    fn external_id<'a>(&self, id: &'a str) -> Result<&'a str> {
        let scope = self.scope();
        ensure!(
            on_server(&scope, id),
            "{}", crate::i18n::tr("Запись принадлежит другому серверу Subsonic", "This track belongs to another Subsonic server")
        );
        // Legacy MORA stored the raw ID.
        Ok(id
            .strip_prefix(&scope)
            .and_then(|suffix| suffix.strip_prefix(':'))
            .unwrap_or(id))
    }
    fn request(&self, method: &str) -> Result<RequestBuilder> {
        let salt = format!("{:016x}", rand::random::<u64>());
        let token = format!(
            "{:x}",
            Md5::new()
                .chain_update(self.password.as_bytes())
                .chain_update(salt.as_bytes())
                .finalize()
        );
        let client = client()?;
        Ok(client
            .get(format!(
                "{}/rest/{method}",
                self.url.trim().trim_end_matches('/')
            ))
            .query(&[
                ("u", self.username.trim()),
                ("t", &token),
                ("s", &salt),
                ("v", "1.16.1"),
                ("c", "MORA"),
                ("f", "json"),
            ]))
    }
}

pub(super) async fn search(accounts: &Accounts, q: &str) -> Result<Vec<Track>> {
    let server = Server::connected(accounts)?;
    let scope = server.scope();
    let (request, group) = if q.is_empty() {
        (
            server.request("getRandomSongs")?.query(&[("size", "30")]),
            "randomSongs",
        )
    } else {
        (
            server.request("search3")?.query(&[
                ("query", q),
                ("songCount", "40"),
                ("albumCount", "0"),
                ("artistCount", "0"),
            ]),
            "searchResult3",
        )
    };
    let v = fetch(request).await?;
    let body = &v["subsonic-response"];
    ensure!(
        body["status"] == "ok",
        "{}", crate::i18n::tr("Subsonic отклонил запрос. Проверьте адрес и учётную запись", "Subsonic rejected the request. Check the URL and account")
    );
    Ok(rows(&body[group]["song"])
        .iter()
        .filter_map(|s| {
            let raw = id_string(&s["id"]).filter(|id| !id.is_empty())?;
            let mut t = Catalog::Subsonic.track(&format!("{scope}:{raw}"), s["title"].as_str()?)?;
            t.cover = id_string(&s["coverArt"])
                .filter(|id| Catalog::Subsonic.valid_id(id))
                .map(|art| format!("subsonic:{scope}:{art}"));
            t.artist = s["artist"].as_str().unwrap_or_default().into();
            t.album = s["album"].as_str().unwrap_or_default().into();
            t.genre = s["genre"].as_str().unwrap_or_default().into();
            t.year = s["year"].as_u64().and_then(|n| n.try_into().ok());
            t.track_no = s["track"].as_u64().and_then(|n| n.try_into().ok());
            t.disc_no = s["discNumber"].as_u64().and_then(|n| n.try_into().ok());
            t.duration = s["duration"].as_f64().unwrap_or_default() as f32;
            Some(t)
        })
        .collect())
}

pub(super) async fn audio(
    accounts: &Accounts,
    id: &str,
    quality: Quality,
    stop: Arc<AtomicBool>,
) -> Result<Media> {
    let server = Server::connected(accounts)?;
    let request = if quality == Quality::Economy {
        server
            .request("stream")?
            .query(&[("maxBitRate", "96"), ("format", "mp3")])
    } else {
        server.request("download")?
    }
    .query(&[("id", server.external_id(id)?)]);
    let response = send(request).await?;
    let content = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default();
    ensure!(
        response.status().is_success()
            && !content.contains("json")
            && !content.contains("xml")
            && !content.starts_with("text/"),
        "{}", crate::i18n::tr("Сервер не предоставил трек. Проверьте права на загрузку", "Server did not provide the track. Check download permissions")
    );
    Media::new(response, stop)
}

pub async fn artwork(credentials: String, id: &str) -> Result<Vec<u8>> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
    let _slot = SLOTS.acquire().await?;
    let server: Server = serde_json::from_str(&credentials)?;
    server.validate()?;
    let request = server
        .request("getCoverArt")?
        .query(&[("id", server.external_id(id)?), ("size", "480")]);
    let mut res = send(request).await?;
    ensure!(res.status().is_success(), "{}", crate::i18n::tr("Нет обложки", "No cover art"));
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url())? {
        ensure!(
            data.len() + chunk.len() <= 8 * 1024 * 1024,
            "{}", crate::i18n::tr("Слишком большая обложка", "Cover art too large")
        );
        data.extend_from_slice(&chunk);
    }
    crate::library::cover_format(&data).context(crate::i18n::tr("Неизвестный формат обложки", "Unknown cover art format"))?;
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn server_ids_are_stable_across_password_changes_but_separated_by_server() {
        let mut a = Server {
            url: "https://first.example/music/".into(),
            username: "a".into(),
            password: "pw".into(),
        };
        let id = format!("{}:1:2", a.scope());
        a.password = "new".into();
        a.url.pop();
        assert_eq!(a.external_id(&id).unwrap(), "1:2");
        a.url = "https://other.example".into();
        assert!(a.external_id(&id).is_err());
        assert_eq!(a.external_id("ordinary:id").unwrap(), "ordinary:id");
    }

    #[tokio::test]
    async fn private_server_signs_every_request_and_rejects_redirects() {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut config = Server {
            url: format!("http://{}/navidrome/", server.local_addr().unwrap()),
            username: "a b".into(),
            password: "мой-пароль".into(),
        };
        let accounts = Accounts {
            subsonic: Some(config.encode().unwrap()),
            ..Default::default()
        };
        config.url = "https://foo:secret@example.com".into();
        assert!(config.encode().is_err());
        let job = tokio::spawn(async move {
            let mut salts = std::collections::HashSet::new();
            for method in ["search3", "getRandomSongs", "download", "stream"] {
                let (mut stream, _) = server.accept().await.unwrap();
                let mut buf = [0; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                let req = std::str::from_utf8(&buf[..n]).unwrap();
                let url = Url::parse(&format!(
                    "http://localhost{}",
                    req.split_whitespace().nth(1).unwrap()
                ))
                .unwrap();
                assert_eq!(url.path(), format!("/navidrome/rest/{method}"));
                let args: std::collections::HashMap<_, _> = url.query_pairs().collect();
                assert_eq!(args["u"], "a b");
                assert!(salts.insert(args["s"].to_string()));
                assert_eq!(
                    args["t"],
                    format!("{:x}", Md5::digest(format!("мой-пароль{}", args["s"])))
                );
                if method == "download" || method == "stream" {
                    if method == "stream" {
                        assert_eq!(args["maxBitRate"], "96");
                        assert_eq!(args["format"], "mp3");
                    } else {
                        assert!(!args.contains_key("maxBitRate"));
                    }
                    assert_eq!(args["id"], "a/b&c");
                    stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: https://untrusted.invalid/\r\nContent-Length: 0\r\n\r\n").await.unwrap();
                } else {
                    if method == "search3" {
                        assert_eq!(args["query"], "поиск +");
                    }
                    let group = if method == "search3" {
                        "searchResult3"
                    } else {
                        "randomSongs"
                    };
                    let body=serde_json::json!({"subsonic-response":{"status":"ok",group:{"song":[{"id":"a/b&c","title":"Тест","duration":8,"track":5}]}}}).to_string();
                    stream
                        .write_all(
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                                body.len()
                            )
                            .as_bytes(),
                        )
                        .await
                        .unwrap();
                }
            }
        });
        for q in ["поиск +", ""] {
            let list = search(&accounts, q).await.unwrap();
            assert_eq!(list[0].track_no, Some(5));
            let json = serde_json::to_string(&list).unwrap();
            assert!(!json.contains("127.0.0.1") && !json.contains("пароль"));
        }
        for quality in [Quality::Lossless, Quality::Economy] {
            let err = audio(
                &accounts,
                "a/b&c",
                quality,
                Arc::new(AtomicBool::new(false)),
            )
            .await
            .err()
            .unwrap();
            assert!(err.to_string().contains("Сервер не предоставил"));
        }
        job.await.unwrap();
    }
}
