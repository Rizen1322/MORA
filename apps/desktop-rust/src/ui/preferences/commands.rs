use super::*;
mod picker;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Play,
    Seek(i8),
    Step(isize),
    Volume(i8),
    Mute,
    Like,
    Queue,
    Full,
    Search,
    Move(bool),
    Shuffle,
    Sound,
    Editor,
    Theme(Mode),
    Mix,
    Page(Page),
    Settings(Section),
    Track(usize),
    Playlist(usize),
}

const HOTKEYS: [(Action, &str, &str, Key, Modifiers); 14] = [
    (
        Action::Play,
        "toggle",
        "Пауза и продолжение",
        Key::Space,
        Modifiers::NONE,
    ),
    (
        Action::Seek(-5),
        "seekBack",
        "Назад на 5 с",
        Key::ArrowLeft,
        Modifiers::NONE,
    ),
    (
        Action::Seek(5),
        "seekForward",
        "Вперёд на 5 с",
        Key::ArrowRight,
        Modifiers::NONE,
    ),
    (
        Action::Step(-1),
        "prev",
        "Предыдущий трек",
        Key::ArrowLeft,
        Modifiers::SHIFT,
    ),
    (
        Action::Step(1),
        "next",
        "Следующий трек",
        Key::ArrowRight,
        Modifiers::SHIFT,
    ),
    (
        Action::Volume(5),
        "volumeUp",
        "Громче",
        Key::ArrowUp,
        Modifiers::NONE,
    ),
    (
        Action::Volume(-5),
        "volumeDown",
        "Тише",
        Key::ArrowDown,
        Modifiers::NONE,
    ),
    (Action::Mute, "mute", "Без звука", Key::M, Modifiers::NONE),
    (Action::Like, "like", "Нравится", Key::L, Modifiers::NONE),
    (Action::Queue, "queue", "Очередь", Key::Q, Modifiers::NONE),
    (
        Action::Full,
        "fullPlayer",
        "Полноэкранный плеер",
        Key::F,
        Modifiers::NONE,
    ),
    (
        Action::Search,
        "search",
        "Поиск музыки",
        Key::Slash,
        Modifiers::NONE,
    ),
    (
        Action::Move(true),
        "queueUp",
        "Переместить трек в очереди выше",
        Key::ArrowUp,
        Modifiers::ALT,
    ),
    (
        Action::Move(false),
        "queueDown",
        "Переместить трек в очереди ниже",
        Key::ArrowDown,
        Modifiers::ALT,
    ),
];

#[derive(Clone, Copy, PartialEq, Eq)]
struct Combo {
    key: Key,
    alt: bool,
    shift: bool,
}

impl Combo {
    fn new(key: Key, m: Modifiers) -> Self {
        Self {
            key,
            alt: m.alt,
            shift: m.shift,
        }
    }
    fn parse(name: &str) -> Option<Self> {
        let mut rest = name;
        let alt = rest.starts_with("Alt+");
        if alt {
            rest = &rest[4..];
        }
        let shift = rest.starts_with("Shift+");
        if shift {
            rest = &rest[6..];
        }
        let key = Key::from_name(rest.trim_start_matches("Key").trim_start_matches("Digit"))?;
        Some(Self { key, alt, shift })
    }
    fn code(self) -> String {
        let prefix = match self.key {
            Key::ArrowUp | Key::ArrowDown | Key::ArrowLeft | Key::ArrowRight => "Arrow",
            _ if self.key.name().len() == 1
                && self.key.name().as_bytes()[0].is_ascii_uppercase() =>
            {
                "Key"
            }
            _ if self.key.name().len() == 1 && self.key.name().as_bytes()[0].is_ascii_digit() => {
                "Digit"
            }
            _ => "",
        };
        format!(
            "{}{}{prefix}{}",
            if self.alt { "Alt+" } else { "" },
            if self.shift { "Shift+" } else { "" },
            self.key.name()
        )
    }
    fn label(self) -> String {
        let key = match self.key {
            Key::ArrowUp => "↑",
            Key::ArrowDown => "↓",
            Key::ArrowLeft => "←",
            Key::ArrowRight => "→",
            Key::Space => crate::i18n::tr("Пробел", "Space"),
            k => k.symbol_or_name(),
        };
        command_label(&format!(
            "{}{}{key}",
            if self.alt { "Alt + " } else { "" },
            if self.shift { "Shift + " } else { "" }
        ))
    }
    fn reserved(self) -> bool {
        self.key == Key::Escape
            || self.alt && !self.shift && matches!(self.key, Key::ArrowLeft | Key::ArrowRight)
    }
}

