//! Seekable source for Symphonia. The blocking decoder pulls the network
//! stream on demand. A temporary file makes already-read bytes seekable.
use super::*;
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
const LIMIT: u64 = 128 * 1024 * 1024;

pub struct Media {
    response: Response,
    prefix: Vec<u8>,
    segments: Option<tokio::sync::mpsc::Receiver<Result<Response>>>,
    spool: File,
    length: Option<u64>,
    received: u64,
    head: [u8; 8],
    head_len: usize,
    mp4: bool,
    position: u64,
    stop: Arc<AtomicBool>,
}
impl Media {
    pub fn new(response: Response, stop: Arc<AtomicBool>) -> Result<Self> {
        let length = response.content_length();
        ensure!(
            length.is_none_or(|n| n > 0 && n <= LIMIT),
            "{}",
            crate::i18n::tr(
                "Пустой или слишком большой трек",
                "Track is empty or too large"
            )
        );
        Ok(Self {
            response,
            prefix: Vec::new(),
            segments: None,
            spool: tempfile::tempfile()?,
            length,
            received: 0,
            head: [0; 8],
            head_len: 0,
            mp4: false,
            position: 0,
            stop,
        })
    }
    pub fn segmented(
        init: Vec<u8>,
        first: Response,
        rest: tokio::sync::mpsc::Receiver<Result<Response>>,
        stop: Arc<AtomicBool>,
    ) -> Result<Self> {
        let mut source = Self::new(first, stop)?;
        source.prefix = init;
        source.length = None;
        source.segments = Some(rest);
        Ok(source)
    }
    // A CDN can send 200 and then stall. Verify body progress before committing
    // to this URL so the resolver can still try a different stream.
    pub(crate) async fn prime(mut self) -> Result<Self> {
        let content_type = self
            .response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        ensure!(
            !content_type.starts_with("text/") && !content_type.contains("json"),
            crate::i18n::tr("Источник не вернул аудио", "Source did not return audio")
        );
        // An fMP4 initialization segment alone contains no playable audio.
        let init_len = self.prefix.len();
        while self.prefix.len() < init_len + 1024 {
            let Some(bytes) = self.response.chunk().await.map_err(|e| e.without_url())? else {
                ensure!(
                    self.prefix.len() > init_len,
                    crate::i18n::tr("Пустой аудиопоток", "Empty audio stream")
                );
                break;
            };
            self.prefix.extend_from_slice(&bytes);
        }
        Ok(self)
    }

