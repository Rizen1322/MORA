use super::*;
use std::io::{Read, Seek, SeekFrom};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_rustls::{TlsAcceptor, rustls, server::TlsStream};

const HOST: &str = "test.googlevideo.com";

// Exercise the production URL guard, TLS, redirects and response body on loopback.
struct Cdn {
    listener: TcpListener,
    tls: TlsAcceptor,
    client: Client,
}

impl Cdn {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let key = rcgen::generate_simple_self_signed([HOST.into()]).unwrap();
        let cert = key.cert.der().clone();
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve(HOST, listener.local_addr().unwrap())
            .add_root_certificate(reqwest::Certificate::from_der(&cert).unwrap())
            .build()
            .unwrap();
        let tls = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![cert],
            rustls::pki_types::PrivatePkcs8KeyDer::from(key.signing_key.serialize_der()).into(),
        )
        .unwrap();
        Self {
            listener,
            tls: TlsAcceptor::from(Arc::new(tls)),
            client,
        }
    }

    async fn accept(&self) -> (TlsStream<TcpStream>, String) {
        let (socket, _) = self.listener.accept().await.unwrap();
        let mut reader = BufReader::new(self.tls.accept(socket).await.unwrap());
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert_ne!(reader.read_line(&mut headers).await.unwrap(), 0);
        }
        (reader.into_inner(), headers)
    }

    async fn open(&self, stop: Arc<AtomicBool>) -> Result<Media> {
        let url = Url::parse(&format!("https://{HOST}/play?sig=a%2Bb&n=keep"))?;
        Ranges::open(
            Transport::Tcp(self.client.clone()),
            Catalog::Music,
            &url,
            Some("fixture"),
            stop,
        )
        .await
    }
}

#[tokio::test]
async fn resumes_after_disconnect_and_stall_without_repeating_bytes() {
    const CUT: usize = 83_017;
    let cdn = Cdn::new().await;
    let data: Vec<u8> = (0..640_001).map(|i| (i % 251) as u8).collect();
    let serve = async {
        let mut offset = 0;
        let mut held = None;
        while offset < data.len() {
            let (mut socket, request) = cdn.accept().await;
            assert!(request.starts_with("GET /play?sig=a%2Bb&n=keep "));
            assert!(request.contains("user-agent: fixture\r\n"));
            assert!(request.contains("accept-encoding: identity\r\n"));
            let (start, end) = request
                .lines()
                .find_map(|s| s.strip_prefix("range: bytes="))
                .unwrap()
                .split_once('-')
                .unwrap();
            assert_eq!(start.parse::<usize>().unwrap(), offset);
            let end = (end.parse::<usize>().unwrap() + 1).min(data.len());
            assert!(end - offset <= 256 * 1024);
            let header = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {offset}-{}/{}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                end - 1,
                data.len(),
                end - offset
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            let next = [CUT, CUT * 2]
                .into_iter()
                .find(|cut| offset < *cut && *cut < end)
                .unwrap_or(end);
            socket.write_all(&data[offset..next]).await.unwrap();
            // Deliver the final TLS record before deliberately cutting this response.
            socket.flush().await.unwrap();
            if next == CUT * 2 {
                held = Some(socket);
            }
            offset = next;
        }
        drop(held);
    };
    let read = async {
        let mut media = cdn.open(Arc::default()).await.unwrap();
        tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            media.read_to_end(&mut out).unwrap();
            media.seek(SeekFrom::Start((CUT - 3) as u64)).unwrap();
            let mut bytes = [0; 9];
            media.read_exact(&mut bytes).unwrap();
            assert_eq!(bytes, out[CUT - 3..CUT + 6]);
            out
        })
        .await
        .unwrap()
    };
    let (_, got) = timeout(Duration::from_secs(6), async { tokio::join!(serve, read) })
        .await
        .unwrap();
    assert!(data == got);
}

