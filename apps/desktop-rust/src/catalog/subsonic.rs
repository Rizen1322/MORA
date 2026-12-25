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

impl Server {
    fn validate(&self) -> Result<()> {
        let u = Url::parse(self.url.trim()).context("Неверный адрес Subsonic")?;
        ensure!(
            matches!(u.scheme(), "http" | "https")
                && u.host().is_some()
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none(),
            "Укажите адрес сервера без параметров и логина"
        );
        ensure!(
            !self.username.trim().is_empty() && !self.password.is_empty(),
            "Введите имя пользователя и пароль"
        );
        Ok(())
    }
    pub fn encode(&self) -> Result<String> {
        self.validate()?;
        Ok(serde_json::to_string(self)?)
    }
    fn request(accounts: &Accounts, method: &str) -> Result<RequestBuilder> {
        let server: Self = serde_json::from_str(
            accounts
                .subsonic
                .as_deref()
                .context("Подключите сервер Subsonic")?,
        )?;
        server.validate()?;
        let salt = format!("{:016x}", rand::random::<u64>());
        let token = format!(
            "{:x}",
            Md5::new()
                .chain_update(server.password.as_bytes())
                .chain_update(salt.as_bytes())
                .finalize()
        );
        // User-configured LAN servers may use HTTP. Do not follow redirects
        // or use this transport for any public API or CDN.
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(18))
            .build()?;
        Ok(client
            .get(format!(
                "{}/rest/{method}",
                server.url.trim().trim_end_matches('/')
            ))
            .query(&[
                ("u", server.username.trim()),
                ("t", &token),
                ("s", &salt),
                ("v", "1.16.1"),
                ("c", "MORA"),
                ("f", "json"),
            ]))
    }
}

pub(super) async fn search(accounts: &Accounts, q: &str) -> Result<Vec<Track>> {
    let (request, group) = if q.is_empty() {
        (
            Server::request(accounts, "getRandomSongs")?.query(&[("size", "30")]),
            "randomSongs",
        )
    } else {
        (
            Server::request(accounts, "search3")?.query(&[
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
        "Subsonic отклонил запрос. Проверьте адрес и учётную запись"
    );
    Ok(rows(&body[group]["song"])
        .iter()
        .filter_map(|s| {
            let mut t = Catalog::Subsonic.track(&id_string(&s["id"])?, s["title"].as_str()?)?;
            t.artist = s["artist"].as_str().unwrap_or_default().into();
            t.album = s["album"].as_str().unwrap_or_default().into();
            t.genre = s["genre"].as_str().unwrap_or_default().into();
            t.track_no = s["track"].as_u64().and_then(|n| n.try_into().ok());
            t.disc_no = s["discNumber"].as_u64().and_then(|n| n.try_into().ok());
            t.duration = s["duration"].as_f64().unwrap_or_default() as f32;
            Some(t)
        })
        .collect())
}

pub(super) async fn audio(accounts: &Accounts, id: &str, stop: Arc<AtomicBool>) -> Result<Media> {
    let request = Server::request(accounts, "download")?
        .query(&[("id", id)])
        .timeout(Duration::from_secs(120));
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
        "Сервер не предоставил трек. Проверьте права на загрузку"
    );
    Media::new(response, stop)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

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
            for method in ["search3", "getRandomSongs", "download"] {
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
                if method == "download" {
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
        let err = audio(&accounts, "a/b&c", Arc::new(AtomicBool::new(false)))
            .await
            .err()
            .unwrap();
        assert!(err.to_string().contains("Сервер не предоставил"));
        job.await.unwrap();
    }
}