pub(super) fn command_label(label: &str) -> String {
    if cfg!(target_os = "macos") {
        label.replace("Ctrl", "Cmd").replace("Alt", "Option")
    } else {
        label.into()
    }
}

pub(super) struct Commands {
    bindings: [Combo; HOTKEYS.len()],
    editing: Option<usize>,
    overlay: Option<picker::Overlay>,
    last_volume: f32,
}
impl Default for Commands {
    fn default() -> Self {
        Self {
            bindings: HOTKEYS.map(|(_, _, _, k, m)| Combo::new(k, m)),
            editing: None,
            overlay: None,
            last_volume: 0.7,
        }
    }
}
impl Commands {
    fn assign(&mut self, index: usize, key: Combo) {
        if key.reserved() {
            return;
        }
        if let Some(other) = self.bindings.iter().position(|k| *k == key) {
            self.bindings.swap(index, other);
        } else {
            self.bindings[index] = key;
        }
    }
    fn label(&self, action: Action) -> String {
        HOTKEYS
            .iter()
            .position(|h| h.0 == action)
            .map_or_else(String::new, |i| self.bindings[i].label())
    }
    fn pressed(&self, ctx: &Context, queue: bool) -> Option<Action> {
        ctx.input_mut(|input| {
            let (index, action) = input.events.iter().enumerate().find_map(|(index, event)| {
                let Event::Key {
                    key,
                    physical_key,
                    pressed: true,
                    repeat,
                    modifiers,
                } = event
                else {
                    return None;
                };
                if modifiers.ctrl || modifiers.command || modifiers.mac_cmd {
                    return None;
                }
                let combo = Combo::new(physical_key.unwrap_or(*key), *modifiers);
                let action = HOTKEYS[self.bindings.iter().position(|k| *k == combo)?].0;
                let repeats = matches!(
                    action,
                    Action::Seek(_) | Action::Volume(_) | Action::Move(_)
                );
                (queue == matches!(action, Action::Move(_)) && (!repeat || repeats))
                    .then_some((index, action))
            })?;
            input.events.remove(index);
            Some(action)
        })
    }
}

impl Preferences {
    pub(in crate::ui) fn new(value: &Value) -> Self {
        let mut prefs = Self::default();
        for (i, &(_, id, _, _, _)) in HOTKEYS.iter().enumerate() {
            if let Some(key) = value[id].as_str().and_then(Combo::parse) {
                prefs.commands.assign(i, key);
            }
        }
        prefs
    }
}
impl Shell {
    pub(in crate::ui) fn search_shortcut(&self) -> String {
        self.prefs.commands.label(Action::Search)
    }

    pub(crate) fn shortcut_settings(&self) -> Value {
        Value::Object(
            HOTKEYS
                .iter()
                .zip(self.prefs.commands.bindings)
                .map(|(item, key)| (item.1.to_owned(), json!(key.code())))
                .collect(),
        )
    }
}

impl Mora {
    pub(crate) fn commands_open(&self) -> bool {
        #[cfg(any(windows, test))]
        if self.migration.open {
            return true;
        }
        let state = &self.shell.prefs.commands;
        state.overlay.is_some() || state.editing.is_some() || self.shell.prefs.guide.is_some()
    }

    pub(in crate::ui) fn queue_shortcut(&self, ctx: &Context) -> Option<bool> {
        if self.commands_open()
            || self.shell.editing()
            || ctx.memory(|m| m.top_modal_layer().is_some() || m.any_popup_open())
        {
            return None;
        }
        match self.shell.prefs.commands.pressed(ctx, true) {
            Some(Action::Move(up)) => Some(up),
            _ => None,
        }
    }

