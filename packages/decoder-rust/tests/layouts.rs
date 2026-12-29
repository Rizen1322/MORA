use std::{io::Cursor, path::Path};

// WAVE_FORMAT_EXTENSIBLE with one isolated impulse per speaker.
fn routing(mask: u32) -> String {
    let channels = mask.count_ones() as u16;
    let mut pcm = vec![0u8; 1024 * channels as usize * 2];
    for i in 0..channels as usize {
        pcm[2 * (i * 32 * channels as usize + i) + 1] = 64;
    }
    let mut wav = b"RIFF".to_vec();
    wav.extend((60 + pcm.len() as u32).to_le_bytes());
    wav.extend(b"WAVEfmt \x28\0\0\0\xfe\xff");
    wav.extend(channels.to_le_bytes());
    wav.extend(48000u32.to_le_bytes());
    wav.extend((96000 * u32::from(channels)).to_le_bytes());
    wav.extend((2 * channels).to_le_bytes());
    wav.extend([16, 0, 22, 0, 16, 0]);
    wav.extend(mask.to_le_bytes());
    wav.extend([1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113]);
    wav.extend(b"data");
    wav.extend((pcm.len() as u32).to_le_bytes());
    wav.extend(pcm);
    let mut out = Vec::new();
    mora_decode::decode(
        Box::new(Cursor::new(wav)),
        Path::new("probe.wav"),
        48000,
        2,
        "f32le",
        &mut out,
    )
    .unwrap();
    assert_eq!(out.len(), 1024 * 8);
    out.as_chunks::<{ 32 * 8 }>()
        .0
        .iter()
        .take(channels as usize)
        .map(|frame| {
            let l = f32::from_le_bytes(frame[..4].try_into().unwrap());
            let r = f32::from_le_bytes(frame[4..8].try_into().unwrap());
            match (l > 0., r > 0.) {
                (true, false) => 'L',
                (false, true) => 'R',
                (false, false) => '-',
                (true, true) => {
                    assert_eq!(l, r);
                    'C'
                }
            }
        })
        .collect()
}

#[test]
fn downmix_routes_speakers_by_layout_instead_of_channel_count() {
    assert_eq!(routing(0x70f), "LRC-CLR"); // 6.1
    assert_eq!(routing(0x637), "LRCLRLR"); // 7.0
    assert_eq!(routing(0x63f), "LRC-LRLR"); // 7.1
    assert_eq!(routing(0x503f), "LRC-LRLR"); // 5.1.2
    assert_eq!(routing(0x3f), "LRC-LR"); // 5.1
    assert_eq!(routing(0x107), "LRCC"); // 4.0
    assert_eq!(routing(0x33), "LRLR"); // quad
    assert_eq!(routing(0x07), "LRC"); // 3.0
    assert_eq!(routing(0x0b), "LR-"); // 2.1
}
