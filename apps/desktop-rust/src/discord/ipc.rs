//! Discord desktop IPC uses two little-endian u32s followed by a UTF-8 JSON frame.
//! Coalesce changes in a watch channel, including while Discord is restarting.
use super::LOGO;
use serde_json::{Value, json};
use std::io::{self, ErrorKind};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::watch,
    time::{Duration, Instant, sleep, sleep_until, timeout},
};

type Status = watch::Sender<&'static str>;
const CLIENT_ID: &str = "1577751786113081463";
const READY: &str = "Discord подключён";
const WAIT: &str = "Ожидание настольного Discord…";
const REJECTED: &str = "Discord отклонил статус";

#[cfg(unix)]
async fn connect() -> Option<tokio::net::UnixStream> {
    use std::path::PathBuf;
    use tokio::net::UnixStream;
    let mut roots = vec![];
    for key in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] {
        if let Some(dir) = std::env::var_os(key).map(PathBuf::from)
            && dir.is_absolute()
            && !roots.contains(&dir)
        {
            roots.push(dir);
        }
    }
    roots.push(PathBuf::from("/tmp"));
    for dir in roots {
        for sub in ["", "app/com.discordapp.Discord", "snap.discord"] {
            for i in 0..10 {
                if let Ok(stream) =
                    UnixStream::connect(dir.join(sub).join(format!("discord-ipc-{i}"))).await
                    && stream
                        .peer_cred()
                        .ok()
                        .is_some_and(|peer| peer.uid() == rustix::process::geteuid().as_raw())
                {
                    return Some(stream);
                }
            }
        }
    }
    None
}

#[cfg(windows)]
async fn connect() -> Option<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    (0..10).find_map(|i| {
        ClientOptions::new()
            .open(format!(r"\\.\pipe\discord-ipc-{i}"))
            .ok()
    })
}

async fn read(r: &mut (impl AsyncRead + Unpin)) -> io::Result<(u32, Value)> {
    let code = r.read_u32_le().await?;
    let len = r.read_u32_le().await? as usize;
    if len > 1024 * 1024 {
        return Err(ErrorKind::InvalidData.into());
    }
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload).await?;
    Ok((code, serde_json::from_slice(&payload)?))
}

async fn write(w: &mut (impl AsyncWrite + Unpin), op: u32, body: &Value) -> io::Result<()> {
    let mut data = vec![0u8; 8];
    serde_json::to_writer(&mut data, body)?;
    let len = (data.len() - 8) as u32;
    data[0..4].copy_from_slice(&op.to_le_bytes());
    data[4..8].copy_from_slice(&len.to_le_bytes());
    timeout(Duration::from_secs(2), w.write_all(&data)).await?
}

fn packet(activity: Value) -> Value {
    json!({"cmd":"SET_ACTIVITY","args":{"pid":std::process::id(),"activity":activity},
        "nonce":uuid::Uuid::new_v4().to_string()})
}

// Older clients can reject buttons or externally hosted artwork. Retry with
// progressively fewer optional fields before giving up on the track details.
fn simplify(body: &mut Value) -> bool {
    let Some(map) = body.as_object_mut() else {
        return false;
    };
    let had_buttons = map.remove("buttons").is_some();
    if map.remove("details_url").is_some() {
        if let Some(assets) = map.get_mut("assets").and_then(Value::as_object_mut) {
            assets.remove("large_url");
        }
        return true;
    }
    if had_buttons {
        return true;
    }
    if map
        .get("assets")
        .is_some_and(|a| a["small_image"].is_string())
    {
        map.insert(
            "assets".into(),
            json!({"large_image":LOGO,"large_text":"MORA"}),
        );
        return true;
    }
    map.remove("assets").is_some()
}

