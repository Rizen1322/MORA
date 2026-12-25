#[cfg(windows)]
use std::io::Write;
use mora_decode::codecs;
use std::{
    env,
    fs::File,
    io::{self, BufWriter, Cursor, Read, Seek, SeekFrom},
    path::Path,
};
use symphonia::core::{
    codecs::audio::AudioDecoderOptions,
    formats::{FormatOptions, TrackType, probe::Hint},
    io::{MediaSource, MediaSourceStream},
    meta::MetadataOptions,
};

struct StdinSource {
    prefix: Cursor<Vec<u8>>,
}
impl Read for StdinSource {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        let n = self.prefix.read(b)?;
        if n > 0 { Ok(n) } else { io::stdin().read(b) }
    }
}

fn stream_prefix() -> io::Result<(Vec<u8>, bool)> {
    let mut prefix = Vec::new();
    let mut stdin = io::stdin().lock();
    loop {
        if prefix.len() >= 4 {
            let ogg = prefix.starts_with(b"OggS");
            let webm = prefix.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]);
            if ogg || webm {
                if let Some(pos) = prefix.windows(8).position(|w| w == b"OpusHead") {
                    if prefix.len() > pos + 9 {
                        return Ok((prefix.clone(), (1..=2).contains(&prefix[pos + 9])));
                    }
                }
                if prefix.windows(6).any(|w| w == b"vorbis") {
                    return Ok((prefix, false));
                }
            } else if prefix.starts_with(b"ID3") {
                if prefix.len() >= 10 {
                    if prefix[6..10].iter().any(|b| b & 0x80 != 0) {
                        return Ok((prefix, false));
                    }
                    let size = prefix[6..10]
                        .iter()
                        .fold(0usize, |n, b| (n << 7) | *b as usize);
                    let offset = 10 + size + if prefix[5] & 0x10 != 0 { 10 } else { 0 };
                    if offset + 2 > 8192 {
                        return Ok((prefix, false));
                    }
                    if prefix.len() >= offset + 2 {
                        let native = prefix[offset] == 0xff
                            && prefix[offset + 1] & 0xe0 == 0xe0
                            && prefix[offset + 1] & 0x06 == 0x02;
                        return Ok((prefix, native));
                    }
                }
            } else if prefix[0] == 0xff && prefix[1] & 0xe0 == 0xe0 && prefix[1] & 0x06 == 0x02 {
                return Ok((prefix, true));
            } else {
                return Ok((prefix, false));
            }
        }
        if prefix.len() >= 8192 {
            return Ok((prefix, false));
        }
        let mut block = [0; 1024];
        let n = stdin.read(&mut block)?;
        if n == 0 {
            return Ok((prefix, false));
        }
        prefix.extend_from_slice(&block[..n]);
    }
}

#[cfg(windows)]
fn fallback_stream(
    ffmpeg: &str,
    prefix: Vec<u8>,
    rate: &str,
    channels: &str,
    format: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::{
        ffi::c_void,
        os::windows::{io::AsRawHandle, process::CommandExt},
        process::{Command, Stdio},
    };
    #[repr(C)]
    struct Basic {
        process_time: i64,
        job_time: i64,
        flags: u32,
        min_working: usize,
        max_working: usize,
        active_limit: u32,
        affinity: usize,
        priority: u32,
        scheduling: u32,
    }
    #[repr(C)]
    struct Extended {
        basic: Basic,
        io: [u64; 6],
        process_memory: usize,
        job_memory: usize,
        peak_process: usize,
        peak_job: usize,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            class: u32,
            info: *const c_void,
            length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    struct Job(*mut c_void);
    impl Drop for Job {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
    let job = Job(unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) });
    if job.0.is_null() {
        return Err(io::Error::last_os_error().into());
    }
    let mut info: Extended = unsafe { std::mem::zeroed() };
    info.basic.flags = 0x2000;
    if unsafe {
        SetInformationJobObject(
            job.0,
            9,
            &info as *const _ as *const c_void,
            std::mem::size_of::<Extended>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    let mut child = Command::new(ffmpeg)
        .args([
            "-v",
            "error",
            "-nostdin",
            "-probesize",
            "65536",
            "-analyzeduration",
            "500000",
            "-i",
            "pipe:0",
            "-vn",
            "-sn",
            "-dn",
            "-ac",
            channels,
            "-ar",
            rate,
            "-f",
            format,
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .creation_flags(0x08000000)
        .spawn()?;
    if unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle() as *mut c_void) } == 0 {
        let _ = child.kill();
        let _ = child.wait();
        return Err(io::Error::last_os_error().into());
    }
    let mut input = child.stdin.take().ok_or("missing ffmpeg stdin")?;
    std::thread::spawn(move || {
        let _ = input
            .write_all(&prefix)
            .and_then(|_| io::copy(&mut io::stdin().lock(), &mut input).map(|_| ()));
    });
    let status = child.wait()?;
    if !status.success() {
        return Err(format!("ffmpeg exited with {status}").into());
    }
    Ok(())
}
impl Seek for StdinSource {
    fn seek(&mut self, _: SeekFrom) -> io::Result<u64> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "stdin is not seekable",
        ))
    }
}
impl MediaSource for StdinSource {
    fn is_seekable(&self) -> bool {
        false
    }
    fn byte_len(&self) -> Option<u64> {
        None
    }
}

