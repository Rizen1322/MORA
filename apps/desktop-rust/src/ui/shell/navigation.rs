use super::*;
use lists::View;

// Store the route and controls. Resolve the list again on return so edits,
// downloads and removals made while away are visible.
struct Visit {
    page: Page,
    scroll: f32,
    filter: String,
    query: String,
    collection: collection::Browser,
    view: View,
    section: preferences::Section,
    scope: service::search::Scope,
    loaded: bool,
    spotify: Option<(Option<spotify::Kind>, spotify::View, Vec<spotify::View>)>,
}

#[derive(Default)]
pub(super) struct History {
    back: Vec<Visit>,
    forward: Vec<Visit>,
    restoring: bool,
    scroll: f32,
    pub(super) jump: Option<f32>,
}

impl History {
    pub(super) fn can_step(&self, forward: bool) -> bool {
        if forward {
            !self.forward.is_empty()
        } else {
            !self.back.is_empty()
        }
    }
    pub(super) fn scrolled(&mut self, offset: f32, target: Option<f32>, loading: bool) {
        // A click inside ScrollArea may already have opened a different page.
        if self.jump.is_some() {
            return;
        }
        self.scroll = offset;
        if loading && target.is_some_and(|wanted| wanted > offset + 1.) {
            self.jump = target;
        }
    }
}

impl Mora {
    fn visit(&self) -> Visit {
        Visit {
            page: self.page,
            scroll: self.shell.history.jump.unwrap_or(self.shell.history.scroll),
            filter: self.filter.clone(),
            query: self.query.clone(),
            collection: self.shell.collection.clone(),
            view: self.lists.view.clone(),
            section: self.shell.prefs.section,
            scope: self.shell.search.scope,
            loaded: self.pending.is_some()
                || !self.results.is_empty()
                || !self.online_playlists.is_empty()
                || self.shell.search.submitted(),
            spotify: (self.page == Page::Spotify).then(|| {
                (
                    self.sp.kind,
                    self.sp.current.clone(),
                    self.sp.previous.clone(),
                )
            }),
        }
    }

    pub(in crate::ui) fn remember_page(&mut self) {
        if self.shell.history.restoring {
            return;
        }
        let current = self.visit();
        let history = &mut self.shell.history;
        history.forward.clear();
        history.back.push(current);
        if history.back.len() > 64 {
            history.back.remove(0);
        }
        history.jump = Some(0.);
    }

    pub(crate) fn begin_navigation(&mut self, to: Page) {
        if self.page != to {
            self.remember_page();
            self.shell.search.leave();
            self.shell.focus_search = false;
            self.shell.wave_autostart = false;
            self.shell.collection = Default::default();
            if to == Page::Favorites {
                self.shell.collection.tab = collection::Tab::Tracks;
            }
        }
    }

    pub(in crate::ui) fn leave_group(&mut self, tab: collection::Tab) {
        if self.shell.history.back.last().is_some_and(|visit| {
            visit.page == Page::Library
                && matches!(visit.view, View::Library)
                && visit.collection.tab == tab
                && visit.collection.group.is_none()
        }) {
            self.history_step(false);
        } else {
            self.open_tab(tab);
        }
    }

