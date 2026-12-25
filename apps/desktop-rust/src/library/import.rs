use super::*;
use crate::store;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, io::Cursor, sync::mpsc};

pub(super) fn embedded_cover(dir: &Path, tag: &lofty::tag::Tag) -> Option<String> {
    let bytes = tag
        .get_picture_type(lofty::picture::PictureType::CoverFront)
        .or_else(|| tag.pictures().first())?
        .data();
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
    if u64::from(w) * u64::from(h) > 16_000_000 {
        return None;
    }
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

pub struct Import {
    pub at: i64,
    pub count: usize,
    rx: mpsc::Receiver<Track>,
}

impl Import {
    pub fn start(paths: Vec<PathBuf>, data: Option<PathBuf>, library: &[Track]) -> Self {
        let (tx, rx) = mpsc::sync_channel(64);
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
                    if let Some(track) = file(path, data.as_deref(), None)
                        && tx.send(track).is_err()
                    {
                        return;
                    }
                }
            }
        });
        Self {
            at: store::now(),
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
    for f in ["02.wav", "01.wav", "notes.txt"] {
        std::fs::write(album.join(f), []).unwrap();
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
    store.remember_files(&tracks, job.at).unwrap();
    let saved = store.tracks().unwrap();
    assert_eq!(saved[1].title, "02");
    assert_eq!(saved[0].hash, tracks[0].hash);
    std::fs::write(album.join("01.wav"), [0, 1]).unwrap();
    assert_ne!(store.tracks().unwrap()[0].hash, tracks[0].hash);
}