    fn receive(&mut self) -> io::Result<()> {
        if !self.prefix.is_empty() {
            let bytes = std::mem::take(&mut self.prefix);
            return self.append(&bytes);
        }
        let bytes = tokio::runtime::Handle::current().block_on(async {
            let chunk = self.response.chunk();
            tokio::pin!(chunk);
            let mut ticker = tokio::time::interval(Duration::from_millis(250));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                if self.stop.load(Ordering::Relaxed) {
                    return Err(io::Error::other("cancelled"));
                }
                tokio::select! {
                    biased;
                    result = &mut chunk => {
                        return result.map_err(|_| {
                            io::Error::other(crate::i18n::tr(
                                "Источник прервал передачу",
                                "Source interrupted the transfer",
                            ))
                        });
                    }
                    _ = ticker.tick() => {}
                }
            }
        })?;
        let Some(bytes) = bytes else {
            if let Some(rx) = &mut self.segments {
                let part = tokio::runtime::Handle::current().block_on(async {
                    loop {
                        if self.stop.load(Ordering::Relaxed) {
                            return Err(io::Error::other("cancelled"));
                        }
                        if let Ok(result) =
                            tokio::time::timeout(Duration::from_millis(250), rx.recv()).await
                        {
                            return Ok(result);
                        }
                    }
                })?;
                if let Some(response) = part {
                    self.response = response.map_err(|_| {
                        io::Error::other(crate::i18n::tr(
                            "Не удалось загрузить сегмент",
                            "Could not load segment",
                        ))
                    })?;
                    return Ok(());
                }
                self.segments = None;
            }
            if self.received == 0 || self.length.is_some_and(|len| self.received != len) {
                return Err(io::Error::other(crate::i18n::tr(
                    "Неполный трек",
                    "Incomplete track",
                )));
            }
            self.length = Some(self.received);
            return Ok(());
        };
        self.append(&bytes)
    }

    fn append(&mut self, bytes: &[u8]) -> io::Result<()> {
        if self.received + bytes.len() as u64 > LIMIT {
            return Err(io::Error::other(crate::i18n::tr(
                "Слишком большой трек",
                "Track too large",
            )));
        }
        if self.head_len < 8 {
            let take = bytes.len().min(8 - self.head_len);
            self.head[self.head_len..self.head_len + take].copy_from_slice(&bytes[..take]);
            self.head_len += take;
            if self.head_len == 8 {
                self.mp4 = &self.head[4..8] == b"ftyp";
            }
        }
        self.spool.seek(SeekFrom::End(0))?;
        self.spool.write_all(bytes)?;
        self.received += bytes.len() as u64;
        Ok(())
    }
}
impl Read for Media {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        while self.position >= self.received {
            if self.length.is_some_and(|len| self.position >= len) {
                return Ok(0);
            }
            self.receive()?;
        }
        self.spool.seek(SeekFrom::Start(self.position))?;
        let n = self.spool.read(buf)?;
        self.position += n as u64;
        Ok(n)
    }
}
impl Seek for Media {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        self.position = match from {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::Current(offset) => self.position.checked_add_signed(offset),
            SeekFrom::End(offset) => {
                while self.length.is_none() {
                    self.receive()?;
                }
                self.length.unwrap().checked_add_signed(offset)
            }
        }
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                crate::i18n::tr("Неверная позиция", "Invalid position"),
            )
        })?;
        Ok(self.position)
    }
}
impl mora_decode::MediaSource for Media {
    fn is_seekable(&self) -> bool {
        // Skip footer probes until the container is known. Non-faststart
        // MP4 may need the index at the end before decoding can begin.
        (self.mp4 && self.length.is_some()) || self.length == Some(self.received)
    }
    fn byte_len(&self) -> Option<u64> {
        self.length
    }
}

#[tokio::test]
async fn a_success_status_without_body_bytes_is_not_a_ready_stream() {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        socket.read(&mut [0u8; 1024]).await.unwrap();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8192\r\n\r\n")
            .await
            .unwrap();
        std::future::pending::<()>().await;
    });
    let client = Client::builder().no_proxy().build().unwrap();
    let response = client.get(format!("http://{addr}/")).send().await.unwrap();
    let media = Media::new(response, Arc::default()).unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(100), media.prime())
            .await
            .is_err()
    );
    server.abort();
}

#[tokio::test]
async fn priming_preserves_the_body_and_rejects_error_pages() {
    let bytes = vec![3; 4096];
    let response = hyper::Response::builder()
        .header("Content-Length", bytes.len())
        .body(bytes.clone())
        .unwrap()
        .into();
    let mut media = Media::new(response, Arc::default())
        .unwrap()
        .prime()
        .await
        .unwrap();
    let mut decoded = Vec::new();
    media.read_to_end(&mut decoded).unwrap();
    assert_eq!(decoded, bytes);
    let response = hyper::Response::builder()
        .header("Content-Type", "text/html")
        .body(b"error".to_vec())
        .unwrap()
        .into();
    assert!(
        Media::new(response, Arc::default())
            .unwrap()
            .prime()
            .await
            .is_err()
    );
}

#[tokio::test]
async fn hls_init_only_cannot_win_a_stream_race() {
    let init = vec![1; 1400];
    for bytes in [vec![], vec![2; 300]] {
        let (_, rx) = tokio::sync::mpsc::channel(1);
        let first = hyper::Response::new(bytes.clone()).into();
        let result = async {
            Media::segmented(init.clone(), first, rx, Arc::default())?.prime().await
        }.await;
        if bytes.is_empty() {
            assert!(result.is_err());
        } else {
            assert_eq!(result.unwrap().prefix, [init.clone(), bytes].concat());
        }
    }
}
