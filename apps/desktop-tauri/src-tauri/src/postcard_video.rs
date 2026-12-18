use base64::{engine::general_purpose::STANDARD, Engine};
use std::{fs, path::Path, process::Command, os::windows::process::CommandExt};

const FRAME_BYTES: usize = 864 * 1080 * 4;
const MAX_PCM: usize = 44100 * 15 * 4;

fn decode(data: &str, prefix: &str, max: usize) -> Result<Vec<u8>, String> {
    let encoded = data.strip_prefix(prefix).ok_or("Неверный формат данных открытки")?;
    if encoded.len() > max.div_ceil(3) * 4 { return Err("Слишком большой фрагмент".into()); }
    STANDARD.decode(encoded).map_err(|_| "Повреждённые данные открытки".into())
}

pub fn save(resources: &Path, profile: &Path, path: &Path, picture: &str, audio: &str) -> Result<(), String> {
    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("mp4")) {
        return Err("Выберите файл с расширением .mp4".into());
    }
    let frame = decode(picture, "data:application/octet-stream;base64,", FRAME_BYTES)?;
    let wav = decode(audio, "data:audio/wav;base64,", MAX_PCM + 44)?;
    if frame.len() != FRAME_BYTES || wav.len() <= 44 || wav.len() > MAX_PCM + 44 ||
        wav.len() % 4 != 0 || !wav.starts_with(b"RIFF") || &wav[8..12] != b"WAVE" {
        return Err("Некорректный кадр или звук открытки".into());
    }
    let dir = profile.join(format!("postcard-{}", super::random_hex()?));
    fs::create_dir(&dir).map_err(|e| format!("Не удалось создать папку открытки в профиле MORA: {e}"))?;
    let image = dir.join("cover.rgba");
    let sound = dir.join("audio.pcm");
    let output = dir.join("card.mp4");
    let result = (|| -> Result<(), String> {
        fs::write(&image, frame).map_err(|e| format!("Не удалось записать кадр: {e}"))?;
        fs::write(&sound, &wav[44..]).map_err(|e| format!("Не удалось записать фрагмент: {e}"))?;
        // Only fixed-format raw samples and one raster frame reach the bundled encoder.
        let status = Command::new(resources.join("ffmpeg/ffmpeg.exe"))
            .args(["-nostdin", "-v", "error", "-f", "rawvideo", "-pixel_format", "rgba",
                "-video_size", "864x1080", "-framerate", "12", "-i"]).arg(&image)
            .args(["-f", "s16le", "-ar", "44100", "-ac", "2", "-i"]).arg(&sound)
            .args(["-vf", "format=yuv420p,loop=loop=-1:size=1:start=0", "-t", "15", "-shortest", "-threads", "1",
                "-c:v", "libopenh264", "-pix_fmt", "yuv420p", "-b:v", "2M",
                "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]).arg(&output)
            .creation_flags(0x08000000).output().map_err(|e| format!("Не удалось запустить FFmpeg: {e}"))?;
        if !status.status.success() { return Err("Не удалось создать видео MP4".into()); }
        fs::copy(&output, path).map_err(|e| format!("Не удалось сохранить видео: {e}"))?;
        Ok(())
    })();
    for file in [image, sound, output] { let _ = fs::remove_file(file); }
    let _ = fs::remove_dir(dir);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_invalid_media_before_launching_encoder() {
        let root = Path::new(".");
        assert!(save(root, root, Path::new("card.html"), "", "").is_err());
        assert!(save(root, root, Path::new("card.mp4"), "data:application/octet-stream;base64,AAAA", "data:audio/wav;base64,AAAA").is_err());
        assert!(decode("data:audio/wav;base64,AAAAAAA=", "data:audio/wav;base64,", 3).is_err());
    }
}
