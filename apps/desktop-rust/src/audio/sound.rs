use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    Economy,
    #[default]
    High,
    Lossless,
}

impl Quality {
    // Prefer the best stream within the data budget, or the smallest offered
    // above it. A missing bitrate must never win over a known one.
    pub fn rank(self, bits_per_second: u64) -> (bool, u64) {
        match (self, bits_per_second) {
            (_, 0) => (false, 0),
            (Self::Economy, n) if n > 96_000 => (false, u64::MAX - n),
            (_, n) => (true, n),
        }
    }
}

#[derive(Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tone {
    pub enabled: bool,
    pub gains: [f64; 10],
    pub preamp_db: f64,
    pub balance: f64,
    pub mono: bool,
    pub reverb_mix: f64,
    auto_headroom: bool,
}

#[derive(Clone, PartialEq, Serialize)]
pub struct Preset {
    pub name: String,
    pub gains: [f64; 10],
}

#[derive(Clone, Copy, PartialEq, Serialize)]
pub struct Playback {
    pub speed: f64,
    pub semitones: f64,
}
#[derive(Clone, Copy, PartialEq, Serialize)]
pub struct Mode {
    #[serde(flatten)]
    pub playback: Playback,
    #[serde(rename = "reverbMix")]
    pub room: f64,
}
#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sound {
    pub quality: Quality,
    pub output_device: String,
    pub device_profiles: BTreeMap<String, Tone>,
    pub tone: Tone,
    pub presets: Vec<Preset>,
    pub playback: Playback,
    pub mode: Option<Mode>,
}

pub const MODES: [(&str, Mode); 5] = [
    ("Slowed", Mode::new(0.89, -2., 0.)),
    ("Slowed + Reverb", Mode::new(0.84, -3., 0.24)),
    ("Sped Up", Mode::new(1.12, 2., 0.)),
    ("Nightcore", Mode::new(1.19, 3., 0.)),
    ("Reverb", Mode::new(1., 0., 0.30)),
];
pub const PRESETS: [(&str, [f64; 10]); 5] = [
    ("Ровно", [0.; 10]),
    ("Больше баса", [4., 3.5, 2.5, 1., 0., 0., 0., 0., 0., 0.]),
    ("Вокал", [-1.5, -1., 0., 0.5, 1.5, 2.5, 2.5, 1.5, 0., -0.5]),
    (
        "Тихое прослушивание",
        [3., 2.5, 1.5, 0., 0., 0., 0., 0.5, 1.5, 2.],
    ),
    (
        "Электроника",
        [3.5, 3., 1., 0., -1., -0.5, 0.5, 1.5, 2.5, 2.],
    ),
];

fn number(v: &Value, min: f64, max: f64) -> f64 {
    v.as_f64().unwrap_or(0.).clamp(min, max)
}
fn rounded(v: f64, scale: f64) -> f64 {
    (v * scale + 0.5).floor() / scale
}
fn gains(v: &Value) -> [f64; 10] {
    std::array::from_fn(|i| rounded(number(&v["gains"][i], -12., 12.), 10.))
}
impl Mode {
    pub const fn new(speed: f64, semitones: f64, room: f64) -> Self {
        Self {
            playback: Playback { speed, semitones },
            room,
        }
    }
}
impl Playback {
    fn read(v: &Value) -> Self {
        Self {
            speed: rounded(v["speed"].as_f64().unwrap_or(1.).clamp(0.8, 1.2), 100.),
            semitones: rounded(number(&v["semitones"], -6., 6.), 2.),
        }
    }
}
impl Tone {
    fn read(t: &Value) -> Self {
        Self {
            enabled: t["enabled"] == true,
            gains: gains(t),
            preamp_db: number(&t["preampDb"], -12., 6.),
            mono: t["mono"] == true,
            balance: number(&t["balance"], -1., 1.),
            reverb_mix: number(&t["reverbMix"], 0., 0.35),
            auto_headroom: t["autoHeadroom"] == true,
        }
    }
}

impl Sound {
    pub fn select_device(&mut self, device: &str) {
        self.output_device = device.into();
        if let Some(tone) = self.device_profiles.get(device) {
            self.tone = tone.clone();
        }
    }

