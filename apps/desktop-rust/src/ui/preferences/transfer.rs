use super::*;
use anyhow::{Result, ensure};
use std::io::{Read, Write};
use store::{Archive, Store};
mod profile;
use profile::Profile;

const MAX_BYTES: u64 = 128 << 20;

#[derive(Default)]
pub(super) struct Transfer {
    task: Option<mpsc::Receiver<Result<Outcome>>>,
    review: Option<Box<Review>>,
    message: String,
}

struct Review {
    name: String,
    archive: Archive,
    profile: Option<Profile>,
}
enum Outcome {
    Cancelled,
    Saved,
    Review(Box<Review>),
    Restored(Vec<String>, usize, Option<Box<Profile>>),
}

impl Review {
    fn read(path: &std::path::Path) -> Result<Self> {
        let file = std::fs::File::open(path)?;
        let info = file.metadata()?;
        ensure!(
            info.is_file() && info.len() <= MAX_BYTES,
            "{}", crate::i18n::tr("Выберите файл резервной копии до 128 МБ", "Choose a backup file up to 128 MB")
        );
        let mut bytes = Vec::new();
        file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() as u64 <= MAX_BYTES,
            "{}", crate::i18n::tr("Резервная копия больше 128 МБ", "Backup exceeds 128 MB")
        );
        let mut data: Value = serde_json::from_slice(&bytes)?;
        let (archive, profile): (Archive, _) = if data["format"] == "mora-profile" {
            ensure!(
                data["version"] == 1 && data["settings"].is_object(),
                "{}", crate::i18n::tr("Нужна резервная копия профиля MORA v1", "A MORA v1 profile backup is required")
            );
            let archive = serde_json::from_value(data["playlists"].take())?;
            ensure!(
                serde_json::to_vec(&data)?.len() <= 2 << 20,
                "{}", crate::i18n::tr("Параметры профиля больше 2 МБ", "Profile settings exceed 2 MB")
            );
            (archive, Some(serde_json::from_value(data)?))
        } else {
            (serde_json::from_value(data)?, None)
        };
        archive.validate()?;
        Ok(Self {
            name: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into(),
            archive,
            profile,
        })
    }

    fn restore(self, db: &Store, tracks: &[Track]) -> Result<Outcome> {
        let (created, missing) = self.archive.restore(db, tracks)?;
        Ok(Outcome::Restored(
            created,
            missing,
            self.profile.map(Box::new),
        ))
    }
}

fn save(path: &std::path::Path, archive: Archive, profile: Option<Profile>) -> Result<()> {
    let bytes = if let Some(profile) = profile {
        let mut data = serde_json::to_value(profile)?;
        data["format"] = json!("mora-profile");
        data["version"] = json!(1);
        data["exportedAt"] = json!(
            ::time::OffsetDateTime::now_utc()
                .format(&::time::format_description::well_known::Rfc3339)?
        );
        data["playlists"] = serde_json::to_value(archive)?;
        serde_json::to_vec(&data)?
    } else {
        serde_json::to_vec(&archive)?
    };
    ensure!(
        bytes.len() as u64 <= MAX_BYTES,
        "{}", crate::i18n::tr("Резервная копия больше 128 МБ", "Backup exceeds 128 MB")
    );
    let mut temporary = tempfile::NamedTempFile::new_in(
        path.parent().unwrap_or_else(|| std::path::Path::new(".")),
    )?;
    temporary.write_all(&bytes)?;
    temporary.persist(path)?;
    Ok(())
}

impl Transfer {
    fn run(&mut self, ctx: &Context, job: impl Future<Output = Result<Outcome>> + Send + 'static) {
        let (tx, rx) = mpsc::channel();
        self.task = Some(rx);
        self.message.clear();
        let ctx = ctx.clone();
        tokio::spawn(async move {
            let _ = tx.send(job.await);
            ctx.request_repaint();
        });
    }
}