async fn session(
    stream: impl AsyncRead + AsyncWrite + Unpin,
    rx: &mut watch::Receiver<Value>,
    status: &Status,
) -> io::Result<()> {
    let (mut r, mut w) = tokio::io::split(stream);
    let id = std::env::var("MORA_DISCORD_CLIENT_ID")
        .ok()
        .filter(|v| (17..=20).contains(&v.len()) && v.bytes().all(|c| c.is_ascii_digit()));
    write(
        &mut w,
        0,
        &json!({"v":1,"client_id":id.as_deref().unwrap_or(CLIENT_ID)}),
    )
    .await?;
    let (1, reply) = timeout(Duration::from_secs(4), read(&mut r)).await?? else {
        return Err(ErrorKind::ConnectionAborted.into());
    };
    if reply["evt"] != "READY" {
        return Err(ErrorKind::InvalidData.into());
    }
    status.send_replace(crate::i18n::label(READY));
    let mut request = Value::Null;
    let mut changed = true;
    let mut due = Instant::now();
    loop {
        // Keep this future alive across UI updates: read_exact is not cancel-safe.
        let frame = read(&mut r);
        tokio::pin!(frame);
        let (op, body) = loop {
            tokio::select! {
                result = &mut frame => break result?,
                update = rx.changed() => {
                    if update.is_err() {
                        if !request.is_null() {
                            write(&mut w,1,&packet(Value::Null)).await?;
                        }
                        return Ok(());
                    }
                    changed = true;
                    if rx.borrow().is_null() { due = Instant::now(); }
                }
                _ = sleep_until(due), if changed => {
                    let target = rx.borrow_and_update().clone();
                    changed = false;
                    if request.is_null() && target.is_null() { continue; }
                    request = packet(target);
                    write(&mut w,1,&request).await?;
                    due = Instant::now()+Duration::from_millis(1500);
                }
            }
        };
        match op {
            2 => return Err(ErrorKind::ConnectionAborted.into()),
            3 => write(&mut w, 4, &body).await?,
            1 if !request.is_null() && body["nonce"] == request["nonce"] && !changed => {
                if body["evt"] == "ERROR" {
                    if simplify(&mut request["args"]["activity"]) {
                        request["nonce"] = json!(uuid::Uuid::new_v4().to_string());
                        write(&mut w, 1, &request).await?;
                    } else {
                        status.send_replace(crate::i18n::label(REJECTED));
                    }
                } else {
                    status.send_replace(crate::i18n::label(READY));
                }
            }
            _ => {}
        }
    }
}

pub(super) async fn run(mut rx: watch::Receiver<Value>, status: Status) {
    let mut delay = 1;
    while rx.has_changed().is_ok() {
        if let Ok(Some(stream)) = timeout(Duration::from_secs(2), connect()).await {
            if session(stream, &mut rx, &status).await.is_ok() {
                break;
            }
            delay = 1;
        }
        status.send_replace(crate::i18n::label(WAIT));
        let retry = sleep(Duration::from_secs(delay));
        tokio::pin!(retry);
        loop {
            tokio::select! {
                _=&mut retry => break,
                res=rx.changed()=>if res.is_err(){return}
            }
        }
        delay = (delay * 2).min(16);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn handshake_ping_rejected_assets_and_shutdown_clear() {
        let (client, mut server) = tokio::io::duplex(8192);
        let (tx, mut rx) = watch::channel(
            json!({"details":"Test","assets":{"large_image":"cover","small_image":LOGO},"buttons":[{}]}),
        );
        let (status, mut updates) = watch::channel(WAIT);
        let task = tokio::spawn(async move { session(client, &mut rx, &status).await });
        timeout(Duration::from_secs(2), async {
            let (op, body) = read(&mut server).await.unwrap();
            assert_eq!(op, 0);
            assert_eq!(body["v"], 1);
            write(&mut server, 1, &json!({"evt":"READY"}))
                .await
                .unwrap();
            for level in 0..4 {
                let (op, body) = read(&mut server).await.unwrap();
                assert_eq!(op, 1);
                assert_eq!(body["cmd"], "SET_ACTIVITY");
                let a = &body["args"]["activity"];
                assert_eq!(a["details"], "Test");
                assert_eq!(a["buttons"].is_null(), level > 0);
                assert_eq!(a["assets"].is_null(), level == 3);
                if level == 2 {
                    assert_eq!(a["assets"]["large_image"], LOGO);
                }
                write(
                    &mut server,
                    1,
                    &json!({"nonce":body["nonce"],"evt":"ERROR"}),
                )
                .await
                .unwrap();
            }
            updates.wait_for(|s| *s == REJECTED).await.unwrap();
            write(&mut server, 3, &json!({"ping":10})).await.unwrap();
            assert_eq!(read(&mut server).await.unwrap(), (4, json!({"ping":10})));
            drop(tx);
            let (_, body) = read(&mut server).await.unwrap();
            assert_eq!(body["cmd"], "SET_ACTIVITY");
            assert!(body["args"]["activity"].is_null());
            task.await.unwrap().unwrap();
        })
        .await
        .unwrap()
    }
    #[tokio::test]
    async fn oversized_frame_is_rejected_before_body_allocation() {
        let (mut client, mut server) = tokio::io::duplex(16);
        server.write_u32_le(1).await.unwrap();
        server.write_u32_le(u32::MAX).await.unwrap();
        assert_eq!(
            read(&mut client).await.unwrap_err().kind(),
            ErrorKind::InvalidData
        );
    }
}
