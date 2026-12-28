//! One queue and one Rich Presence publisher per profile. A second launch
//! forwards local paths to the window over a local socket or named pipe.
use eframe::egui::Context;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, TryLockError},
    io,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, mpsc},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    time::{Duration, timeout},
};

const LIMIT: usize = 1024 * 1024;
type Paths = Vec<PathBuf>;

pub struct Instance {
    pub wake: Arc<OnceLock<Context>>,
    pub launches: mpsc::Receiver<Paths>,
    task: tokio::task::JoinHandle<()>,
    #[cfg(unix)]
    socket: PathBuf,
    _lock: File,
}
impl Drop for Instance {
    fn drop(&mut self) {
        self.task.abort();
        #[cfg(unix)]
        let _ = fs::remove_file(&self.socket);
    }
}

fn endpoint(dir: &Path) -> PathBuf {
    let digest = format!("{:x}", Sha256::digest(dir.as_os_str().as_encoded_bytes()));
    let name = &digest[..32];
    #[cfg(windows)]
    return PathBuf::from(format!(r"\\.\pipe\mora-{name}"));
    #[cfg(unix)]
    PathBuf::from(format!(
        "/tmp/mora-{}-{name}.sock",
        rustix::process::geteuid().as_raw()
    ))
}

#[cfg(unix)]
fn same_user(stream: &tokio::net::UnixStream) -> io::Result<()> {
    if stream.peer_cred()?.uid() != rustix::process::geteuid().as_raw() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

async fn forward(endpoint: &Path, paths: &[PathBuf]) -> io::Result<()> {
    let data = serde_json::to_vec(paths)?;
    if data.len() > LIMIT {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut pipe = loop {
        #[cfg(unix)]
        let result = tokio::net::UnixStream::connect(endpoint).await;
        #[cfg(windows)]
        let result = tokio::net::windows::named_pipe::ClientOptions::new().open(endpoint);
        match result {
            Ok(pipe) => break pipe,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) || e.raw_os_error() == Some(231) =>
            {
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            Err(e) => return Err(e),
        }
    };
    #[cfg(unix)]
    same_user(&pipe)?;
    pipe.write_u32_le(data.len() as u32).await?;
    pipe.write_all(&data).await?;
    pipe.read_u8().await?;
    Ok(())
}

async fn receive(
    pipe: &mut (impl AsyncRead + AsyncWrite + Unpin),
    tx: &mpsc::SyncSender<Paths>,
    wake: &OnceLock<Context>,
) -> io::Result<()> {
    let n = pipe.read_u32_le().await? as usize;
    if n > LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut body = vec![0; n];
    pipe.read_exact(&mut body).await?;
    let paths: Paths = serde_json::from_slice(&body)?;
    if !paths.iter().all(|p| p.is_absolute()) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    tx.try_send(paths).map_err(|_| io::ErrorKind::WouldBlock)?;
    if let Some(ctx) = wake.get() {
        ctx.request_repaint();
    }
    pipe.write_u8(1).await?;
    // Windows disconnect discards unread bytes. Let the client read the ACK first.
    #[cfg(windows)]
    let _ = pipe.read_u8().await;
    Ok(())
}

pub async fn acquire(dir: &Path, paths: &[PathBuf]) -> io::Result<Option<Instance>> {
    fs::create_dir_all(dir)?;
    let dir = dir.canonicalize()?;
    let socket = endpoint(&dir);
    let lock = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("native.lock"))?;
    match lock.try_lock() {
        Err(TryLockError::WouldBlock) => {
            if !matches!(
                timeout(Duration::from_secs(3), forward(&socket, paths)).await,
                Ok(Ok(()))
            ) {
                eprintln!("{}", crate::i18n::tr("Не удалось передать запрос уже запущенной MORA", "Could not forward request to the running MORA instance"));
            }
            return Ok(None);
        }
        Err(TryLockError::Error(e)) => return Err(e),
        Ok(()) => {}
    }
    #[cfg(unix)]
    let listener = {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        // Only the lock holder may clean up its stale socket after a crash.
        if let Ok(meta) = fs::symlink_metadata(&socket)
            && meta.file_type().is_socket()
            && meta.uid() == rustix::process::geteuid().as_raw()
        {
            fs::remove_file(&socket)?;
        }
        tokio::net::UnixListener::bind(&socket)?
    };
    #[cfg(windows)]
    let mut pipe = tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .reject_remote_clients(true)
        .create(&socket)?;
    let wake = Arc::new(OnceLock::new());
    let ctx = wake.clone();
    let (tx, launches) = mpsc::sync_channel(16);
    let task = tokio::spawn(async move {
        loop {
            #[cfg(unix)]
            let Ok((mut pipe, _)) = listener.accept().await else {
                break;
            };
            #[cfg(unix)]
            if same_user(&pipe).is_err() {
                continue;
            }
            #[cfg(windows)]
            if pipe.connect().await.is_err() {
                let _ = pipe.disconnect();
                continue;
            }
            let _ = timeout(Duration::from_secs(2), receive(&mut pipe, &tx, &ctx)).await;
            #[cfg(windows)]
            let _ = pipe.disconnect();
        }
    });
    Ok(Some(Instance {
        wake,
        launches,
        task,
        #[cfg(unix)]
        socket,
        _lock: lock,
    }))
}

#[tokio::test]
async fn only_matching_profiles_forward_and_a_closed_instance_can_restart() {
    let root = tempfile::tempdir().unwrap();
    let a = root.path().join("А");
    let b = root.path().join("Б");
    let owner = acquire(&a, &[]).await.unwrap().unwrap();
    let other = acquire(&b, &[]).await.unwrap().unwrap();
    let files = [a.join("проверка.wav")];
    assert!(acquire(&a, &files).await.unwrap().is_none());
    assert_eq!(owner.launches.try_recv().unwrap(), files);
    assert!(other.launches.try_recv().is_err());
    assert!(acquire(&a, &[]).await.unwrap().is_none());
    assert!(owner.launches.try_recv().unwrap().is_empty());
    drop(owner);
    tokio::task::yield_now().await;
    assert!(acquire(&a, &[]).await.unwrap().is_some());
}
