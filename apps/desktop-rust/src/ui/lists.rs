use super::*;
use crate::store::{Change, Playlist, smart::Smart};
use controls::Action;
use std::collections::HashMap;
mod phrase;

#[derive(Default)]
pub(crate) enum View {
    #[default]
    Library,
    Playlist(Playlist),
    Smart(Box<Smart>),
    History,
    Offline,
    Dislikes,
}

enum Dialog {
    Add(Vec<Track>),
    Spotify(Vec<Track>),
    Rename,
    Delete,
}

#[derive(Default)]
pub struct Lists {
    pub(crate) view: View,
    dialog: Option<Dialog>,
    name: String,
    editor: Option<phrase::Editor>,
}

impl Lists {
    pub fn new_playlist(&mut self, tracks: Vec<Track>) {
        self.name.clear();
        self.dialog = Some(Dialog::Add(tracks));
    }
    pub fn import_spotify(&mut self, tracks: Vec<Track>) {
        self.name.clear();
        self.dialog = Some(Dialog::Spotify(tracks));
    }

    pub fn has_selection(&self) -> bool {
        !matches!(self.view, View::Library)
    }

    pub(super) fn entry_menu(&self, ui: &mut Ui, tracks: &[Track], i: usize) -> Option<Action> {
        let View::Playlist(list) = &self.view else {
            return None;
        };
        let t = tracks.get(i)?;
        let item = t.entry.as_ref()?.id;
        let mut action = None;
        if let Some(b) = tracks.get(i + 1)
            && t.source.mixable()
            && b.source.mixable()
            && ui.button("Переход к следующему треку").clicked()
        {
            action = Some(Action::Phrase(i));
        }
        if list.native {
            for (to, name) in [(i.checked_sub(1), "Выше"), (Some(i + 1), "Ниже")] {
                if let Some(other) = to.and_then(|j| tracks.get(j)?.entry.as_ref())
                    && ui.button(name).clicked()
                {
                    action = Some(Action::Playlist(Change::Move(item, other.id)));
                }
            }
            if ui.button("Убрать из плейлиста").clicked() {
                action = Some(Action::Playlist(Change::Remove(item)));
            }
        }
        if action.is_some() {
            ui.close_menu();
        }
        ui.separator();
        action
    }
}