impl Mora {
    fn export_backup(&mut self, ctx: &Context, full: bool) -> Result<()> {
        let origin = self.store.backup_origin()?;
        let profile = full.then(|| Profile::export(self));
        let tracks = self.tracks.clone();
        let reader = self.store.mix_reader()?;
        let memory = if self.store.dir.is_none() {
            Some(self.store.backup_playlists(&tracks, &origin)?)
        } else {
            None
        };
        self.shell.prefs.transfer.run(ctx, async move {
            let name = if full {
                "MORA-profile.json"
            } else {
                "MORA-playlists.json"
            };
            let Some(file) = rfd::AsyncFileDialog::new()
                .set_file_name(name)
                .add_filter("JSON", &["json"])
                .save_file()
                .await
            else {
                return Ok(Outcome::Cancelled);
            };
            tokio::task::spawn_blocking(move || {
                let archive = match memory {
                    Some(data) => data,
                    None => reader.backup_playlists(&tracks, &origin)?,
                };
                save(file.path(), archive, profile)?;
                Ok(Outcome::Saved)
            })
            .await?
        });
        Ok(())
    }

    pub(in crate::ui) fn poll_transfer(&mut self) {
        let Some(rx) = &self.shell.prefs.transfer.task else {
            return;
        };
        let result = match rx.try_recv() {
            Ok(event) => event,
            Err(mpsc::TryRecvError::Empty) => return,
            Err(_) => Err(anyhow::anyhow!("{}", crate::i18n::tr("Перенос прерван", "Transfer interrupted"))),
        };
        self.shell.prefs.transfer.task = None;
        self.finish_transfer(result);
    }

    fn finish_transfer(&mut self, result: Result<Outcome>) {
        self.shell.prefs.transfer.message = match result {
            Ok(Outcome::Cancelled) => String::new(),
            Ok(Outcome::Saved) => crate::i18n::tr("Резервная копия сохранена", "Backup saved").into(),
            Ok(Outcome::Review(data)) => {
                self.shell.prefs.transfer.review = Some(data);
                String::new()
            }
            Ok(Outcome::Restored(ids, missing, profile)) => {
                let mut summary = if let Some(profile) = profile {
                    profile.apply(self);
                    crate::i18n::tr("Настройки профиля применены. ", "Profile settings applied. ").to_owned()
                } else {
                    String::new()
                };
                summary.push_str(&crate::i18n::format_tr!("Добавлено плейлистов · {}", "Playlists added · {}", ids.len()));
                if missing > 0 {
                    summary.push_str(&crate::i18n::format_tr!(". Не найдено файлов · {missing}. Их места в плейлистах сохранены.", ". Missing files · {missing}. Their places in playlists have been kept."
                    ));
                }
                match self.store.playlists() {
                    Ok(playlists) => {
                        self.shell.playlists = playlists;
                        self.shell.pinned_playlists.extend(ids);
                        self.shell.home_stamp = None;
                    }
                    Err(e) => self.player.error = e.to_string(),
                }
                self.save_settings();
                summary
            }
            Err(error) => crate::i18n::format_tr!("Не удалось завершить перенос. {error}", "Could not complete the transfer. {error}"),
        }
    }