fn probe(path: &str) -> Result<(), Box<dyn std::error::Error>> {
    let file = File::open(path)?;
    let size = file.metadata()?.len();
    let mut hint = Hint::new();
    if let Some(ext) = Path::new(path).extension().and_then(|e| e.to_str()) {
        if ext.eq_ignore_ascii_case("wv") {
            let info = mora_decode::wavpack::probe(file)?;
            let duration = info.total_samples.unwrap_or(0) as f64 / info.sample_rate as f64;
            let bitrate = (duration > 0.0).then(|| (size as f64 * 8.0 / duration).round() as u64);
            println!("{}", serde_json::json!({"duration":duration,"codec":"wavpack","sampleRate":info.sample_rate,"channels":info.channels,"bitrate":bitrate,"hasAudio":true,"container":"wv"}));
            return Ok(());
        }
        hint.with_extension(ext);
    }
    let format = symphonia::default::get_probe().probe(
        &hint,
        MediaSourceStream::new(Box::new(file), Default::default()),
        FormatOptions::default(),
        MetadataOptions::default(),
    )?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or("no audio track")?;
    let params = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or("missing audio parameters")?;
    codecs().make_audio_decoder(params, &AudioDecoderOptions::default())?;
    let duration = track
        .time_base
        .zip(track.duration)
        .and_then(|(base, duration)| base.calc_duration(duration))
        .map(|d| d.as_secs_f64())
        .or_else(|| {
            track
                .num_frames
                .zip(params.sample_rate)
                .map(|(frames, rate)| frames as f64 / rate as f64)
        })
        .or_else(|| {
            format
                .media_info()
                .time_base
                .zip(format.media_info().duration)
                .and_then(|(base, duration)| base.calc_duration(duration))
                .map(|d| d.as_secs_f64())
        })
        .unwrap_or(0.0);
    let codec = codecs()
        .get_audio_decoder(params.codec)
        .map(|c| c.codec.info.short_name);
    let bitrate = if duration > 0.0 {
        Some((size as f64 * 8.0 / duration).round() as u64)
    } else {
        None
    };
    println!(
        "{}",
        serde_json::json!({"duration": duration, "codec": codec, "sampleRate": params.sample_rate, "channels": params.channels.as_ref().map(|c| c.count()), "bitrate": bitrate, "hasAudio": true, "container": format.format_info().short_name})
    );
    Ok(())
}
fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args: Vec<String> = env::args().collect();
    if args.len() == 3 && args[1] == "probe" {
        return probe(&args[2]);
    }
    let mut prefix = Vec::new();
    if args.len() == 6 && args[1] == "stream" {
        let (head, native) = stream_prefix()?;
        if !native {
            #[cfg(windows)]
            return fallback_stream(&args[2], head, &args[3], &args[4], &args[5]);
            #[cfg(not(windows))]
            return Err("stream fallback requires Windows".into());
        }
        prefix = head;
        args = vec![
            args[0].clone(),
            "-".into(),
            args[3].clone(),
            args[4].clone(),
            args[5].clone(),
        ];
    }
    if args.len() != 5 {
        return Err("usage: mora-decode FILE|- RATE CHANNELS FORMAT".into());
    }
    let rate: u32 = args[2].parse()?;
    let channels: usize = args[3].parse()?;
    let output_format = args[4].as_str();
    let source: Box<dyn MediaSource> = if args[1] == "-" {
        Box::new(StdinSource {
            prefix: Cursor::new(prefix),
        })
    } else {
        Box::new(File::open(&args[1])?)
    };
    mora_decode::decode(source, Path::new(&args[1]), rate, channels, output_format,
        BufWriter::with_capacity(65536, io::stdout().lock()))
}

fn main() {
    if let Err(e) = run() {
        eprintln!("mora-decode: {e}");
        std::process::exit(1);
    }
}