impl Mora {
    pub(super) fn select_list(&mut self, view: View) {
        self.navigate(Page::Library);
        self.shell.collection = Default::default();
        if matches!(view, View::Playlist(_) | View::Smart(_)) {
            self.shell.collection.tab = collection::Tab::Playlists;
        } else if !matches!(view, View::Library) {
            self.shell.collection.tab = collection::Tab::Tracks;
        }
        self.filter.clear();
        self.results = match &view {
            View::Library => vec![],
            View::Smart(list) => list.select(&self.tracks),
            View::Playlist(list) => match self.store.playlist_tracks(list, &self.tracks) {
                Ok(items) => items,
                Err(e) => {
                    self.player.error = e.to_string();
                    return;
                }
            },
            View::Offline => self
                .tracks
                .iter()
                .filter(|t| t.available && t.collected() && t.local_path().is_some())
                .cloned()
                .collect(),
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
            if ui
                .selectable_label(!self.lists.has_selection(), "Все треки")
                .clicked()
            {
                view = Some(View::Library);
            }
            ui.menu_button("Плейлисты", |ui| {
                if ui.button("Новый плейлист").clicked() {
                    self.lists.new_playlist(vec![]);
                    ui.close_menu();
                }
                if let Ok(lists) = self.store.playlists() {
                    ScrollArea::vertical().max_height(280.).show(ui, |ui| {
                        for list in lists {
                            if ui.button(&list.name).clicked() {
                                view = Some(View::Playlist(list));
                                ui.close_menu();
                            }
                        }
                    });
                }
                ui.menu_button("Умные плейлисты", |ui| {
                    if let Ok(lists) = self.store.smart_lists() {
                        ScrollArea::vertical().max_height(240.).show(ui, |ui| {
                            for list in lists {
                                if ui.button(&list.list.name).clicked() {
                                    view = Some(View::Smart(Box::new(list)));
                                    ui.close_menu();
                                }
                            }
                        });
                    }
                    ui.separator();
                    ui.weak("Добавить по шаблону");
                    for preset in Smart::presets() {
                        if ui.button(&preset.list.name).clicked() {
                            match self.store.save_smart(&preset) {
                                Ok(()) => view = Some(View::Smart(Box::new(preset))),
                                Err(e) => self.player.error = e.to_string(),
                            }
                            ui.close_menu();
                        }
                    }
                });
            });
            ui.menu_button("Добавить", |ui| {
                for (folders, name) in [(true, "Папки"), (false, "Файлы")] {
                    if ui.button(name).clicked() {
                        self.choose_music(ui.ctx(), folders);
                        ui.close_menu();
                    }
                }
            });
            if ui
                .selectable_label(matches!(self.lists.view, View::History), "История")
                .clicked()
            {
                view = Some(View::History);
            }
            if ui
                .selectable_label(matches!(self.lists.view, View::Dislikes), "Не нравится")
                .clicked()
            {
                view = Some(View::Dislikes);
            }
            if ui
                .selectable_label(matches!(self.lists.view, View::Offline), "На устройстве")
                .clicked()
            {
                view = Some(View::Offline)
            }
            if self.scan.remaining() > 0 {
                ui.weak(format!(
                    "Осталось проанализировать · {}",
                    self.scan.remaining()
                ));
            }
        });
        if let Some(mode) = view {
            if matches!(mode, View::Library) {
                self.open_tab(collection::Tab::Tracks);
            } else {
                self.select_list(mode);
            }
        }
        if let View::Smart(p) = &self.lists.view {
            let mut deleted = false;
            ui.horizontal_wrapped(|ui| {
                ui.strong(&p.list.name);
                if ui.button("Обновить").clicked() {
                    self.results = p.select(&self.tracks);
                }
                if ui.button("Слушать").clicked() {
                    self.results = p.select(&self.tracks);
                    if !self.results.is_empty() {
                        self.player.start(self.results.clone(), 0)
                    }
                }
                if p.list.native {
                    ui.menu_button("Удалить", |ui| {
                        if ui.button("Удалить умный плейлист").clicked() {
                            match self.store.remove_smart(p) {
                                Ok(()) => deleted = true,
                                Err(e) => self.player.error = e.to_string(),
                            }
                            ui.close_menu();
                        }
                    });
                }
            });
            if deleted {
                self.select_list(View::Library)
            }
        }
        if let View::Playlist(p) = &self.lists.view {
            let (name, native) = (p.name.clone(), p.native);
            ui.horizontal_wrapped(|ui| {
                ui.strong(&name);
                if ui.button("Слушать").clicked() {
                    self.player.start(self.results.clone(), 0);
                }
                if native {
                    if ui.button("Переименовать").clicked() {
                        self.lists.name = name;
                        self.lists.dialog = Some(Dialog::Rename);
                    }
                    if ui.button("Удалить").clicked() {
                        self.lists.dialog = Some(Dialog::Delete);
                    }
                } else if ui.button("Создать копию в MORA").clicked() {
                    self.lists.new_playlist(self.results.clone());
                    self.lists.name = name;
                }
                self.mix_menu(ui);
            });
        }
    }

    pub(crate) fn playlist_dialog(&mut self, ctx: &Context) {
        self.phrase_editor(ctx);
        let Some(dialog) = &self.lists.dialog else {
            return;
        };
        let mut open = true;
        let mut choose = None;
        let mut submit = false;
        Window::new("Плейлист MORA")
            .open(&mut open)
            .anchor(Align2::CENTER_CENTER, Vec2::ZERO)
            .collapsible(false)
            .resizable(false)
            .show(ctx, |ui| {
                if matches!(dialog, Dialog::Delete) {
                    ui.label("Удалить плейлист? Аудиофайлы останутся в медиатеке.");
                    submit = ui.button("Удалить плейлист").clicked();
                    return;
                }
                ui.horizontal(|ui| {
                    ui.add(
                        TextEdit::singleline(&mut self.lists.name)
                            .hint_text("Название")
                            .char_limit(100),
                    );
                    let label = if matches!(dialog, Dialog::Rename) {
                        "Сохранить"
                    } else {
                        "Создать"
                    };
                    submit = ui
                        .add_enabled(!self.lists.name.trim().is_empty(), Button::new(label))
                        .clicked();
                });
                if let Dialog::Add(tracks) | Dialog::Spotify(tracks) = dialog
                    && !tracks.is_empty()
                {
                    ui.label(format!("Выбрано треков · {}", tracks.len()));
                    if let Ok(lists) = self.store.playlists() {
                        ScrollArea::vertical().max_height(250.).show(ui, |ui| {
                            for list in lists.into_iter().filter(|p| p.native) {
                                if ui.button(&list.name).clicked() {
                                    choose = Some(list);
                                    submit = true;
                                }
                            }
                        });
                    }
                }
            });
        if !open || ctx.input(|i| i.key_pressed(Key::Escape)) {
            self.lists.dialog = None;
            return;
        }
        if submit {
            let name = self.lists.name.clone();
            let import = matches!(dialog, Dialog::Spotify(_));
            match self.lists.dialog.take().unwrap() {
                Dialog::Rename => self.edit_playlist(Change::Rename(name)),
                Dialog::Delete => self.edit_playlist(Change::Delete),
                Dialog::Add(tracks) | Dialog::Spotify(tracks) => {
                    let result = if import {
                        self.store.import_spotify(choose.as_ref(), &name, tracks)
                    } else {
                        self.store.append_playlist(choose.as_ref(), &name, &tracks)
                    };
                    match result {
                        Ok(id) => self.open_list(&id),
                        Err(e) => self.player.error = e.to_string(),
                    }
                }
            }
        }
    }
}
