use audioadapter_buffers::direct::InterleavedSlice;
pub mod wavpack;
use rubato::{Fft, FixedSync, Indexing, Resampler};
use std::{
    io::{self, Write},
    path::Path,
};
pub use symphonia::core::io::MediaSource;
use symphonia::core::{
    codecs::{audio::AudioDecoderOptions, registry::CodecRegistry},
    formats::{FormatOptions, TrackType, probe::Hint},
    io::MediaSourceStream,
    meta::MetadataOptions,
};

pub fn codecs() -> CodecRegistry {
    let mut codecs = CodecRegistry::new();
    symphonia::default::register_enabled_codecs(&mut codecs);
    codecs.register_audio_decoder::<symphonia_adapter_libopus::OpusDecoder>();
    codecs
}

fn write_samples(out: &mut impl Write, samples: &[f32], format: &str) -> io::Result<()> {
    if format == "f32le" {
        #[cfg(target_endian = "little")]
        if samples.iter().all(|s| s.is_finite()) {
            return out.write_all(bytemuck::cast_slice(samples));
        }
        let mut bytes = Vec::with_capacity(samples.len() * 4);
        for &s in samples {
            let s = if s.is_finite() { s } else { 0.0 };
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        return out.write_all(&bytes);
    }
    let mut bytes = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        let s = if s.is_finite() { s } else { 0.0 };
        bytes.extend_from_slice(
            &((s * 32768.0).round().clamp(-32768.0, 32767.0) as i16).to_le_bytes(),
        );
    }
    out.write_all(&bytes)
}
/// Decode to an interleaved PCM writer. Used by the CLI and the native desktop.
pub fn decode(
    source: Box<dyn MediaSource>,
    name: &Path,
    rate: u32,
    channels: usize,
    output_format: &str,
    writer: impl Write,
) -> Result<(), Box<dyn std::error::Error>> {
    if !(8000..=192000).contains(&rate)
        || !(1..=2).contains(&channels)
        || !matches!(output_format, "f32le" | "s16le")
    {
        return Err("invalid output format".into());
    }
    let mut hint = Hint::new();
    if let Some(ext) = name.extension().and_then(|e| e.to_str()) {
        if ext.eq_ignore_ascii_case("wv") {
            return wavpack::decode(source, (rate, channels, output_format), writer);
        }
        hint.with_extension(ext);
    }
    let mut format = symphonia::default::get_probe().probe(
        &hint,
        MediaSourceStream::new(source, Default::default()),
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
    let input_rate = params.sample_rate.ok_or("missing sample rate")?;
    let input_channels = params.channels.as_ref().ok_or("missing channels")?.count();
    let mut decoder = codecs().make_audio_decoder(params, &AudioDecoderOptions::default())?;
    let track_id = track.id;
    render(
        (input_rate, input_channels),
        (rate, channels, output_format),
        writer,
        |samples| {
            while let Some(packet) = format.next_packet()? {
                if packet.track_id != track_id {
                    continue;
                }
                let audio = match decoder.decode(&packet) {
                    Ok(audio) => audio,
                    Err(symphonia::core::errors::Error::DecodeError(_)) => continue,
                    Err(symphonia::core::errors::Error::ResetRequired) => {
                        decoder.reset();
                        continue;
                    }
                    Err(err) => return Err(err.into()),
                };
                if audio.spec().rate() != input_rate
                    || audio.spec().channels().count() != input_channels
                {
                    return Err("audio format changed".into());
                }
                samples.resize(audio.samples_interleaved(), 0.0);
                audio.copy_to_slice_interleaved(&mut *samples);
                for s in samples.iter_mut() {
                    if !s.is_finite() {
                        *s = 0.0;
                    }
                }
                return Ok(true);
            }
            Ok(false)
        },
    )
}

fn downmix_stereo(frame: &[f32]) -> [f32; 2] {
    const K: f32 = std::f32::consts::FRAC_1_SQRT_2;
    match frame.len() {
        0 => [0.0, 0.0],
        1 => [frame[0] * K, frame[0] * K],
        2 => [frame[0], frame[1]],
        3 => {
            let c = frame[2] * K;
            let scale = 1.0 / (1.0 + K);
            [(frame[0] + c) * scale, (frame[1] + c) * scale]
        }
        4 => {
            let scale = 1.0 / (1.0 + K);
            [
                (frame[0] + frame[2] * K) * scale,
                (frame[1] + frame[3] * K) * scale,
            ]
        }
        5 => {
            let c = frame[2] * K;
            let scale = 1.0 / (1.0 + K + K);
            [
                (frame[0] + c + frame[3] * K) * scale,
                (frame[1] + c + frame[4] * K) * scale,
            ]
        }
        6 | 7 => {
            let c = frame[2] * K;
            let scale = 1.0 / (1.0 + K + K);
            [
                (frame[0] + c + frame[4] * K) * scale,
                (frame[1] + c + frame[5] * K) * scale,
            ]
        }
        _ => {
            let c = frame[2] * K;
            let scale = 1.0 / (1.0 + 3.0 * K);
            [
                (frame[0] + c + (frame[4] + frame[6]) * K) * scale,
                (frame[1] + c + (frame[5] + frame[7]) * K) * scale,
            ]
        }
    }
}

fn render(
    (input_rate, input_channels): (u32, usize),
    (rate, channels, output_format): (u32, usize, &str),
    mut writer: impl Write,
    mut next_packet: impl FnMut(&mut Vec<f32>) -> Result<bool, Box<dyn std::error::Error>>,
) -> Result<(), Box<dyn std::error::Error>> {
    if !(8000..=192000).contains(&input_rate) {
        return Err("unsupported sample rate".into());
    }
    if input_channels == 0 {
        return Err("unsupported channel count".into());
    }
    let mut samples = Vec::<f32>::new();
    let mut queue = Vec::<f32>::new();
    let mut resampler = if input_rate != rate {
        Some(Fft::<f32>::new(
            input_rate as usize,
            rate as usize,
            1024,
            channels,
            FixedSync::Input,
        )?)
    } else {
        None
    };
    let mut skip = resampler.as_ref().map_or(0, |r| r.output_delay());
    let mut frames_in: u64 = 0;
    let mut frames_out: u64 = 0;
    let mut started = false;
    while next_packet(&mut samples)? {
        frames_in += (samples.len() / input_channels) as u64;
        if input_channels == channels {
            queue.extend_from_slice(&samples);
        } else if input_channels == 1 {
            for &s in &samples {
                queue.extend_from_slice(&[
                    s * std::f32::consts::FRAC_1_SQRT_2,
                    s * std::f32::consts::FRAC_1_SQRT_2,
                ]);
            }
        } else if input_channels == 2 {
            for s in samples.chunks_exact(2) {
                queue.push(
                    (s[0] + s[1])
                        * if output_format == "s16le" {
                            0.5
                        } else {
                            std::f32::consts::FRAC_1_SQRT_2
                        },
                );
            }
        } else {
            for frame in samples.chunks_exact(input_channels) {
                let [l, r] = downmix_stereo(frame);
                if channels == 2 {
                    queue.extend_from_slice(&[l, r]);
                } else {
                    queue.push(
                        (l + r)
                            * if output_format == "s16le" {
                                0.5
                            } else {
                                std::f32::consts::FRAC_1_SQRT_2
                            },
                    );
                }
            }
        }
        if let Some(r) = resampler.as_mut() {
            let n = r.input_frames_next();
            while queue.len() >= n * channels {
                let input = InterleavedSlice::new(&queue[..n * channels], channels, n)?;
                let output = r.process(&input, None)?;
                let data = output.take_data();
                let start = skip.min(data.len() / channels);
                skip -= start;
                write_samples(&mut writer, &data[start * channels..], output_format)?;
                frames_out += (data.len() / channels - start) as u64;
                queue.drain(..n * channels);
            }
        } else {
            write_samples(&mut writer, &queue, output_format)?;
            queue.clear();
        }
        if !started && (frames_out > 0 || (resampler.is_none() && !samples.is_empty())) {
            writer.flush()?;
            started = true;
        }
    }
    if let Some(r) = resampler.as_mut() {
        let wanted = (frames_in * rate as u64).div_ceil(input_rate as u64);
        while frames_out < wanted {
            let n = r.input_frames_next();
            let valid = (queue.len() / channels).min(n);
            queue.resize(n * channels, 0.0);
            let input = InterleavedSlice::new(&queue[..n * channels], channels, n)?;
            let output = r.process(
                &input,
                Some(&Indexing {
                    partial_len: Some(valid),
                    ..Default::default()
                }),
            )?;
            let data = output.take_data();
            let start = skip.min(data.len() / channels);
            skip -= start;
            let count = ((wanted - frames_out) as usize).min(data.len() / channels - start);
            write_samples(
                &mut writer,
                &data[start * channels..(start + count) * channels],
                output_format,
            )?;
            frames_out += count as u64;
            queue.clear();
        }
    }
    writer.flush()?;
    Ok(())
}