#[tokio::test]
async fn releases_a_stalled_http2_stream_before_retrying_on_the_same_connection() {
    use http_body_util::{BodyExt, Full};
    use hyper::{body::Bytes, server::conn::http2, service::service_fn};
    use hyper_util::rt::{TokioExecutor, TokioIo};
    use std::{convert::Infallible, future::pending};

    let cdn = Cdn::new().await;
    let serve = async {
        let mut config = cdn.tls.config().as_ref().clone();
        config.alpn_protocols = vec![b"h2".to_vec()];
        let tls = TlsAcceptor::from(Arc::new(config));
        let (socket, _) = cdn.listener.accept().await.unwrap();
        let io = TokioIo::new(tls.accept(socket).await.unwrap());
        let service = service_fn(
            |request: hyper::Request<hyper::body::Incoming>| async move {
                let start = match request.headers()["range"].to_str().unwrap() {
                    "bytes=0-65535" => 0,
                    "bytes=32768-65535" => 32768,
                    other => panic!("unexpected range {other}"),
                };
                // Return 32 KiB and leave the first stream open indefinitely.
                let body = Full::new(Bytes::from(vec![1; 32768])).with_trailers(async move {
                    if start == 0 {
                        pending::<()>().await;
                    }
                    None
                });
                Ok::<_, Infallible>(
                    hyper::Response::builder()
                        .status(206)
                        .header("content-length", 65536 - start)
                        .header("content-range", format!("bytes {start}-65535/65536"))
                        .body(body)
                        .unwrap(),
                )
            },
        );
        http2::Builder::new(TokioExecutor::new())
            .max_concurrent_streams(1)
            .serve_connection(io, service)
            .await
            .unwrap();
    };
    let stop = Arc::<AtomicBool>::default();
    let read = async {
        let mut media = cdn.open(stop.clone()).await.unwrap();
        tokio::task::spawn_blocking(move || {
            std::io::copy(&mut media, &mut std::io::sink()).unwrap()
        })
        .await
        .unwrap()
    };
    tokio::select! {
        _ = serve => panic!("HTTP/2 connection dropped"),
        result = timeout(Duration::from_millis(3800), read) => {
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            assert_eq!(result.unwrap(), 65536);
        }
    }
}

#[tokio::test]
async fn a_failed_transport_does_not_cancel_an_inflight_success() {
    let delay = Duration::from_millis(5);
    let (start, started) = tokio::sync::oneshot::channel();
    let expired = async {
        started.await.unwrap();
        bail!("failed first")
    };
    let slow = async {
        start.send(()).unwrap();
        tokio::task::yield_now().await;
        Ok(42)
    };
    assert_eq!(race(delay, expired, slow).await.unwrap(), 42);
    let elapsed = timeout(Duration::ZERO, std::future::pending::<()>())
        .await
        .unwrap_err();
    let err = anyhow::Error::from(elapsed).context("timed out during QUIC setup");
    assert!(retry_transport(&err));
    assert_eq!(
        race(delay, async { Err(err) }, async { Ok(7) })
            .await
            .unwrap(),
        7
    );
    let denied = async { Err::<(), _>(anyhow::anyhow!("bad range")) };
    assert!(
        race(delay, denied, async { panic!("retried a bad range") })
            .await
            .is_err()
    );
}

#[tokio::test]
async fn a_one_byte_range_cannot_win_the_race_for_a_large_stream() {
    let cdn = Cdn::new().await;
    let stop = Arc::<AtomicBool>::default();
    let serve = async {
        let (mut socket, _) = cdn.accept().await;
        socket.write_all(b"HTTP/1.1 206 Partial Content\r\nConnection: close\r\nContent-Range: bytes 0-0/65536\r\nContent-Length: 1\r\n\r\na").await.unwrap();
        let (mut socket, headers) = cdn.accept().await;
        assert!(headers.contains("range: bytes=1-65535\r\n"));
        socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 1-65535/65536\r\nContent-Length: 65535\r\n\r\n").await.unwrap();
        socket.write_all(&[b'b'; 65535]).await.unwrap();
    };
    let read = async {
        let mut media = cdn.open(stop.clone()).await.unwrap();
        // Primed bytes are readable immediately, even after stopping network IO.
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        tokio::task::spawn_blocking(move || {
            let mut out = [0; 32768];
            media.read_exact(&mut out).unwrap();
            assert_eq!(out[0], b'a');
            assert!(out[1..].iter().all(|b| *b == b'b'));
        })
        .await
        .unwrap();
    };
    timeout(Duration::from_secs(3), async { tokio::join!(serve, read) })
        .await
        .unwrap();
}

