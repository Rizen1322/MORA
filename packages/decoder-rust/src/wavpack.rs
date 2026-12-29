use std::io::{Read, Write};
use wavicle::{BlockHeader, StreamInfo};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

// Keep just one block in memory. APEv2 / ID3 tags may follow the audio.
fn block(source: &mut impl Read, buf: &mut Vec<u8>, frame: u64) -> Result<Option<BlockHeader>> {
    loop {
        buf.resize(32, 0);
        if source.read(&mut buf[..1])? == 0 {
            return Ok(None);
        }
        source.read_exact(&mut buf[1..32])?;
        if buf.starts_with(b"APETAGEX") || buf.starts_with(b"TAG") {
            return Ok(None);
        }
        let header = BlockHeader::parse(buf)?;
        buf.resize(header.block_len(), 0);
        source.read_exact(&mut buf[32..])?;
        if header.block_samples == 0 {
            continue;
        }
        if header.block_index != frame
            || !header.flags.initial_block()
            || !header.flags.final_block()
        {
            return Err("non-contiguous or multichannel WavPack stream".into());
        }
        return Ok(Some(header));
    }
}

pub fn probe(mut source: impl Read) -> Result<StreamInfo> {
    let mut buf = Vec::new();
    block(&mut source, &mut buf, 0)?.ok_or("no WavPack audio")?;
    Ok(StreamInfo::scan(&buf)?)
}

pub(super) fn decode(
    mut source: impl Read,
    output: (u32, usize, &str),
    writer: impl Write,
) -> Result<()> {
    let mut buf = Vec::new();
    let mut first = block(&mut source, &mut buf, 0)?;
    let info = StreamInfo::scan(&buf)?;
    let mut frame = 0;
    super::render(
        (
            info.sample_rate,
            super::Channels::Discrete(info.channels.try_into()?),
        ),
        output,
        writer,
        |samples| {
            let header = match first.take() {
                Some(h) => h,
                None if info.total_samples == Some(frame) => return Ok(false),
                None => match block(&mut source, &mut buf, frame)? {
                    Some(h) => h,
                    None if info.total_samples.is_none() => return Ok(false),
                    None => return Err("truncated WavPack stream".into()),
                },
            };
            frame += u64::from(header.block_samples);
            if info.total_samples.is_some_and(|total| total < frame) {
                return Err("invalid WavPack length".into());
            }
            let pcm = wavicle::decode_stream(&buf)?;
            if pcm.sample_rate != info.sample_rate || pcm.channels != info.channels {
                return Err("audio format changed".into());
            }
            samples.clear();
            let scale = 2f32.powi(1 - pcm.bits_per_sample as i32);
            samples.extend(pcm.samples.into_iter().map(|s| {
                let sample = if pcm.is_float {
                    f32::from_bits(s as u32)
                } else {
                    s as f32 * scale
                };
                if sample.is_finite() { sample } else { 0.0 }
            }));
            Ok(true)
        },
    )
}

#[test]
fn lossless_stereo_and_tags_are_handled_block_by_block() {
    let frames: Vec<_> = (0..160000).map(|i| (i * 13 % 4103) - 2048).collect();
    let mut encoded = wavicle::encode_int(
        wavicle::EncodeParams {
            channels: 2,
            sample_rate: 48000,
            bits_per_sample: 16,
        },
        &frames,
    )
    .unwrap();
    assert_eq!(
        probe(encoded.as_slice()).unwrap().total_samples,
        Some(80000)
    );
    let mut output = Vec::new();
    assert!(
        decode(
            &encoded[..encoded.len() - 3],
            (48000, 2, "s16le"),
            &mut output
        )
        .is_err()
    );
    output.clear();
    encoded.extend_from_slice(b"APETAGEX");
    decode(encoded.as_slice(), (48000, 2, "s16le"), &mut output).unwrap();
    assert_eq!(
        output,
        frames
            .iter()
            .flat_map(|&s| (s as i16).to_le_bytes())
            .collect::<Vec<_>>()
    );
    output.clear();
    decode(encoded.as_slice(), (44100, 2, "f32le"), &mut output).unwrap();
    assert_eq!(output.len(), 73500 * 2 * 4);
}

#[test]
fn truncated_blocks_fail_before_audio_is_emitted() {
    for data in [b"wvpk".as_slice(), &[0u8; 32]] {
        let mut output = Vec::new();
        assert!(decode(data, (44100, 2, "f32le"), &mut output).is_err());
        assert!(output.is_empty());
    }
}
