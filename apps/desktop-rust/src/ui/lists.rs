use super::*;
use crate::store::{Change, Playlist, smart::Smart};
use controls::Action;
use std::collections::HashMap;
mod backup;
pub(super) mod dialog;
pub(super) mod menu;
mod mix;
mod phrase;
mod repair;
#[cfg(test)]
mod tests;
mod versions;

#[derive(Default, Clone)]
pub(crate) enum View {
    #[default]
    Library,
    Playlist(Playlist),
    Smart(Box<Smart>),
    History,
    Offline,
    Dislikes,
}

impl View {
    pub(super) fn same_list(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Playlist(a), Self::Playlist(b)) => a.id == b.id,
            (Self::Smart(a), Self::Smart(b)) => a.list.id == b.list.id,
            _ => std::mem::discriminant(self) == std::mem::discriminant(other),
        }
    }
}

#[derive(Default)]
pub struct Lists {
    pub(crate) view: View,
    pub(super) downloads_only: bool,
    dialog: Option<dialog::Dialog>,
    pub(super) spotify_picker: Option<(appearance::glass::Glass, bool)>,
    pub(super) versions: Option<Box<versions::Versions>>,
    mix: Option<mix::Mix>,
    pub(super) arranging: Option<String>,
    backup: Option<tokio::sync::oneshot::Receiver<anyhow::Result<()>>>,
    editor: Option<phrase::Editor>,
    repair: Option<repair::Repair>,
}

impl Lists {
    pub fn has_selection(&self) -> bool {
        !matches!(self.view, View::Library)
    }

    pub(super) fn entry_menu(
        &self,
        menu: &mut menu::Menu<'_>,
        tracks: &[Track],
        i: usize,
    ) -> Option<Action> {
        let View::Playlist(list) = &self.view else {
            return None;
        };
        let t = tracks.get(i)?;
        let item = t.entry.as_ref()?.id;
        let mut action = None;
        if let Some(b) = tracks.get(i + 1)
            && t.source.mixable()
            && b.source.mixable()
            && menu.item(icon::WAVEFORM, crate::i18n::tr("Переход к следующему треку", "Transition to next track"))
        {
            action = Some(Action::Phrase(i));
        }
        if list.native {
            for (to, icon, name) in [
                (i.checked_sub(1), icon::ARROW_UP, crate::i18n::tr("Выше", "Move up")),
                (Some(i + 1), icon::ARROW_DOWN, crate::i18n::tr("Ниже", "Move down")),
            ] {
                if let Some(other) = to.and_then(|j| tracks.get(j)?.entry.as_ref())
                    && menu.item(icon, name)
                {
                    action = Some(Action::Playlist(Change::Move(item, other.id)));
                }
            }
            if menu.item(icon::X, crate::i18n::tr("Убрать из плейлиста", "Remove from playlist")) {
                action = Some(Action::Playlist(Change::Remove(item)));
            }
        }
        action
    }
}

