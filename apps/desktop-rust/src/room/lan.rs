//! An explicit local room has one in-memory host. Never serve files, audio,
//! or a general HTTP proxy. There is no listener until the user creates it.
mod state;
use super::*;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Method, Request, Response, StatusCode as Status,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use std::{
    convert::Infallible,
    net::{Ipv4Addr, SocketAddr, UdpSocket},
    sync::{Arc, Mutex},
};
use tokio::{
    net::TcpListener,
    task::{JoinHandle, JoinSet},
    time::timeout,
};

type Shared = Arc<Mutex<state::State>>;

pub(super) struct Server {
    address: String,
    addresses: Vec<String>,
    tasks: Vec<JoinHandle<()>>,
}

impl Drop for Server {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

impl Server {
    pub fn start() -> Result<Self, String> {
        // connect() only asks the OS for the outbound interface. No datagram
        // is sent. Probe standard LAN, Radmin VPN (26.x.x.x), Hamachi (25.x.x.x) and Tailscale (100.64.x.x).
        let mut extras = Vec::new();
        for target in [
            Ipv4Addr::new(192, 0, 2, 1),
            Ipv4Addr::new(26, 0, 0, 1),
            Ipv4Addr::new(25, 0, 0, 1),
            Ipv4Addr::new(100, 64, 0, 1),
        ] {
            if let Ok(route) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
                && route.connect((target, 9)).is_ok()
                && let Ok(SocketAddr::V4(a)) = route.local_addr()
            {
                let ip = *a.ip();
                if !ip.is_loopback() && is_lan_or_vpn(ip) && !extras.contains(&ip) {
                    extras.push(ip);
                }
            }
        }
        Self::listen(38765, extras)
            .map_err(|_| crate::i18n::tr("Порт локальной комнаты занят или недоступен.", "Local room port busy or unavailable.").into())
    }

    fn listen(port: u16, extras: impl IntoIterator<Item = Ipv4Addr>) -> std::io::Result<Self> {
        let state = Shared::default();
        let mut tasks = Vec::new();
        let local_sock = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
        local_sock.set_nonblocking(true)?;
        let mut address = format!("http://{}", local_sock.local_addr()?);
        let mut addresses = Vec::new();
        let mut listeners = Vec::new();
        listeners.push(TcpListener::from_std(local_sock)?);
        for ip in extras {
            if let Ok(sock) = std::net::TcpListener::bind((ip, port))
                && sock.set_nonblocking(true).is_ok()
                && let Ok(addr) = sock.local_addr()
                && let Ok(listener) = TcpListener::from_std(sock)
            {
                let url = format!("http://{addr}");
                if addresses.is_empty() {
                    address = url.clone();
                }
                addresses.push(url);
                listeners.push(listener);
            }
        }
        for listener in listeners {
            tasks.push(tokio::spawn(serve(listener, state.clone())));
        }
        Ok(Self {
            address,
            addresses,
            tasks,
        })
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    pub fn addresses(&self) -> &[String] {
        &self.addresses
    }

    pub fn running(&self) -> bool {
        self.tasks.iter().any(|t| !t.is_finished())
    }
}

async fn serve(listener: TcpListener, state: Shared) {
    let mut connections = JoinSet::new();
    let mut check = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            _ = check.tick() => {
                if state.lock().unwrap().finished(now()) { break; }
            }
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
            result = listener.accept(), if connections.len() < 32 => {
                let Ok((stream, SocketAddr::V4(peer))) = result else {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                };
                let local = peer.ip().is_loopback();
                if !is_lan_or_vpn(*peer.ip()) { continue; }
                let state = state.clone();
                connections.spawn(async move {
                    let service = service_fn(move |request| respond(request, state.clone(), local));
                    let mut http = http1::Builder::new();
                    http.keep_alive(true).max_buf_size(16384);
                    let conn = http.serve_connection(TokioIo::new(stream), service);
                    let _ = timeout(Duration::from_secs(15), conn).await;
                });
            }
        }
    }
}

