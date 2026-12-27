use super::super::*;
use super::BlockFrame;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
mod legacy;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(in crate::ui) enum Background {
    #[default]
    Shader,
    Cover,
    Amoled,
    Spectrum,
    Aurora,
    GradientAscii,
    NeonGlyphs,
    PatternWaves,
    MicroSlats,
}
impl Background {
    pub const ALL: [(Self, &'static str, &'static str); 9] = [
        (
            Self::Shader,
            "Текучий свет",
            "Цвета обложки меняются вместе с музыкой",
        ),
        (
            Self::Cover,
            "Размытая обложка",
            "Мягкий свет и плавное смешение цветов",
        ),
        (
            Self::Amoled,
            "AMOLED",
            "Чёрный фон с деликатным свечением на басах",
        ),
        (
            Self::Spectrum,
            "Спектр",
            "Полосы показывают энергию разных частот",
        ),
        (
            Self::Aurora,
            "Северное сияние",
            "Свет над обложкой в цветах трека",
        ),
        (Self::GradientAscii, "ASCII-градиент", "Поле символов"),
        (Self::NeonGlyphs, "Неоновые символы", "Мягкий свет"),
        (Self::PatternWaves, "Контурные волны", "Линии и контуры"),
        (Self::MicroSlats, "Микрорешётка", "Тонкая текстура"),
    ];
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(in crate::ui) enum Cover {
    #[default]
    Left,
    Right,
    Center,
    Ambient,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(in crate::ui) enum Scrubber {
    #[default]
    Bar,
    Waveform,
    Minimal,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(in crate::ui) enum Typeface {
    #[default]
    Inherit,
    System,
    Grotesk,
    Mono,
    Serif,
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(in crate::ui) struct PlayerLayout {
    pub cover_position: Cover,
    pub cover_radius: u8,
    pub controls_order: Vec<String>,
    pub hidden_blocks: Vec<String>,
    pub show_cover: bool,
    pub show_vinyl: bool,
    pub show_automix_pill: bool,
    pub show_whisper_bar: bool,
    pub show_transition_tail: bool,
    pub show_backdrop: bool,
    pub backdrop_style: Background,
    pub backdrop_reaction: u8,
    pub show_volume: bool,
    pub show_control_panel: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_room_overlay: Option<bool>,
    pub font_family: Typeface,
    pub accent: Option<String>,
}

impl Default for PlayerLayout {
    fn default() -> Self {
        Self {
            cover_position: Cover::Left,
            cover_radius: 20,
            controls_order: vec![],
            hidden_blocks: vec![],
            show_cover: true,
            show_vinyl: true,
            show_automix_pill: true,
            show_whisper_bar: false,
            show_transition_tail: true,
            show_backdrop: true,
            backdrop_style: Background::Shader,
            backdrop_reaction: 65,
            show_volume: true,
            show_control_panel: true,
            show_room_overlay: None,
            font_family: Typeface::Inherit,
            accent: None,
        }
    }
}

#[derive(Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(in crate::ui) struct AppStyle {
    pub font_family: Typeface,
    pub radius: Option<u8>,
    pub glass_blur: Option<u8>,
    pub ambient_intensity: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_room_reactions: Option<bool>,
}

#[derive(Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(in crate::ui) struct Placement {
    pub order: Vec<String>,
    pub hidden: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub hidden_items: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_family: Option<Typeface>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_volume: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_mix_controls: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_next_preview: Option<bool>,
}
impl Placement {
    pub fn visible(&self, key: &str) -> bool {
        !self
            .hidden
            .iter()
            .chain(&self.hidden_items)
            .any(|s| s == key)
    }
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(in crate::ui) struct Config {
    pub version: u8,
    pub preset: String,
    pub scrubber_style: Scrubber,
    pub layout: PlayerLayout,
    pub app: AppStyle,
    pub home: Placement,
    pub wave: Placement,
    pub sidebar: Placement,
    pub dock: Placement,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<super::blocks::CustomBlock>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub frames: BTreeMap<Area, BTreeMap<String, BlockFrame>>,
    pub custom_vars: BTreeMap<String, String>,
    pub custom_css: String,
    pub css_enabled: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: 2,
            preset: "studio".into(),
            scrubber_style: Scrubber::Bar,
            layout: PlayerLayout::default(),
            app: AppStyle::default(),
            home: Placement::default(),
            wave: Placement::default(),
            sidebar: Placement::default(),
            dock: Placement::default(),
            blocks: Vec::new(),
            frames: BTreeMap::new(),
            custom_vars: BTreeMap::new(),
            custom_css: String::new(),
            css_enabled: true,
        }
    }
}

pub(in crate::ui) const PRESETS: [(&str, &str); 6] = [
    ("studio", "MORA Studio"),
    ("yandex-clean", "Чистая полоса"),
    ("vinyl-club", "Винил-клуб"),
    ("minimal", "Минимал"),
    ("neon-studio", "Неоновая студия"),
    ("warm-analog", "Тёплый аналог"),
];

#[derive(
    Clone, Copy, Default, Debug, Hash, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub(in crate::ui) enum Area {
    #[default]
    Player,
    Home,
    Wave,
    Sidebar,
    Dock,
}
impl Area {
    pub const ALL: [(Area, &'static str); 5] = [
        (Self::Player, "Полный плеер"),
        (Self::Home, "Главная"),
        (Self::Wave, "Моя волна"),
        (Self::Sidebar, "Боковое меню"),
        (Self::Dock, "Нижний плеер"),
    ];
    pub fn blocks(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Self::Player => &[
                ("meta", "Название, артист и альбом"),
                ("automix", "AutoMix"),
                ("scrubber", "Полоса прогресса"),
                ("transport", "Кнопки воспроизведения"),
                ("extras", "Действия с треком и громкость"),
                ("next", "Следующий трек"),
            ],
            Self::Home => &[
                ("greeting", "Приветствие и поиск"),
                ("featured", "Продолжить прослушивание"),
                ("waveShortcut", "Карточка Моей волны"),
                ("recent", "Недавнее прослушивание"),
                ("forYou", "Для тебя"),
                ("shortcuts", "Быстрые ссылки"),
                ("liked", "Любимое"),
                ("playlists", "Плейлисты"),
                ("albums", "Альбомы"),
                ("forgotten", "Давно не звучали"),
                ("import", "Добавление музыки"),
            ],
            Self::Wave => &[
                ("source", "Источник"),
                ("tuning", "Настроить звучание"),
                ("onAir", "В эфире"),
                ("upNext", "На подходе"),
                ("about", "Как собирается подборка"),
            ],
            Self::Sidebar => &[
                ("primary", "Главная, поиск и Волна"),
                ("library", "Коллекция, любимое и статистика"),
                ("playlists", "Список плейлистов"),
            ],
            Self::Dock => &[
                ("track", "Обложка и текущий трек"),
                ("playback", "Воспроизведение и прогресс"),
                ("tools", "Очередь и действия"),
            ],
        }
    }
}

impl Config {
    pub fn parts(&mut self, area: Area) -> (&mut Vec<String>, &mut Vec<String>) {
        let place = match area {
            Area::Player => {
                return (
                    &mut self.layout.controls_order,
                    &mut self.layout.hidden_blocks,
                );
            }
            Area::Home => &mut self.home,
            Area::Wave => &mut self.wave,
            Area::Sidebar => &mut self.sidebar,
            Area::Dock => &mut self.dock,
        };
        (&mut place.order, &mut place.hidden)
    }