    pub fn read(raw: &Value) -> Self {
        let m = &raw["mode"];
        Self {
            quality: serde_json::from_value(raw["quality"].clone()).unwrap_or(
                if raw["hires"] == true {
                    Quality::Lossless
                } else {
                    Quality::High
                },
            ),
            output_device: raw["outputDevice"].as_str().unwrap_or_default().into(),
            device_profiles: raw["deviceProfiles"]
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(_, profile)| profile.is_object())
                .map(|(name, profile)| (name.clone(), Tone::read(profile)))
                .collect(),
            tone: Tone::read(&raw["tone"]),
            presets: raw["presets"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| {
                    let name: String = p["name"].as_str()?.trim().chars().take(40).collect();
                    (!name.is_empty()).then(|| Preset {
                        name,
                        gains: gains(p),
                    })
                })
                .take(16)
                .collect(),
            playback: Playback::read(&raw["playback"]),
            mode: (m["speed"].is_number()
                && m["semitones"].is_number()
                && m["reverbMix"].is_number())
            .then(|| Mode {
                playback: Playback::read(m),
                room: number(&m["reverbMix"], 0., 0.35),
            }),
        }
    }

    pub(super) fn effective_tone(&self) -> Value {
        let mut tone = self.tone.clone();
        if let Some(mode) = self.mode {
            // A listening mode must never re-enable a bypassed EQ.
            if tone.enabled || mode.room > 0. {
                if !tone.enabled {
                    tone = Tone::default();
                }
                tone.enabled = true;
                tone.reverb_mix = mode.room;
                tone.preamp_db = (tone.preamp_db - 15. * (1. - mode.room).log10()).min(6.);
            }
        }
        json!(tone)
    }

    pub(super) fn commands(&self) -> Vec<Value> {
        let playback = self.mode.map_or(self.playback, |m| m.playback);
        vec![
            json!({"cmd":"tone","settings":self.effective_tone()}),
            json!({"cmd":"playback","settings":playback}),
        ]
    }
}

#[test]
fn quality_is_portable_and_reads_legacy_hires() {
    for (mode, quality) in [
        ("economy", Quality::Economy),
        ("high", Quality::High),
        ("lossless", Quality::Lossless),
    ] {
        let sound = Sound::read(&json!({"quality":mode, "hires":true}));
        assert_eq!(sound.quality, quality);
        assert_eq!(json!(sound)["quality"], mode);
    }
    assert_eq!(
        Sound::read(&json!({"hires":true})).quality,
        Quality::Lossless
    );
    assert_eq!(
        Sound::read(&json!({"quality":"bad"})).quality,
        Quality::High
    );
    assert_eq!(Sound::read(&Value::Null).quality, Quality::High);
}

#[test]
fn listener_modes_keep_altered_eq_bypassed_and_restore_the_listener_settings() {
    let mut s = Sound::read(
        &json!({"tone":{"gains":[12,-13,-2.25],"preampDb":5.5,"autoHeadroom":true},
        "presets":[{"name":" "},{"name":"  любимое  ","gains":[-20]}],"playback":{"speed":1.45,"semitones":-2.25}}),
    );
    assert_eq!(s.presets.len(), 1);
    assert_eq!(s.presets[0].name, "любимое");
    assert_eq!(s.presets[0].gains[0], -12.);
    s.mode = Some(MODES[1].1);
    let cmd = s.commands();
    assert_eq!(cmd[0]["settings"]["gains"][0], 0.);
    assert_eq!(cmd[0]["settings"]["reverbMix"], 0.24);
    assert_eq!(cmd[1]["settings"]["speed"], 0.84);
    assert!(
        (cmd[0]["settings"]["preampDb"].as_f64().unwrap() + 15. * 0.76f64.log10()).abs() < 1e-10
    );
    assert!(Sound::read(&json!(&s)) == s);
    s.mode = None;
    s.tone.enabled = true;
    let cmd = s.commands();
    assert_eq!(cmd[0]["settings"]["gains"][0], 12.);
    assert_eq!(cmd[0]["settings"]["preampDb"], 5.5);
    assert_eq!(cmd[1]["settings"]["speed"], 1.2);
    assert_eq!(cmd[1]["settings"]["semitones"], -2.);
}

#[test]
fn profiles_follow_outputs_without_changing_user_playback_or_modes() {
    let mut s = Sound::read(&json!({
        "playback":{"speed":1.1},
        "deviceProfiles":{"":{"balance":0.2},"USB":{"mono":true,"gains":[14,-13]}}
    }));
    s.mode = Some(MODES[2].1);
    s.select_device("USB");
    assert_eq!(s.tone.gains[..2], [12., -12.]);
    assert!(s.tone.mono);
    assert!(Sound::read(&json!(&s)) == s);
    s.select_device("New headphones");
    assert!(s.tone.mono);
    s.select_device("");
    assert!(!s.tone.mono);
    assert_eq!(s.tone.balance, 0.2);
    assert_eq!(s.playback.speed, 1.1);
    assert!(s.mode == Some(MODES[2].1));
}