    pub(super) fn history_step(&mut self, forward: bool) {
        let Some(target) = (if forward {
            self.shell.history.forward.pop()
        } else {
            self.shell.history.back.pop()
        }) else {
            return;
        };
        let current = self.visit();
        if forward {
            self.shell.history.back.push(current);
        } else {
            self.shell.history.forward.push(current);
        }
        self.shell.history.restoring = true;
        self.switch_page(target.page);
        self.query = target.query;
        match target.page {
            Page::Library => {
                match target.view {
                    View::Playlist(list) => self.open_list(&list.id),
                    View::Smart(list) => {
                        let found = self.store.smart_lists().ok().and_then(|lists| {
                            lists.into_iter().find(|item| item.list.id == list.list.id)
                        });
                        self.select_list(
                            found.map_or(View::Library, |item| View::Smart(Box::new(item))),
                        );
                    }
                    other => self.select_list(other),
                }
                self.shell.collection = target.collection;
            }
            Page::Favorites => self.shell.collection = target.collection,
            Page::Settings => self.shell.prefs.section = target.section,
            Page::Search => self.shell.search.resume(target.scope, target.loaded),
            Page::Spotify => {
                if let Some((kind, view, previous)) = target.spotify {
                    self.sp.kind = kind;
                    self.sp.previous = previous;
                    self.browse_spotify(view, false, false);
                }
            }
            Page::Online(kind) => {
                self.shell.search.resume(target.scope, false);
                if kind == Catalog::Wave || target.loaded {
                    self.request();
                }
            }
            _ => {}
        }
        self.filter = target.filter;
        self.shell.history.restoring = false;
        self.shell.history.jump = Some(target.scroll);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use collection::Tab;
    use service::search::Scope;

    fn app() -> (Context, Mora) {
        let ctx = Context::default();
        install_theme(&ctx);
        let mut store = store::Store::open(None).unwrap();
        store.accounts = Default::default();
        let mut app = Mora::from_store(store, String::new(), []);
        app.shell.reduced_motion = true;
        (ctx, app)
    }

    fn draw(ctx: &Context, app: &mut Mora, key: Option<Key>) {
        let events = key
            .into_iter()
            .flat_map(|key| {
                [true, false].map(move |pressed| Event::Key {
                    key,
                    physical_key: Some(key),
                    pressed,
                    repeat: false,
                    modifiers: if key == Key::Escape {
                        Modifiers::NONE
                    } else {
                        Modifiers::ALT
                    },
                })
            })
            .collect();
        let _ = ctx.run(
            RawInput {
                screen_rect: Some(rect(Pos2::ZERO, 1220., 744.)),
                events,
                ..Default::default()
            },
            |ctx| app.draw(ctx),
        );
    }

    #[test]
    fn back_and_forward_restore_history_downloads_and_scroll() {
        let (ctx, mut app) = app();
        for i in 0..50 {
            let id = i.to_string();
            let track = Track::new(
                id.clone(),
                library::Source::File("fixture".into()),
                format!("Запись {i}"),
            );
            let play = wave::Play {
                id,
                at: store::now() - 60_000 * i,
                played_ms: 42000,
                duration_ms: 42000,
                skipped: false,
            };
            app.store.played(&play, "finished").unwrap();
            app.history.push(play);
            app.tracks.push(track);
        }
        app.navigate(Page::Settings);
        app.shell.prefs.section = preferences::Section::Appearance;
        app.select_list(View::History);
        app.shell.history.jump = Some(480.);
        draw(&ctx, &mut app, None);
        assert_eq!(app.shell.history.scroll, 480.);
        app.select_list(View::Offline);
        draw(&ctx, &mut app, None);
        assert_eq!(app.shell.history.scroll, 0.);
        app.shell.history.jump = Some(160.);
        draw(&ctx, &mut app, None);
        draw(&ctx, &mut app, Some(Key::ArrowLeft));
        assert!(matches!(app.lists.view, View::History));
        assert_eq!(app.shell.history.scroll, 480.);
        draw(&ctx, &mut app, Some(Key::ArrowLeft));
        assert_eq!(app.page, Page::Settings);
        assert_eq!(app.shell.prefs.section, preferences::Section::Appearance);
        draw(&ctx, &mut app, Some(Key::ArrowRight));
        draw(&ctx, &mut app, Some(Key::ArrowRight));
        assert!(matches!(app.lists.view, View::Offline));
        assert_eq!(app.results.len(), 50);
        assert_eq!(app.shell.history.scroll, 160.);
    }

    #[test]
    fn modal_and_popup_keep_keyboard_navigation_on_the_current_page() {
        let (ctx, mut app) = app();
        app.navigate(Page::Settings);
        app.shell.prefs.section = preferences::Section::Discord;
        app.open_sources();
        assert_eq!(app.shell.prefs.section, preferences::Section::Sources);
        let popup = Id::new("popup");
        ctx.memory_mut(|m| m.open_popup(popup));
        draw(&ctx, &mut app, Some(Key::ArrowLeft));
        assert_eq!(app.shell.prefs.section, preferences::Section::Sources);
        app.shell.queue = true;
        ctx.memory_mut(|m| m.open_popup(popup));
        draw(&ctx, &mut app, Some(Key::Escape));
        assert!(app.shell.queue);
        ctx.memory_mut(|m| m.close_popup());
        let _ = ctx.run(RawInput::default(), |ctx| {
            Modal::new(Id::new("modal")).show(ctx, |ui| {
                ui.label("Плейлист");
            });
        });
        draw(&ctx, &mut app, Some(Key::ArrowLeft));
        assert_eq!(app.shell.prefs.section, preferences::Section::Sources);
        draw(&ctx, &mut app, Some(Key::ArrowLeft));
        assert_eq!(app.shell.prefs.section, preferences::Section::Discord);
        draw(&ctx, &mut app, Some(Key::ArrowRight));
        assert_eq!(app.shell.prefs.section, preferences::Section::Sources);
    }

    #[test]
    fn library_group_and_local_search_survive_focus_and_history_steps() {
        let (ctx, mut app) = app();
        let mut t = Track::new(
            "one".into(),
            library::Source::File("local".into()),
            "Ночь".into(),
        );
        t.album = "Песни".into();
        t.artist = "Группа".into();
        app.tracks.push(t);
        app.open_album("Песни".into(), "Группа".into());
        app.filter = "но".into();
        app.search_music();
        app.shell.search.resume(Scope::Local, true);
        app.query = "Ночь".into();
        draw(&ctx, &mut app, None);
        assert_eq!(app.results.len(), 1);
        draw(&ctx, &mut app, Some(Key::ArrowLeft));
        assert_eq!(app.page, Page::Library);
        assert_eq!(app.shell.collection.tab, Tab::Albums);
        assert_eq!(
            app.shell.collection.group,
            Some(("Песни".into(), "Группа".into()))
        );
        assert_eq!(app.filter, "но");
        draw(&ctx, &mut app, Some(Key::ArrowRight));
        assert_eq!(app.page, Page::Search);
        assert_eq!(app.query, "Ночь");
        assert!(app.shell.search.scope == Scope::Local);
        assert_eq!(app.results[0].id, "one");
        app.history_step(false);
        app.open_tab(Tab::Tracks);
        assert!(!app.shell.history.can_step(true));
        app.history_step(false);
        assert_eq!(app.shell.collection.tab, Tab::Albums);
    }

    #[test]
    fn close_album_restores_the_parent_filtered_list() {
        let (_, mut app) = app();
        app.open_tab(Tab::Albums);
        app.filter = "трек".to_owned();
        app.shell.history.jump = Some(240.);
        app.remember_page();
        app.filter.clear();
        app.shell.collection.group = Some(("Один".into(), "Артист".into()));
        app.leave_group(Tab::Albums);
        assert_eq!(app.filter, "трек");
        assert!(app.shell.collection.group.is_none());
        assert_eq!(app.shell.history.jump, Some(240.));
        app.history_step(true);
        assert_eq!(app.shell.collection.group.unwrap().0, "Один");
    }
}