    pub fn normalize(&mut self) {
        self.normalize_blocks();
        self.normalize_frames();
        self.version = 2;
        self.layout.cover_radius = self.layout.cover_radius.min(36);
        self.layout.backdrop_reaction = self.layout.backdrop_reaction.min(100);
        self.app.radius = self.app.radius.map(|r| r.min(36));
        self.app.glass_blur = self.app.glass_blur.map(|r| r.min(32));
        self.app.ambient_intensity = self.app.ambient_intensity.map(|v| v.min(100));
        for (area, _) in Area::ALL {
            let mut ids: Vec<_> = area
                .blocks()
                .iter()
                .map(|(key, _)| key.to_string())
                .collect();
            ids.extend(
                self.blocks
                    .iter()
                    .filter(|b| b.area == area)
                    .map(|b| b.id.clone()),
            );
            let (order, hidden) = self.parts(area);
            let mut keys = vec![];
            for key in order.iter().chain(&ids) {
                if ids.contains(key) && !keys.contains(key) {
                    keys.push(key.clone());
                }
            }
            *order = keys;
            hidden.retain(|k| order.contains(k));
            hidden.sort();
            hidden.dedup();
            if hidden.len() == order.len() {
                hidden.clear();
            }
        }
    }

    pub fn use_preset(&mut self, id: &str) {
        self.preset = id.into();
        let mut layout = PlayerLayout {
            accent: self.layout.accent.clone(),
            ..Default::default()
        };
        self.scrubber_style = Scrubber::Bar;
        match id {
            "yandex-clean" => {
                layout.cover_position = Cover::Center;
                layout.show_vinyl = false;
                layout.cover_radius = 18;
                layout.font_family = Typeface::System;
            }
            "vinyl-club" => {
                layout.cover_radius = 24;
                layout.font_family = Typeface::Grotesk;
                self.scrubber_style = Scrubber::Waveform;
            }
            "minimal" => {
                layout.cover_position = Cover::Ambient;
                layout.show_vinyl = false;
                layout.cover_radius = 28;
                layout.show_volume = false;
                layout.show_backdrop = false;
                layout.show_automix_pill = false;
                layout.show_control_panel = false;
                layout.font_family = Typeface::System;
                self.scrubber_style = Scrubber::Minimal;
            }
            "neon-studio" => {
                layout.cover_position = Cover::Center;
                layout.cover_radius = 22;
                layout.font_family = Typeface::Grotesk;
                layout.show_vinyl = false;
                self.scrubber_style = Scrubber::Waveform;
            }
            "warm-analog" => {
                layout.cover_radius = 12;
                layout.backdrop_style = Background::Cover;
                layout.font_family = Typeface::Serif;
            }
            _ => {}
        }
        if matches!(
            id,
            "yandex-clean" | "minimal" | "vinyl-club" | "neon-studio"
        ) {
            layout.controls_order = ["meta", "scrubber", "transport", "automix", "extras", "next"]
                .map(String::from)
                .to_vec();
            if matches!(id, "yandex-clean" | "minimal") {
                layout.controls_order.swap(3, 4);
            }
        }
        self.layout = layout;
        self.normalize();
    }

    pub fn palette(&self, mode: Mode, art: Color32, full: bool, home: bool) -> Palette {
        let theme = mode;
        let mode = if full && mode == Mode::Light {
            Mode::Dark
        } else {
            mode
        };
        let mut p = mode.palette(art);
        let mut vars = self.custom_vars.clone();
        super::css::apply(self, &mut vars, Some(theme), full, home);
        let accent = if full {
            self.layout.accent.as_deref()
        } else if home {
            self.home.accent.as_deref()
        } else {
            None
        };
        p.customize(&vars, accent);
        let radius = |name| {
            vars.get(name)
                .and_then(|v| v.parse::<u8>().ok())
                .map(|r| r.min(36))
        };
        p.radius = radius("--mora-radius").or(self.app.radius);
        p.cover_radius = radius("--radius-art").unwrap_or(self.layout.cover_radius);
        if let Some(power) = self.app.ambient_intensity {
            p.ambient = power;
        }
        p
    }
}