    pub(super) fn backup_options(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let busy = self.shell.prefs.transfer.task.is_some();
        let mut export = None;
        let mut confirm = false;
        group(ui, crate::i18n::tr("Резервная копия и перенос", "Backup and transfer"), |ui| {
            let state = &mut self.shell.prefs.transfer;
            Frame::NONE.inner_margin(16).show(ui,|ui|{
                ui.set_width(ui.available_width());
                note(ui,crate::i18n::tr("Сохраните плейлисты, настройки, оформление, горячие клавиши и EQ-профили. Аудиофайлы и токены аккаунтов в копию не входят.", "Save your playlists, settings, appearance, shortcuts and EQ profiles. Backups exclude audio files and account tokens."),c.text);
                ui.add_space(16.);
                if let Some(review)=&state.review {
                    let profile=if review.profile.is_some(){crate::i18n::tr(" Будут применены оформление, клавиши, настройки звука и AutoMix.", " This will apply appearance, shortcut, sound and AutoMix settings.")}else{""};
                    let summary=crate::i18n::format_tr!("{} · плейлистов {}. Будут созданы отдельные копии. Ранее восстановленные версии останутся без изменений.{profile}", "{} · Playlists: {}. MORA will create separate copies and leave previously restored versions unchanged.{profile}",review.name,review.archive.count());
                    note(ui,&summary,c.primary);
                    ui.add_space(10.);
                    ui.horizontal_wrapped(|ui|{
                        ui.spacing_mut().item_spacing=Vec2::splat(10.);
                        confirm=button(ui,crate::i18n::tr("Восстановить", "Restore"),true,true);
                        if button(ui,crate::i18n::tr("Отмена", "Cancel"),false,true){state.review=None;}
                    });
                } else {
                    ui.horizontal_wrapped(|ui|{
                        ui.spacing_mut().item_spacing=Vec2::splat(10.);
                        if button(ui,crate::i18n::tr("Экспорт всего профиля", "Export full profile"),true,!busy) {export=Some(true);}
                        if button(ui,crate::i18n::tr("Только плейлисты", "Playlists only"),false,!busy) {export=Some(false);}
                        if button(ui,crate::i18n::tr("Восстановить из файла", "Restore from file"),false,!busy) {
                            state.run(ui.ctx(),async {
                                let Some(file)=rfd::AsyncFileDialog::new().add_filter("JSON",&["json"]).pick_file().await else{return Ok(Outcome::Cancelled);};
                                let review=tokio::task::spawn_blocking(move||Review::read(file.path())).await??;
                                Ok(Outcome::Review(Box::new(review)))
                            });
                        }
                    });
                }
                if busy || !state.message.is_empty() {
                    ui.add_space(12.);
                    note(ui,if busy{crate::i18n::tr("Подготовка…", "Preparing…")}else{&state.message},c.text);
                }
            });
        });
        if let Some(full) = export
            && let Err(e) = self.export_backup(ui.ctx(), full)
        {
            self.finish_transfer(Err(e));
        }
        if confirm && let Some(data) = self.shell.prefs.transfer.review.take() {
            if let Some(dir) = self.store.dir.clone() {
                let tracks = self.tracks.clone();
                self.shell.prefs.transfer.run(ui.ctx(), async move {
                    tokio::task::spawn_blocking(move || {
                        data.restore(&Store::open(Some(dir))?, &tracks)
                    })
                    .await?
                });
            } else {
                self.finish_transfer(data.restore(&self.store, &self.tracks));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn backup_review_is_read_only_until_confirmed_and_cannot_enable_services() {
        let mut app = Mora::from_store(Store::open(None).unwrap(), String::new(), []);
        app.store.accounts.yandex = Some("private-token".into());
        app.shell.appearance.custom_css =
            ":root { --accent: #ffb8bb; --note: url(file:///private-location) }".into();
        app.shell.reduced_motion = true;
        app.player.mix["djProfile"] = json!("chill");
        app.player.mix["unknown"] = json!("private-token");
        app.player.sound.tone.enabled = true;
        app.player.sound.tone.gains[2] = 6.;
        app.player.sound.output_device = "private-output".into();
        let list = store::Playlist {
            id: "one".into(),
            name: "Тест".into(),
            ..Default::default()
        };
        let archive = Archive::one(&list, &[], "test").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("MORA-profile.json");
        save(&path, archive, Some(Profile::export(&app))).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("private-"));
        let mut payload: Value = serde_json::from_str(&text).unwrap();
        payload["settings"]["desktop"] = json!({"discordRpc":true});
        payload["settings"]["watchFolders"] = json!(["/must-not-scan"]);
        payload["settings"]["scrobble"] = json!({"enabled":true});
        payload["settings"]["sound"]["outputDevice"] = json!("untrusted-device");
        std::fs::write(&path, serde_json::to_vec(&payload).unwrap()).unwrap();
        let mut app = Mora::from_store(Store::open(None).unwrap(), String::new(), []);
        let before = app.store.settings().unwrap();
        let review = Review::read(&path).unwrap();
        app.finish_transfer(Ok(Outcome::Review(Box::new(review))));
        assert!(app.store.playlists().unwrap().is_empty());
        assert_eq!(before, app.store.settings().unwrap());
        let approved = app.shell.prefs.transfer.review.take().unwrap();
        app.finish_transfer(approved.restore(&app.store, &app.tracks));
        assert_eq!(app.store.playlists().unwrap().len(), 1);
        assert!(app.shell.reduced_motion);
        assert_eq!(app.shell.appearance.custom_vars["--accent"], "#ffb8bb");
        assert_eq!(app.player.mix["djProfile"], "chill");
        assert_eq!(app.player.sound.tone.gains[2], 6.);
        assert!(app.player.sound.output_device.is_empty());
        assert!(app.shell.watched_folders().is_empty());
        assert!(!app.discord.settings.discord_rpc);
        assert!(!app.scrobbler.enabled);
    }
}
