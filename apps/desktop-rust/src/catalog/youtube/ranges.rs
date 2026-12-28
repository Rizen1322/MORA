//! Keep one representation for the entire track. Resume at the end of the
//! spool, independent of any seeks performed by the decoder.
use super::*;
use hyper::body::Bytes;
use reqwest::{StatusCode, header::CONTENT_RANGE};
use tokio::time::{Instant, timeout, timeout_at};

const FIRST_PART: u64 = 64 * 1024;
const PART: u64 = 256 * 1024;
const PROGRESS: u64 = 16 * 1024;
const IDLE: Duration = Duration::from_secs(2);

pub(super) enum Transport {
    Tcp(Client),
    Http1,
    Http3,
}

pub(in crate::catalog) struct Ranges {
    transport: Transport,
    kind: Catalog,
    url: Url,
    ua: Option<String>,
    pub(in crate::catalog) total: Option<u64>,
    pub(in crate::catalog) end: u64,
    checkpoint: u64,
    deadline: Instant,
    failures: u8,
}

fn content_range(response: &Response) -> Option<(u64, u64, u64)> {
    let value = response.headers().get(CONTENT_RANGE)?.to_str().ok()?;
    let (interval, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = interval.split_once('-')?;
    Some((start.parse().ok()?, end.parse().ok()?, total.parse().ok()?))
}

fn bounds(
    response: &Response,
    start: u64,
    last: u64,
    known: Option<u64>,
) -> Result<(u64, Option<u64>)> {
    let invalid = crate::i18n::tr("Неверный диапазон аудиоданных", "Invalid audio byte range");
    let size = response.content_length();
    let (end, total) = match response.status() {
        StatusCode::PARTIAL_CONTENT => {
            let (first, end, total) = content_range(response).context(invalid)?;
            ensure!(
                first == start && start <= end && end <= last && end < total,
                invalid
            );
            ensure!(size.is_none_or(|n| n == end - start + 1), invalid);
            (end + 1, Some(total))
        }
        // Some servers ignore Range. Only accept a complete 200 at byte zero.
        StatusCode::OK if start == 0 && !response.headers().contains_key(CONTENT_RANGE) => {
            let total = size.or(known);
            (total.unwrap_or(u64::MAX), total)
        }
        _ => bail!(invalid),
    };
    ensure!(known.is_none() || total == known, invalid);
    ensure!(
        total.is_none_or(|n| (1..=media::LIMIT).contains(&n)),
        invalid
    );
    Ok((end, total))
}

impl Ranges {
    pub(super) async fn open(
        transport: Transport,
        kind: Catalog,
        url: &Url,
        ua: Option<&str>,
        stop: Arc<AtomicBool>,
    ) -> Result<Media> {
        let total = url
            .query_pairs()
            .find(|(k, _)| k == "clen")
            .and_then(|(_, n)| n.parse().ok());
        let mut ranges = Self {
            transport,
            kind,
            url: url.clone(),
            ua: ua.map(str::to_owned),
            total,
            end: 0,
            checkpoint: 0,
            deadline: Instant::now() + IDLE,
            failures: 0,
        };
        let response = ranges.fetch(0).await?;
        Media::ranged(response, ranges, stop).await
    }

    async fn fetch(&mut self, start: u64) -> Result<Response> {
        let size = if start == 0 { FIRST_PART } else { PART };
        let last = (start + size)
            .min(self.total.unwrap_or(u64::MAX))
            .saturating_sub(1);
        let client = match &self.transport {
            Transport::Tcp(client) => client.clone(),
            Transport::Http1 => alternate_client()?,
            Transport::Http3 => http3_client()?,
        };
        let response = super::super::media_with_options(
            &client,
            self.kind,
            self.url.clone(),
            self.ua.as_deref(),
            matches!(self.transport, Transport::Http3),
            Some((start, last)),
        )
        .await?;
        Media::check_audio(&response)?;
        (self.end, self.total) = bounds(&response, start, last, self.total)?;
        // Avoid replaying an already validated redirect for every part.
        self.url = response.url().clone();
        trace(format_args!(
            "{:?} {} offset={start} total={:?}",
            response.version(),
            response.status(),
            self.total
        ));
        Ok(response)
    }

    pub(in crate::catalog) async fn next(
        &mut self,
        response: &mut Option<Response>,
        offset: u64,
    ) -> Result<Option<Bytes>> {
        if self.total == Some(offset) {
            return Ok(None);
        }
        // A trickle of single bytes must not reset the deadline indefinitely.
        if offset >= self.checkpoint + PROGRESS {
            self.checkpoint = offset;
            self.deadline = Instant::now() + IDLE;
            self.failures = 0;
        }
        if offset == self.end {
            *response = None;
        }
        loop {
            if response.is_none() {
                match timeout(IDLE, self.fetch(offset)).await {
                    Ok(Ok(new)) => {
                        *response = Some(new);
                        self.deadline = Instant::now() + IDLE;
                    }
                    Ok(Err(err)) => {
                        trace(format_args!("offset={offset} {}", failure(&err)));
                        if !retry_transport(&err) {
                            return Err(err);
                        }
                    }
                    Err(_) => {}
                }
            }
            if let Some(current) = response {
                match timeout_at(self.deadline, current.chunk()).await {
                    Ok(Ok(Some(bytes))) => {
                        ensure!(
                            offset + bytes.len() as u64 <= self.end,
                            "invalid audio range"
                        );
                        return Ok(Some(bytes));
                    }
                    Ok(Ok(None)) if self.total.is_none() => return Ok(None),
                    _ => {}
                }
            }
            // Cancel the stalled stream before sending its replacement. An
            // HTTP/2 peer can allow only one concurrent stream per connection.
            *response = None;
            self.failures += 1;
            trace(format_args!(
                "interrupted offset={offset} failures={}",
                self.failures
            ));
            ensure!(self.failures <= 2, "audio transfer stalled");
            if self.failures == 2 {
                if let Some(alt) = alternate_cdn_url(&self.url, self.kind) {
                    self.url = alt;
                } else {
                    self.transport = match self.transport {
                        Transport::Http1 => Transport::Tcp(client()?),
                        _ => Transport::Http1,
                    };
                }
            }
        }
    }
}

#[test]
fn rejects_gaps_overlaps_truncation_and_changed_lengths() {
    let reply = |status, range: Option<&str>, size| {
        let mut builder = hyper::Response::builder().status(status);
        if let Some(range) = range {
            builder = builder.header(CONTENT_RANGE, range);
        }
        let response: Response = builder.body(vec![0u8; size]).unwrap().into();
        response
    };
    let part = reply(206, Some("bytes 20-29/70"), 10);
    assert_eq!(bounds(&part, 20, 29, Some(70)).unwrap(), (30, Some(70)));
    for bad in [
        reply(200, None, 70),
        reply(206, None, 10),
        reply(206, Some("bytes 19-28/70"), 10),
        reply(206, Some("bytes 21-29/70"), 9),
        reply(206, Some("bytes 20-31/70"), 12),
        reply(206, Some("bytes 20-29/71"), 10),
        reply(206, Some("bytes 20-29/70"), 5),
        reply(206, Some("bytes 20-29/*"), 10),
    ] {
        assert!(bounds(&bad, 20, 29, Some(70)).is_err());
    }
    let full = reply(200, None, 70);
    assert_eq!(bounds(&full, 0, 29, None).unwrap(), (70, Some(70)));
    assert!(bounds(&full, 0, 29, Some(75)).is_err());
    for range in [
        "bytes 0-9/9",
        "bytes 0-9/134217729",
        "bytes 0-18446744073709551615/70",
    ] {
        assert!(bounds(&reply(206, Some(range), 10), 0, 29, None).is_err());
    }
}
