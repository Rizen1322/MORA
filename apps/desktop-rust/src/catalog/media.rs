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
            "Пустой или слишком большой трек"
        );
        Ok(Self {
            response,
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
        first: Response,
        rest: tokio::sync::mpsc::Receiver<Result<Response>>,
        stop: Arc<AtomicBool>,
    ) -> Result<Self> {
        let mut source = Self::new(first, stop)?;
        source.length = None;
        source.segments = Some(rest);
        Ok(source)
    }
    fn receive(&mut self) -> io::Result<()> {
        let bytes = tokio::runtime::Handle::current().block_on(async {
            loop {
                if self.stop.load(Ordering::Relaxed) {
                    return Err(io::Error::other("cancelled"));
                }
                if let Ok(result) =
                    tokio::time::timeout(Duration::from_millis(250), self.response.chunk()).await
                {
                    return result.map_err(|_| io::Error::other("Источник прервал передачу"));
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
                    self.response =
                        response.map_err(|_| io::Error::other("Не удалось загрузить сегмент"))?;
                    return Ok(());
                }
                self.segments = None;
            }
            if self.received == 0 || self.length.is_some_and(|len| self.received != len) {
                return Err(io::Error::other("Неполный трек"));
            }
            self.length = Some(self.received);
            return Ok(());
        };
        if self.received + bytes.len() as u64 > LIMIT {
            return Err(io::Error::other("Слишком большой трек"));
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
        self.spool.write_all(&bytes)?;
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
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Неверная позиция"))?;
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