#[tokio::test]
async fn truncated_first_part_allows_another_transport() {
    let cdn = Cdn::new().await;
    let serve = async {
        let (mut socket, _) = cdn.accept().await;
        socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-65535/100000\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n0\r\n\r\n").await.unwrap();
    };
    let (_, result) = tokio::join!(serve, cdn.open(Arc::default()));
    assert!(retry_transport(&result.err().unwrap()));
}

#[tokio::test]
async fn retries_server_error_but_never_appends_a_denial_or_a_full_file_on_resume() {
    for reply in [
        "403 Forbidden\r\nContent-Length: 0\r\n\r\n",
        "200 OK\r\nContent-Length: 8\r\n\r\nabcdefgh",
    ] {
        let cdn = Cdn::new().await;
        let serve = async {
            let (mut socket, _) = cdn.accept().await;
            socket.write_all(b"HTTP/1.1 206 Partial Content\r\nConnection: close\r\nContent-Range: bytes 0-3/8\r\nContent-Length: 4\r\n\r\nabcd").await.unwrap();
            for status in [
                "503 Service Unavailable\r\nContent-Length: 0\r\n\r\n",
                reply,
            ] {
                let (mut socket, headers) = cdn.accept().await;
                assert!(headers.contains("range: bytes=4-7\r\n"));
                socket
                    .write_all(format!("HTTP/1.1 {status}").as_bytes())
                    .await
                    .unwrap();
            }
        };
        let read = async {
            let mut media = cdn.open(Arc::default()).await.unwrap();
            tokio::task::spawn_blocking(move || {
                let mut out = Vec::new();
                assert!(media.read_to_end(&mut out).is_err());
                assert_eq!(out, b"abcd");
            })
            .await
            .unwrap()
        };
        timeout(Duration::from_secs(3), async { tokio::join!(serve, read) })
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn keeps_range_and_agent_on_redirect_and_accepts_a_full_file_at_zero() {
    let cdn = Cdn::new().await;
    let serve = async {
        let (mut socket, initial) = cdn.accept().await;
        socket.write_all(b"HTTP/1.1 302 Found\r\nConnection: close\r\nLocation: /audio?sig=signed%2Bvalue\r\nContent-Length: 0\r\n\r\n").await.unwrap();
        let (mut socket, redirect) = cdn.accept().await;
        assert!(redirect.starts_with("GET /audio?sig=signed%2Bvalue "));
        for headers in [initial, redirect] {
            assert!(headers.contains("range: bytes=0-65535\r\n"));
            assert!(headers.contains("user-agent: fixture\r\n"));
            assert!(!headers.contains("cookie:"));
        }
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nabcde")
            .await
            .unwrap();
    };
    let (_, media) = timeout(Duration::from_secs(3), async {
        tokio::join!(serve, cdn.open(Arc::default()))
    })
    .await
    .unwrap();
    let mut body = Vec::new();
    media.unwrap().read_to_end(&mut body).unwrap();
    assert_eq!(body, b"abcde");
}

#[tokio::test]
async fn cancelling_during_a_stall_stops_before_reconnecting() {
    let cdn = Cdn::new().await;
    let stop = Arc::<AtomicBool>::default();
    let serve = async {
        let (mut socket, _) = cdn.accept().await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n")
            .await
            .unwrap();
        socket.write_all(&[0; 32768]).await.unwrap();
        socket
    };
    let (_socket, media) = tokio::join!(serve, cdn.open(stop.clone()));
    let mut media = media.unwrap();
    let task = tokio::task::spawn_blocking(move || {
        std::io::copy(&mut media, &mut std::io::sink()).unwrap_err()
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    let error = timeout(Duration::from_secs(1), task)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(error.to_string(), "cancelled");
}
