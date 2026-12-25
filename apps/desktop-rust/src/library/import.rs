use super::*;
use crate::store;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, io::Cursor, sync::mpsc};

// Keep the cheap path/size/mtime stamp for startup, and share the original
// desktop's recording identity across imports, analyses and reviewed mixes.
pub(super) fn identify(t: &mut Track) {
    let Source::File(path) = &t.source else {
        return;
    };
    let Ok(mut file) = std::fs::File::open(path) else {
        return;
    };
    let mut digest = Sha256::new();
    if std::io::copy(&mut file, &mut digest).is_ok() {
        t.file_stamp = Some(std::mem::replace(
            &mut t.hash,
            format!("{:x}", digest.finalize()),
        ));
    }
}

pub(super) fn embedded_cover(dir: &Path, tag: &lofty::tag::Tag) -> Option<String> {
    let bytes = tag
        .get_picture_type(lofty::picture::PictureType::CoverFront)
        .or_else(|| tag.pictures().first())?
        .data();
    let format = cover_format(bytes)?;
    let dir = dir.join("native-covers");
    let path = dir.join(format!(
        "{:x}.{}",
        Sha256::digest(bytes),
        format.extensions_str()[0]
    ));
    if !path.is_file() {
        std::fs::create_dir_all(dir).ok()?;
        std::fs::write(&path, bytes).ok()?;
    }
    Some(format!("file://{}", path.display()))
}

pub fn cover_format(bytes: &[u8]) -> Option<image::ImageFormat> {
    if bytes.len() > 8 * 1024 * 1024 {
        return None;
    }
    let format = image::guess_format(bytes).ok()?;
    if !matches!(format, image::ImageFormat::Png | image::ImageFormat::Jpeg) {
        return None;
    }
    let (w, h) = image::ImageReader::with_format(Cursor::new(bytes), format)
        .into_dimensions()
        .ok()?;
    (u64::from(w) * u64::from(h) <= 16_000_000).then_some(format)
}

pub struct Import {
    pub at: i64,
    pub temporary: bool,
    pub count: usize,
    rx: mpsc::Receiver<Track>,
}

impl Import {
    pub fn start(paths: Vec<PathBuf>, data: Option<PathBuf>, library: &[Track]) -> Self {
        let (tx, rx) = mpsc::sync_channel(64);
        let mut recordings: HashSet<_> = library
            .iter()
            .filter(|t| t.available && matches!(t.source, Source::File(_)))
            .map(|t| t.hash.clone())
            .collect();
        let mut seen: HashSet<_> = library
            .iter()
            .filter_map(|t| match &t.source {
                Source::File(p) => Some(p.clone()),
                _ => None,
            })
            .collect();
        std::thread::spawn(move || {
            seen = seen
                .into_iter()
                .map(|p| p.canonicalize().unwrap_or(p))
                .collect();
            for path in paths {
                for entry in walkdir::WalkDir::new(path)
                    .sort_by_file_name()
                    .into_iter()
                    .flatten()
                {
                    if !entry.file_type().is_file() {
                        continue;
                    }
                    let path = entry.into_path();
                    let path = path.canonicalize().unwrap_or(path);
                    if !seen.insert(path.clone()) {
                        continue;
                    }
                    let Some(mut track) = file(path, data.as_deref(), None) else {
                        continue;
                    };
                    identify(&mut track);
                    if recordings.insert(track.hash.clone()) && tx.send(track).is_err() {
                        return;
                    }
                }
            }
        });
        Self {
            at: store::now(),
            temporary: false,
            count: 0,
            rx,
        }
    }
    pub fn poll(&mut self) -> (Vec<Track>, bool) {
        let mut batch = Vec::new();
        while batch.len() < 32 {
            match self.rx.try_recv() {
                Ok(t) => batch.push(t),
                Err(mpsc::TryRecvError::Disconnected) => return (batch, true),
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
        (batch, false)
    }
}

#[test]
fn nested_import_keeps_album_order_skips_duplicates_and_refreshes_changed_files() {
    let dir = tempfile::tempdir().unwrap();
    let album = dir.path().join("album");
    std::fs::create_dir(&album).unwrap();
    for (f, data) in [
        ("02.wav", 2),
        ("01.wav", 1),
        ("copy.wav", 1),
        ("notes.txt", 3),
    ] {
        std::fs::write(album.join(f), [data]).unwrap();
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.path(), album.join("loop")).unwrap();
    let store = store::Store::open(Some(dir.path().into())).unwrap();
    let job = Import::start(
        vec![dir.path().into(), album.clone()],
        store.dir.clone(),
        &[],
    );
    let tracks: Vec<_> = job.rx.into_iter().collect();
    assert_eq!(tracks.len(), 2);
    assert_eq!(tracks[0].title, "01");
    assert_eq!(tracks[0].hash, format!("{:x}", Sha256::digest([1])));
    store.remember_files(&tracks, job.at).unwrap();
    let saved = store.tracks().unwrap();
    assert_eq!(saved[1].title, "02");
    assert_eq!(saved[0].hash, tracks[0].hash);
    std::fs::write(album.join("01.wav"), [0, 1]).unwrap();
    assert_ne!(store.tracks().unwrap()[0].hash, tracks[0].hash);
}