async fn respond(
    req: Request<Incoming>,
    state: Shared,
    local: bool,
) -> Result<Response<Full<Bytes>>, Infallible> {
    if req.method() == Method::GET
        && let Some(code) = req
            .uri()
            .path()
            .strip_prefix("/join/")
            .filter(|code| valid_code(code))
    {
        let lang = crate::i18n::tr("ru", "en");
        let room = crate::i18n::tr("Комната", "Room");
        let title = crate::i18n::tr("Код комнаты", "Room code");
        let hint = crate::i18n::tr(
            "В MORA откройте «Совместное прослушивание» и выберите локальную сеть. Введите адрес сервера из приглашения и код комнаты.",
            "In MORA, open Listen Together and choose Local network. Enter the server address from the invitation and the room code.",
        );
        let html = format!(
            r#"<!doctype html><html lang="{lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>MORA · {room}</title>
<style>body{{margin:12vh auto;padding:24px;max-width:28rem;background:#111418;color:#fafafa;font:18px/1.5 system-ui}}strong{{font-size:36px;letter-spacing:.1em;color:#cff4cc}}</style>
<h1>MORA</h1><p>{title}</p><strong>{code}</strong><p>{hint}</p></html>"#
        );
        return Ok(Response::builder()
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Cache-Control", "no-store")
            .header(
                "Content-Security-Policy",
                "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
            )
            .body(Full::new(Bytes::from(html)))
            .unwrap());
    }
    let (status, data) = match route(req, state, local).await {
        Ok(v) => (Status::OK, v),
        Err(status) => (status, json!({"error":status.as_u16()})),
    };
    Ok(Response::builder()
        .status(status)
        .header("Content-Type", "application/json")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(Full::new(Bytes::from(data.to_string())))
        .unwrap())
}

async fn route(request: Request<Incoming>, state: Shared, local: bool) -> Result<Value, Status> {
    let (head, body) = request.into_parts();
    if head.headers.contains_key("origin") || head.headers.contains_key("sec-fetch-site") {
        return Err(Status::FORBIDDEN);
    }
    let path = head
        .uri
        .path()
        .strip_prefix("/room/")
        .ok_or(Status::NOT_FOUND)?;
    if head.method == Method::GET
        && let Some(code) = path.strip_suffix("/status")
    {
        return state.lock().unwrap().status(code, now());
    }
    let token = head
        .headers
        .get("x-mora-member")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let (data, verb) = match head.method {
        Method::GET if valid_code(path) && path != "create" => {
            let member = head
                .uri
                .query()
                .and_then(|q| q.strip_prefix("memberId="))
                .unwrap_or_default();
            (json!({"memberId":member}), "")
        }
        Method::POST => {
            if path == "create" && !local {
                return Err(Status::FORBIDDEN);
            }
            if !head
                .headers
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|s| s.split(';').next() == Some("application/json"))
            {
                return Err(Status::UNSUPPORTED_MEDIA_TYPE);
            }
            let bytes = Limited::new(body, 64 * 1024)
                .collect()
                .await
                .map_err(|_| Status::PAYLOAD_TOO_LARGE)?
                .to_bytes();
            let data = serde_json::from_slice::<Value>(&bytes).map_err(|_| Status::BAD_REQUEST)?;
            if !data.is_object() {
                return Err(Status::BAD_REQUEST);
            }
            let verb = if path == "create" {
                "create"
            } else {
                path.split_once('/')
                    .map(|(_, verb)| verb)
                    .filter(|s| !s.is_empty() && *s != "create")
                    .ok_or(Status::NOT_FOUND)?
            };
            (data, verb)
        }
        _ => return Err(Status::METHOD_NOT_ALLOWED),
    };
    let code = path.split('/').next().unwrap_or_default();
    state
        .lock()
        .unwrap()
        .handle(code, verb, &data, token, now())
}

#[cfg(test)]
mod tests;
