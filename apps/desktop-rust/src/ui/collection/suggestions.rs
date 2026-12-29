use super::*;
use crate::{i18n::tr, store::Playlist, wave};
use std::collections::HashSet;

#[derive(Clone)]
pub(super) struct Suggestions {
    revisions: (u64, u64),
    items: Vec<Track>,
}

fn suggest(
    library: &[Track],
    playlist: &[Track],
    hidden: &HashSet<String>,
    previous: &[Track],
) -> Vec<Track> {
    let artists: HashSet<_> = playlist.iter().map(|t| t.artist.as_str()).collect();
    let genres: HashSet<_> = playlist.iter().map(|t| t.genre.as_str()).collect();
    let mut seen: HashSet<_> = playlist.iter().map(|t| t.source.recording()).collect();
    let mut names: HashSet<_> = playlist.iter().map(|t| (&t.artist, &t.title)).collect();
    let last = playlist.last().and_then(|t| t.features.as_ref());
    let mut ranked = Vec::new();
    for t in library {
        if !t.collected()
            || !t.available
            || t.reaction < 0
            || hidden.contains(&t.id)
            || !seen.insert(t.source.recording())
            || !names.insert((&t.artist, &t.title))
        {
            continue;
        }
        let mut score = wave::compatibility(last, t.features.as_ref(), wave::Mood::Normal, true);
        if !t.artist.is_empty() && artists.contains(t.artist.as_str()) {
            score += 0.7;
        }
        if !t.genre.is_empty() && genres.contains(t.genre.as_str()) {
            score += 0.4;
        }
        if t.reaction > 0 {
            score += 0.2;
        }
        if previous.iter().any(|p| p.id == t.id) {
            score -= 3.;
        }
        ranked.push((score, t));
    }
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
    ranked.into_iter().take(5).map(|(_, t)| t.clone()).collect()
}

impl Mora {
    pub(super) fn playlist_suggestions(&mut self, ui: &mut Ui, list: &Playlist) {
        let w = ui.available_width();
        let revisions = (self.tracks.revision(), self.results.revision());
        let cache = &mut self.shell.collection.suggestions;
        if cache.as_ref().is_none_or(|s| s.revisions != revisions) {
            *cache = Some(Suggestions {
                revisions,
                items: suggest(&self.tracks, &self.results, &self.shell.hidden, &[]),
            });
        }
        let items = &self.shell.collection.suggestions.as_ref().unwrap().items;
        if items.is_empty() {
            return;
        }
        let c = palette(ui.ctx());
        ui.add_space(28.);
        let header = row(ui, w, 58.);
        let p = header.left_center();
        bold(
            ui,
            p - vec2(0., 10.),
            tr("Ещё для плейлиста", "More for this playlist"),
            19.,
            c.primary,
            w - 45.,
        );
        label(
            ui,
            p + vec2(0., 13.),
            tr(
                "Из медиатеки · по исполнителям и звучанию",
                "From your library · based on artists and sound",
            ),
            13.,
            c.text,
            w - 45.,
        );
        if icon_button(
            ui,
            header.right_center() - vec2(20., 0.),
            tr("Обновить", "Refresh"),
            icon::ARROWS_CLOCKWISE,
            18.,
            false,
        )
        .clicked()
        {
            let items = suggest(&self.tracks, &self.results, &self.shell.hidden, items);
            self.shell.collection.suggestions = Some(Suggestions { revisions, items });
            return;
        }
        for (i, t) in items.iter().enumerate() {
            let r = row(ui, w, 58.);
            if !ui.is_rect_visible(r) {
                continue;
            }
            let line = ui.new_child(UiBuilder::new().id_salt(("suggest", i)).max_rect(r));
            self.cover(&line, t, r.min + vec2(4., 8.), 42.);
            let p = r.left_center() + vec2(60., 0.);
            bold(&line, p - vec2(0., 10.), &t.title, 14., c.primary, w - 170.);
            label(&line, p + vec2(0., 10.), &t.artist, 13., c.text, w - 170.);
            label(
                &line,
                r.right_center() - vec2(95., 0.),
                &time(t.duration),
                13.,
                c.muted,
                48.,
            );
            if hit(
                &line,
                Rect::from_min_max(r.min, r.max - vec2(48., 0.)),
                "play",
                tr("Слушать", "Play"),
            )
            .clicked()
            {
                self.player.start(items.clone(), i);
            }
            if icon_button(
                &line,
                r.right_center() - vec2(20., 0.),
                tr("Добавить в плейлист", "Add to playlist"),
                icon::PLUS,
                19.,
                false,
            )
            .clicked()
            {
                match self
                    .store
                    .append_playlist(Some(list), &list.name, std::slice::from_ref(t))
                {
                    Ok(id) => self.open_list(&id),
                    Err(e) => self.player.error = e.to_string(),
                }
                return;
            }
        }
    }
}

#[test]
fn suggestions_refresh_after_a_same_size_library_change() {
    let ctx = Context::default();
    install_theme(&ctx);
    let mut app = Mora::from_store(store::Store::open(None).unwrap(), String::new(), []);
    let list = Playlist {
        id: "p".into(),
        name: "test".into(),
        native: true,
        count: 1,
        cover: None,
    };
    for (id, name) in [("ab123456789", "A"), ("cd123456789", "B")] {
        let mut t = Catalog::Music.track(id, name).unwrap();
        t.unsaved = false;
        app.tracks.push(t);
    }
    let picks = |app: &mut Mora| {
        let _ = ctx.run(Default::default(), |ctx| {
            CentralPanel::default().show(ctx, |ui| app.playlist_suggestions(ui, &list));
        });
        app.shell
            .collection
            .suggestions
            .as_ref()
            .unwrap()
            .items
            .clone()
    };
    app.results.push(app.tracks[0].clone());
    assert_eq!(picks(&mut app)[0].title, "B");
    app.results[0] = app.tracks[1].clone();
    assert_eq!(picks(&mut app)[0].title, "A");
    app.tracks[0].reaction = -1;
    assert!(picks(&mut app).is_empty());
}

#[test]
fn recommendations_exclude_existing_editions_hidden_and_disliked_tracks() {
    let song = Catalog::Music.track("abcdefghijk", "A").unwrap();
    let alias = Catalog::YouTube.track("abcdefghijk", "B").unwrap();
    let mut disliked = Catalog::SoundCloud.track("12", "C").unwrap();
    disliked.reaction = -1;
    let hidden = Catalog::SoundCloud.track("13", "D").unwrap();
    let mut good = Catalog::SoundCloud.track("14", "E").unwrap();
    good.unsaved = false;
    let filter = HashSet::from([hidden.id.clone()]);
    let mut library = vec![alias, disliked, hidden, good.clone()];
    for t in &mut library {
        t.unsaved = false;
    }
    let picks = suggest(&library, &[song], &filter, &[]);
    assert_eq!(picks.len(), 1);
    assert_eq!(picks[0].id, good.id);
}