    pub(crate) fn command_palette(&mut self, ctx: &Context) {
        if self.shell.prefs.guide.is_some() {
            self.guide_panel(ctx);
            return;
        }
        #[cfg(any(windows, test))]
        if self.migration.open {
            self.migration_dialog(ctx);
            return;
        }
        let cmd = &mut self.shell.prefs.commands;
        if let Some(index) = cmd.editing {
            if self.page != Page::Settings || self.shell.prefs.section != System {
                cmd.editing = None;
                return;
            }
            let key = ctx.input(|input| {
                input.events.iter().find_map(|event| {
                    let Event::Key {
                        key,
                        physical_key,
                        pressed: true,
                        repeat: false,
                        modifiers,
                    } = event
                    else {
                        return None;
                    };
                    (!modifiers.ctrl && !modifiers.command && !modifiers.mac_cmd)
                        .then(|| Combo::new(physical_key.unwrap_or(*key), *modifiers))
                })
            });
            if let Some(key) = key {
                if key.key == Key::Escape {
                    cmd.editing = None;
                } else if !key.reserved() {
                    cmd.assign(index, key);
                    cmd.editing = None;
                    self.save_settings();
                }
                ctx.request_repaint();
            }
            return;
        }
        let modal = ctx.memory(|m| m.top_modal_layer().is_some() || m.any_popup_open());
        if cmd.overlay.is_none() && modal {
            return;
        }
        let palette = ctx.input(|i| {
            i.events.iter().any(|event| {
                let Event::Key {
                    key,
                    physical_key,
                    pressed: true,
                    repeat: false,
                    modifiers,
                } = event
                else {
                    return false;
                };
                physical_key.unwrap_or(*key) == Key::K
                    && modifiers.command
                    && !modifiers.shift
                    && !modifiers.alt
            })
        });
        if palette {
            self.shell.mini.expand(ctx);
            if cmd.overlay.take().is_some() {
                ctx.memory_mut(|m| m.surrender_focus(Id::new("command-palette").with("search")));
                ctx.request_repaint();
                return;
            }
            cmd.overlay = Some(picker::Overlay::open());
        }
        if let Some(mut view) = cmd.overlay.take() {
            let (close, action) = view.show(self, ctx);
            if !close {
                self.shell.prefs.commands.overlay = Some(view);
            }
            if let Some(action) = action {
                self.execute_command(action);
            }
            if close {
                ctx.request_repaint();
            }
        } else if !ctx.wants_keyboard_input()
            && let Some(action) = cmd.pressed(ctx, false)
        {
            if !matches!(
                action,
                Action::Play
                    | Action::Seek(_)
                    | Action::Step(_)
                    | Action::Volume(_)
                    | Action::Mute
                    | Action::Like
                    | Action::Shuffle
            ) {
                self.shell.mini.expand(ctx);
            }
            self.execute_command(action);
            ctx.request_repaint();
        }
    }

    fn spotify_shuffle(&self) -> Option<bool> {
        self.player
            .spotify
            .as_ref()
            .filter(|s| {
                self.player.streaming()
                    && (s.remote.is_some() || s.native.as_ref().is_some_and(|s| s.connected()))
            })
            .map(|sp| sp.shuffle)
    }
    fn shuffle_active(&self) -> bool {
        self.spotify_shuffle().unwrap_or(self.player.shuffled)
    }

    pub(in crate::ui) fn toggle_mute(&mut self) {
        self.execute_command(Action::Mute);
    }