impl Mora {
    fn offline_tracks(&self) -> Vec<Track> {
        self.tracks.iter()
            .filter(|t| t.available && t.local_path().is_some()
                && (t.downloaded || !self.lists.downloads_only && t.collected()))
            .cloned()
            .collect()
    }
    pub(crate) fn refresh_downloads(&mut self) {
        if matches!(self.lists.view, View::Offline) {
            self.shell.collection = Default::default();
            *self.results = self.offline_tracks();
        }
    }
    pub(super) fn select_list(&mut self, view: View) {
        if self.page == Page::Library && !self.lists.view.same_list(&view) {
            self.remember_page();
        }
        self.navigate(Page::Library);
        self.shell.collection = Default::default();
        if matches!(view, View::Playlist(_) | View::Smart(_)) {
            self.shell.collection.tab = collection::Tab::Playlists;
        } else if !matches!(view, View::Library) {
            self.shell.collection.tab = collection::Tab::Tracks;
        }
        self.filter.clear();
        *self.results = match &view {
            View::Library => vec![],
            View::Smart(list) => list.select(&self.tracks),
            View::Playlist(list) => match self.store.playlist_tracks(list, &self.tracks) {
                Ok(items) => items,
                Err(e) => {
                    self.player.error = e.to_string();
                    return;
                }
            },
            View::Offline => self.offline_tracks(),
            View::Dislikes => self
                .tracks
                .iter()
                .filter(|t| t.reaction < 0)
                .cloned()
                .collect(),
            View::History => {
                let all: HashMap<_, _> = self
                    .player
                    .queue
                    .iter()
                    .chain(&self.tracks)
                    .map(|t| (t.id.as_str(), t))
                    .collect();
                self.history
                    .iter()
                    .filter_map(|p| all.get(p.id.as_str()).copied().cloned())
                    .collect()
            }
        };
        self.lists.view = view;
        self.hydrate_playlist();
    }
    pub(super) fn edit_playlist(&mut self, change: Change) {
        let View::Playlist(list) = &self.lists.view else {
            return;
        };
        let id = list.id.clone();
        if let Err(e) = self.store.change_playlist(list, change) {
            self.player.error = e.to_string();
            return;
        }
        self.open_list(&id);
    }
    pub(super) fn open_list(&mut self, id: &str) {
        match self.store.playlists() {
            Ok(lists) => {
                if lists.iter().any(|p| p.id == id)
                    && !self.shell.playlists.iter().any(|p| p.id == id)
                {
                    self.shell.pinned_playlists.push(id.into());
                }
                self.shell
                    .pinned_playlists
                    .retain(|id| lists.iter().any(|p| &p.id == id));
                self.shell.playlists = lists;
                let view = self
                    .shell
                    .playlists
                    .iter()
                    .find(|p| p.id == id)
                    .cloned()
                    .map_or(View::Library, View::Playlist);
                self.select_list(view);
            }
            Err(e) => self.player.error = e.to_string(),
        }
    }
    pub(super) fn library_menu(&mut self, ui: &mut Ui) {
        let mut view = None;
        ui.horizontal_wrapped(|ui| {
            if menu::chip(
                ui,
                icon::MUSIC_NOTES,
                crate::i18n::tr("Все треки", "All tracks"),
                !self.lists.has_selection(),
            )
            .clicked()
            {
                view = Some(View::Library);
            }
            menu::dropdown(ui, crate::i18n::tr("Плейлисты", "Playlists"), 268., |m| {
                if m.page() == menu::Section::Smart {
                    m.section(icon::ARROW_LEFT, crate::i18n::tr("Назад", "Back"), menu::Section::Main);
                    if let Ok(lists) = self.store.smart_lists() {
                        for list in lists {
                            if m.item(icon::SPARKLE, &list.list.name) {
                                view = Some(View::Smart(Box::new(list)));
                                return Some(());
                            }
                        }
                    }
                    m.separator();
                    m.note(crate::i18n::tr("Добавить по шаблону", "Add from template"));
                    for preset in Smart::presets() {
                        if m.item(icon::PLUS, &preset.list.name) {
                            match self.store.save_smart(&preset) {
                                Ok(()) => view = Some(View::Smart(Box::new(preset))),
                                Err(e) => self.player.error = e.to_string(),
                            }
                            return Some(());
                        }
                    }
                } else {
                    if m.item(icon::MUSIC_NOTES_PLUS, crate::i18n::tr("Новый плейлист", "New playlist")) {
                        self.lists.new_playlist(vec![]);
                        return Some(());
                    }
                    m.section(icon::SPARKLE, crate::i18n::tr("Умные плейлисты", "Smart playlists"), menu::Section::Smart);
                    if !self.shell.playlists.is_empty() {
                        m.separator();
                    }
                    for list in &self.shell.playlists {
                        if m.item(icon::PLAYLIST, &list.name) {
                            view = Some(View::Playlist(list.clone()));
                            return Some(());
                        }
                    }
                }
                None
            });
            if let Some(folders) = menu::dropdown(ui, crate::i18n::tr("Добавить", "Add"), 218., |m| {
                if m.item(icon::FOLDER, crate::i18n::tr("Папки", "Folders")) {
                    return Some(true);
                }
                m.item(icon::FILE_AUDIO, crate::i18n::tr("Файлы", "Files")).then_some(false)
            }) {
                self.choose_music(ui.ctx(), folders);
            }
            for (target, icon, name) in [
                (View::History, icon::CLOCK_COUNTER_CLOCKWISE, crate::i18n::tr("История", "History")),
                (View::Dislikes, icon::HEART_BREAK, crate::i18n::tr("Не нравится", "Dislike")),
                (View::Offline, icon::HARD_DRIVE, crate::i18n::tr("На устройстве", "On device")),
            ] {
                if menu::chip(ui, icon, name, self.lists.view.same_list(&target)).clicked() {
                    view = Some(target);
                }
            }
            if self.scan.remaining() > 0 {
                ui.weak(crate::i18n::format_tr!("Осталось проанализировать · {}", "Left to analyze · {}",
                    self.scan.remaining()
                ));
            }
        });
        if let Some(mode) = view {
            if matches!(mode, View::Library) {
                self.open_tab(collection::Tab::Tracks);
            } else {
                self.lists.downloads_only = false;
                self.select_list(mode);
            }
        }
        if let View::Smart(p) = &self.lists.view {
            let mut deleted = false;
            ui.horizontal_wrapped(|ui| {
                ui.strong(&p.list.name);
                if menu::chip(ui, icon::ARROW_CLOCKWISE, crate::i18n::tr("Обновить", "Refresh"), false).clicked() {
                    *self.results = p.select(&self.tracks);
                }
                if menu::chip(ui, icon::PLAY, crate::i18n::tr("Слушать", "Play"), false).clicked() {
                    *self.results = p.select(&self.tracks);
                    if !self.results.is_empty() {
                        self.player.start(self.results.clone(), 0)
                    }
                }
                if p.list.native
                    && menu::dropdown(ui, crate::i18n::tr("Удалить", "Delete"), 266., |m| {
                        m.item(icon::TRASH, crate::i18n::tr("Удалить умный плейлист", "Delete smart playlist")).then_some(())
                    })
                    .is_some()
                {
                    match self.store.remove_smart(p) {
                        Ok(()) => deleted = true,
                        Err(e) => self.player.error = e.to_string(),
                    }
                }
            });
            if deleted {
                self.select_list(View::Library)
            }
        }
    }
}