    fn execute_command(&mut self, action: Action) {
        match action {
            Action::Play => self.play_pause(),
            Action::Step(n) => self.player.step(n),
            Action::Seek(n) => {
                if let Some(t) = self.player.current()
                    && t.duration > 0.
                {
                    self.player
                        .seek((self.player.pos + n as f32).clamp(0., t.duration));
                }
            }
            Action::Volume(_) | Action::Mute => {
                let volume = self.player.volume;
                let saved = &mut self.shell.prefs.commands.last_volume;
                self.player.volume = if let Action::Volume(n) = action {
                    (volume + n as f32 / 100.).clamp(0., 1.)
                } else if volume > 0. {
                    *saved = volume;
                    0.
                } else {
                    *saved
                };
                self.player.set_volume();
                self.save_settings();
            }
            Action::Like => {
                if let Some(t) = self.player.current().cloned() {
                    let next = if t.reaction > 0 { 0 } else { 1 };
                    self.react(t, next);
                }
            }
            Action::Queue => self.show_queue(!self.shell.queue),
            Action::Full => {
                if self.player.current().is_some() {
                    self.shell.full = !self.shell.full;
                }
            }
            Action::Search => {
                self.shell.full = false;
                self.search_music();
            }
            Action::Shuffle => {
                if let Some(on) = self.spotify_shuffle()
                    && let Some(sp) = self.player.spotify.as_mut()
                {
                    sp.shuffle = !on;
                    sp.control(spotify::Control::Shuffle(!on));
                } else {
                    self.player.shuffle();
                }
            }
            Action::Editor => self.open_appearance(),
            Action::Sound => self.toggle_sound(),
            Action::Theme(mode) => {
                self.shell.mode = mode;
                self.save_settings();
            }
            Action::Mix => {
                self.player.mix["enabled"] = json!(self.player.mix["enabled"] != true);
                self.player.update_mix();
                self.save_settings();
            }
            Action::Settings(section) => self.open_settings(section),
            Action::Page(page) => {
                self.shell.full = false;
                if page == Page::Library {
                    self.select_list(lists::View::Library);
                } else {
                    self.navigate(page);
                }
                if page == Page::Search {
                    self.shell.focus_search = true;
                }
            }
            Action::Track(i) => self.player.start(vec![self.tracks[i].clone()], 0),
            Action::Playlist(i) => {
                self.shell.full = false;
                self.open_list(&self.shell.playlists[i].id.clone());
            }
            Action::Move(_) => unreachable!("queue moves are handled by the focused queue item"),
        }
    }

    pub(super) fn hotkey_options(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let keys = &mut self.shell.prefs.commands;
        let mut reset = false;
        group(ui, crate::i18n::tr("Клавиши", "Keys"), |ui| {
            for (i, (_, _, name, _, _)) in HOTKEYS.iter().enumerate() {
                let name = crate::i18n::label(name);
                let active = keys.editing == Some(i);
                let combo = if active {
                    crate::i18n::tr("Нажмите клавишу…", "Press a key…").to_string()
                } else {
                    keys.bindings[i].label()
                };
                let r = row(ui, ui.available_width(), 44.);
                let width = ui
                    .painter()
                    .layout_no_wrap(combo.clone(), font("medium", 13.), c.text)
                    .size()
                    .x
                    + 20.;
                let button = rect(r.left_center() + vec2(16., -15.), width, 30.);
                let resp = hit(ui, button, ("binding", i), crate::i18n::tr("Изменить", "Edit"));
                if resp.clicked() {
                    keys.editing = (!active).then_some(i);
                    resp.surrender_focus();
                }
                let hover = motion::hover(&resp);
                let fg = if active { c.soft } else { c.text };
                let fill = blend(c.control, c.hover, hover);
                ui.painter().rect(
                    button,
                    8,
                    fill,
                    Stroke::new(1_f32, if active { c.accent } else { c.line }),
                    StrokeKind::Inside,
                );
                ui.painter().text(
                    button.center(),
                    Align2::CENTER_CENTER,
                    &combo,
                    font("medium", 13.),
                    fg,
                );
                let start = (r.width() * 0.43).max(width + 32.);
                label(
                    ui,
                    r.left_center() + vec2(start, 0.),
                    name,
                    14.,
                    c.text,
                    r.width() - start - 12.,
                );
            }
            reset = action(
                ui,
                crate::i18n::tr("Настройки клавиш", "Keyboard settings"),
                crate::i18n::tr("Занятые сочетания поменяются местами.", "Existing shortcuts will swap places."),
                crate::i18n::tr("Сбросить", "Reset"),
                true,
            );
        });
        if reset {
            keys.bindings = Commands::default().bindings;
            keys.editing = None;
            self.save_settings();
        }
        let text = crate::i18n::tr("Нажмите на клавишу и затем новую комбинацию с Shift или Alt. Esc отменяет назначение. Alt + ← и Alt + → заняты навигацией. Перемещение в очереди работает, когда выбран трек.", "Click a key, then press a new combination with Shift or Alt. Esc cancels. Alt + ← and Alt + → are reserved for navigation. Select a track to move it in the queue.");
        let hint = wrapped(
            ui,
            text,
            FontId::proportional(13.),
            c.text,
            ui.available_width() - 32.,
            20.,
        );
        let r = row(ui, ui.available_width(), hint.size().y + 22.);
        ui.painter().galley(r.min + vec2(16., -14.), hint, c.text);
    }
}
