use super::*;
use crate::i18n::automix;
use store::statistics::Transition;

#[derive(Default)]
pub(super) struct Log {
    revision: Option<u64>,
    entries: Vec<Transition>,
    selected: Option<(bool, i64)>,
    expanded: bool,
    details: bool,
}

impl Mora {
    pub(super) fn diagnostics(&mut self, ui: &mut Ui) {
        let c = palette(ui.ctx());
        let w = ui.available_width();
        let data = &mut self.shell.prefs.diagnostics;
        if data.revision != Some(self.store.changes()) {
            data.revision = Some(self.store.changes());
            match self.store.recent_transitions() {
                Ok(entries) => data.entries = entries,
                Err(e) => self.player.error = e.to_string(),
            }
            if data
                .selected
                .is_some_and(|key| !data.entries.iter().any(|e| (e.native, e.id) == key))
            {
                data.selected = None;
            }
        }
        let current = self
            .player
            .local
            .as_ref()
            .and_then(audio::Session::next_plan);
        let total = self
            .tracks
            .iter()
            .filter(|t| audio::Scan::eligible(t))
            .count();
        let missing = self
            .tracks
            .iter()
            .filter(|t| audio::Scan::eligible(t) && t.features.is_none())
            .count();
        let active = self
            .player
            .local
            .as_ref()
            .and_then(audio::Session::active_plan)
            .is_some();
        let status = if active {
            crate::i18n::tr("Идёт сейчас", "In progress")
        } else if current.is_some() {
            crate::i18n::tr("Запланирован", "Scheduled")
        } else {
            crate::i18n::tr("Последний", "Last")
        };
        let find = |id: &Value| {
            self.player
                .queue
                .iter()
                .chain(&self.tracks)
                .find(|t| id == t.id.as_str())
        };
        let from_to = |plan: &Value| match (find(&plan["fromTrackId"]), find(&plan["toTrackId"])) {
            (Some(a), Some(b)) => format!("{} → {}", a.title, b.title),
            _ => discord::style(plan).to_owned(),
        };

        ui.scope(|ui| {
            ui.set_width(w.min(760.));
            summary(ui, &self.player, total, missing, current);
        });
        ui.add_space(32.);
        let r = row(ui, w, 26.);
        bold(
            ui,
            r.left_center() + vec2(2., -4.),
            crate::i18n::tr("Переходы", "Transitions"),
            13.,
            c.text,
            w,
        );
        ui.scope(|ui| {
            ui.spacing_mut().item_spacing = Vec2::splat(7.);
            ui.horizontal_wrapped(|ui| {
                if chip(ui, status, "latest", data.selected.is_none()) {
                    data.selected = None;
                }
                let count = if data.expanded { 30 } else { 3 };
                for entry in data.entries.iter().take(count) {
                    let key = Some((entry.native, entry.id));
                    if chip(ui, &from_to(&entry.plan), key, data.selected == key) {
                        data.selected = key;
                    }
                }
                if data.entries.len() > 3 {
                    let more = if data.expanded {
                        crate::i18n::tr("Свернуть историю", "Collapse history").into()
                    } else {
                        crate::i18n::format_tr!("Ещё {}", "{} more", data.entries.len() - 3)
                    };
                    if chip(ui, &more, "extend", false) {
                        data.expanded = !data.expanded;
                    }
                }
            });
        });
        ui.add_space(16.);
        let item = match data.selected {
            Some(key) => data.entries.iter().find(|e| (e.native, e.id) == key),
            None if current.is_none() => data.entries.first(),
            _ => None,
        };
        let chosen = item
            .map(|e| &e.plan)
            .or(current)
            .or_else(|| self.player.last_transition.as_ref().map(|(_, plan)| plan));
        let mut preview = None;
        let mut destination = None;
        let mut library = false;
        if let Some(plan) = chosen {
            let pair = [find(&plan["fromTrackId"]), find(&plan["toTrackId"])];
            if let [Some(a), Some(b)] = pair
                && a.available
                && b.available
                && a.source.mixable()
                && b.source.mixable()
            {
                let r = row(ui, w, 52.);
                let button = rect(r.left_center() - vec2(0., 21.), 208., 42.);
                if solid_button(
                    ui,
                    button,
                    "listen-pair",
                    icon::PLAY,
                    crate::i18n::tr("Послушать переход", "Preview transition"),
                    true,
                    true,
                ) {
                    let start = (plan["aExit"].as_f64().unwrap_or_default() - 8.).max(0.) as f32;
                    preview = Some((vec![a.clone(), b.clone()], start));
                }
                let hint = wrapped(
                    ui,
                    crate::i18n::tr("Переход пересчитается с текущими настройками. Очередь заменится этими двумя треками.", "The transition will be recalculated with your current settings. These two tracks will replace the queue."),
                    FontId::proportional(13.),
                    c.text,
                    (w - 224.).min(488.),
                    17.,
                );
                ui.painter().galley(
                    r.left_center() + vec2(224., -hint.size().y / 2.),
                    hint,
                    c.text,
                );
                ui.add_space(16.);
            }
            let title = from_to(plan);
            let mut rating = None;
            group(ui, &title, |ui| {
                transition(ui, plan, &self.store, pair);
                if let Some(entry) = item {
                    if entry.native {
                        rating = rate(ui, entry).map(|(vote, reason)| (entry.id, vote, reason));
                    } else {
                        setting(
                            ui,
                            crate::i18n::tr("Из прежней версии MORA", "From an earlier MORA version"),
                            crate::i18n::tr("Переход доступен только для просмотра.", "This transition is read-only."),
                            0.,
                        );
                    }
                }
            });
            if data.details {
                group(ui, crate::i18n::tr("Параметры перехода", "Transition settings"), |ui| {
                    plan_info(ui, plan)
                });
            }
            if let Some((id, vote, reason)) = rating {
                if let Err(e) = self.store.rate(id, vote, reason) {
                    self.player.error = e.to_string();
                } else {
                    self.player.update_mix();
                }
            }
        } else {
            let empty = row(ui, w, 186.);
            let center = empty.center();
            ui.painter().text(
                center - vec2(0., 57.),
                Align2::CENTER_CENTER,
                crate::i18n::tr("Послушайте пару треков", "Listen to a couple of tracks"),
                font("bold", 22.),
                c.primary,
            );
            let text = crate::i18n::tr("Выберите музыку в медиатеке и включите AutoMix. Здесь появятся выбранные точки входа и выхода, волны треков и причины перехода.", "Choose music in your library and enable AutoMix. Entry and exit points, waveforms and the reasons for each transition will appear here.");
            let galley = wrapped(
                ui,
                text,
                FontId::proportional(14.),
                c.text,
                w.min(526.),
                20.,
            );
            ui.painter()
                .galley(center - vec2(galley.size().x / 2., 32.), galley, c.text);
            let open = Rect::from_center_size(center + vec2(0., 60.), vec2(192., 42.));
            library = solid_button(ui, open, "open-tracks", "", crate::i18n::tr("Открыть медиатеку", "Open library"), true, true);
        }
        ui.add_space(16.);
        ui.set_width(w.min(760.));
        let more = if data.details {
            crate::i18n::tr("Свернуть", "Minimize")
        } else {
            crate::i18n::tr("Показать", "Show")
        };
        if action(
            ui,
            crate::i18n::tr("Технические подробности", "Technical details"),
            crate::i18n::tr("Аудиодвижок, состояние очереди и версии анализа.", "Audio engine, queue status and analysis versions."),
            more,
            true,
        ) {
            data.details = !data.details;
        }
        if data.details {
            group(ui, crate::i18n::tr("Воспроизведение", "Playback"), |ui| {
                let decoder = if self.player.streaming() {
                    if self.player.native().is_some() {
                        crate::i18n::tr("Spotify · встроенный плеер", "Spotify · built-in player")
                    } else {
                        "Spotify Connect"
                    }
                } else if self.player.local.is_some() {
                    crate::i18n::tr("Аудиодвижок MORA", "MORA audio engine")
                } else {
                    crate::i18n::tr("Нет воспроизведения", "Nothing playing")
                };
                setting(
                    ui,
                    decoder,
                    &crate::i18n::format_tr!("В очереди · {}", "Queued · {}", home::count_text(self.player.queue.len())),
                    0.,
                );
                let details = crate::i18n::format_tr!("Анализатор {} · планировщик {}\nГотово {} из {total} · в очереди {}", "Analyzer {} · planner {}\nDone {} of {total} · queued {}",
                    library::ANALYZER,
                    mora_audio::plan::VERSION,
                    total - missing,
                    self.scan.waiting(missing)
                );
                if action(
                    ui,
                    if self.scan.busy() {
                        crate::i18n::tr("Идёт анализ", "Analyzing")
                    } else {
                        crate::i18n::tr("Анализ звука", "Audio analysis")
                    },
                    &details,
                    crate::i18n::tr("Доанализировать", "Finish analysis"),
                    missing > 0,
                ) {
                    self.scan.request(&self.tracks, false);
                }
                let discord = if self.discord.settings.discord_rpc {
                    self.discord.status()
                } else {
                    crate::i18n::tr("Отключён", "Off")
                };
                if action(ui, "Discord Rich Presence", discord, crate::i18n::tr("Настроить", "Configure"), true) {
                    destination = Some(Section::Discord);
                }
                if action(
                    ui,
                    "AutoMix",
                    crate::i18n::tr("Параметры переходов, стили и ограничения.", "Transition settings, styles and limits."),
                    crate::i18n::tr("Настроить", "Configure"),
                    true,
                ) {
                    destination = Some(Section::Transitions);
                }
            });
        }
        if let Some((pair, start)) = preview {
            data.selected = None;
            self.player.start_at(pair, 0, start);
        }
        if let Some(section) = destination {
            self.open_settings(section);
        } else if library {
            self.open_tab(collection::Tab::Tracks);
        }
    }
}

fn chip(ui: &mut Ui, text: &str, key: impl std::hash::Hash, selected: bool) -> bool {
    let c = palette(ui.ctx());
    let width = ui
        .painter()
        .layout_no_wrap(text.into(), font("medium", 13.), c.primary)
        .size()
        .x
        + 28.;
    let r = row(ui, width.min(223.), 34.);
    let resp = hit(ui, r, ("transition", key), text);
    let active = motion::toggle(ui.ctx(), resp.id.with("active"), selected, 0.16);
    let color = blend(
        blend(c.control, c.hover, motion::hover(&resp)),
        c.accent,
        active,
    );
    ui.painter().rect_filled(r, 17, color);
    medium(
        ui,
        r.left_center() + vec2(14., 0.),
        text,
        13.,
        blend(c.text, c.on_accent, active),
        r.width() - 26.,
    );
    resp.clicked()
}

fn summary(
    ui: &mut Ui,
    player: &crate::Playback,
    total: usize,
    missing: usize,
    plan: Option<&Value>,
) {
    let c = palette(ui.ctx());
    let warning = !player.error.is_empty();
    let mut checks = vec![];
    if warning {
        checks.push((icon::WARNING_CIRCLE, c.glow, player.error.clone()));
    }
    if player.mix["enabled"] != true {
        checks.push((icon::INFO, c.muted, crate::i18n::tr("AutoMix выключен в настройках.", "AutoMix is off in settings.").into()));
    }
    if player.streaming() {
        checks.push((
            icon::INFO,
            c.muted,
            crate::i18n::tr("Spotify управляет потоком напрямую.", "Spotify controls the stream directly.").into(),
        ));
    }
    if missing > 0 {
        checks.push((
            icon::INFO,
            c.muted,
            crate::i18n::format_tr!("Осталось проанализировать {}. Пока анализ не готов, переходы проще.", "{} left to analyze. Transitions are simpler until analysis finishes.",
                home::count_text(missing)
            ),
        ));
    } else if total > 0 {
        checks.push((
            icon::CHECK_CIRCLE,
            c.soft,
            crate::i18n::tr("Все доступные файлы проанализированы.", "All available files analyzed.").into(),
        ));
    } else {
        checks.push((
            icon::INFO,
            c.muted,
            crate::i18n::tr("Нет локальных файлов для анализа.", "No local files to analyze.").into(),
        ));
    }
    if let Some(plan) = plan {
        if let Some(reason) = plan["fallbackReason"].as_str() {
            let reason = automix::reason(reason);
            checks.push((icon::INFO, c.muted, crate::i18n::format_tr!("Переход упрощён · {reason}", "Simplified transition · {reason}")));
        } else if let Some(confidence) = plan["confidence"].as_f64() {
            checks.push((
                icon::CHECK_CIRCLE,
                c.soft,
                crate::i18n::format_tr!("Переход рассчитан, уверенность {:.0} %.", "Transition calculated with {:.0}% confidence.", confidence * 100.),
            ));
        }
    }
    let heading = if warning {
        crate::i18n::tr("Есть что проверить", "Needs attention")
    } else if checks.iter().any(|c| c.0 == icon::INFO) {
        crate::i18n::tr("Всё работает", "All systems working")
    } else {
        crate::i18n::tr("Всё в порядке", "All clear")
    };
    Frame::NONE
        .fill(c.card)
        .corner_radius(c.radius.unwrap_or(20))
        .inner_margin(Margin::symmetric(19, 17))
        .stroke(Stroke::new(1_f32, c.line))
        .show(ui, |ui| {
            let w = ui.available_width();
            let r = row(ui, w, 46.);
            let icon = if warning {
                icon::WARNING_CIRCLE
            } else {
                checks[0].0
            };
            symbol(
                ui,
                r.left_center() + vec2(15., 0.),
                icon,
                30.,
                if warning { c.glow } else { c.soft },
                true,
            );
            medium(ui, r.min + vec2(44., 13.), heading, 20., c.primary, w - 44.);
            label(
                ui,
                r.min + vec2(44., 37.),
                crate::i18n::tr("Коротко о звуке и переходах прямо сейчас.", "A quick look at your current audio and transitions."),
                13.,
                c.muted,
                w - 44.,
            );
            ui.add_space(14.);
            for (ico, fg, text) in checks {
                let text = wrapped(
                    ui,
                    &text,
                    FontId::proportional(14.),
                    c.primary,
                    w - 28.,
                    21.,
                );
                let r = row(ui, w, text.size().y + 20.);
                ui.painter()
                    .hline(r.x_range(), r.top(), Stroke::new(1_f32, c.line));
                symbol(ui, r.min + vec2(9., 20.), ico, 18., fg, true);
                ui.painter().galley(r.min + vec2(28., 10.), text, c.primary);
            }
        });
}

fn rate(ui: &mut Ui, item: &Transition) -> Option<(Option<&'static str>, Option<&'static str>)> {
    let choice = match item.rating.as_deref() {
        Some("good") => 1,
        Some("bad") => {
            2 + store::REASONS
                .iter()
                .position(|reason| Some(*reason) == item.reason.as_deref())
                .map_or(0, |i| i + 1)
        }
        _ => 0,
    };
    let mut options = vec![(0, crate::i18n::tr("Без оценки", "Unrated")), (1, crate::i18n::tr("Понравился", "Liked it")), (2, crate::i18n::tr("Не понравился", "Disliked it"))];
    options.extend(
        store::REASONS
            .into_iter()
            .enumerate()
            .map(|(i, name)| (i + 3, crate::i18n::label(name))),
    );
    let chosen = super::choice(
        ui,
        crate::i18n::tr("Оценить переход", "Rate transition"),
        crate::i18n::tr("MORA учтёт оценку при следующем подборе.", "MORA will use your rating when choosing the next transition."),
        choice,
        &options,
        true,
    )?;
    Some(match chosen {
        0 => (None, None),
        1 => (Some("good"), None),
        2 => (Some("bad"), None),
        i => (Some("bad"), Some(store::REASONS[i - 3])),
    })
}

fn transition(ui: &mut Ui, plan: &Value, db: &store::Store, pair: [Option<&Track>; 2]) {
    let secs = |key: &str| plan[key].as_f64().unwrap_or_default() as f32;
    let desc = crate::i18n::format_tr!("Выход {} · вход {} · длительность {:.1} с", "Exit {} · entry {} · duration {:.1} s",
        time(secs("aExit")),
        time(secs("bEntry")),
        secs("duration")
    );
    setting(ui, discord::style(plan), &desc, 0.);
    let beat = &plan["beatAlign"];
    if let (Some(a), Some(b)) = (beat["bpmA"].as_f64(), beat["bpmB"].as_f64()) {
        let mut tempo = format!("{a:.1} → {b:.1} BPM");
        if let Some(rate) = beat["stretchPercent"].as_f64() {
            tempo += &crate::i18n::format_tr!(" · изменение темпа {rate:.1} %", " · tempo change {rate:.1}%");
        }
        setting(ui, crate::i18n::tr("Сведение по ритму", "Beat matching"), &tempo, 0.);
    }
    if let Some(reason) = plan["fallbackReason"].as_str().filter(|s| !s.is_empty()) {
        setting(ui, crate::i18n::tr("Причина упрощения", "Why it was simplified"), &automix::reason(reason), 0.);
    }
    if secs("duration") > 0. {
        for (i, t) in pair.into_iter().enumerate() {
            waveform(ui, plan, db, t, i == 1);
        }
        ui.add_space(12.);
    }
}

fn plan_info(ui: &mut Ui, plan: &Value) {
    let value = |k: &str| plan[k].as_f64().unwrap_or_default();
    let confidence = format!("{:.0} %", value("confidence") * 100.);
    setting(ui, crate::i18n::tr("Уверенность", "Confidence"), &confidence, 0.);
    let times = crate::i18n::format_tr!("Выход A {:.3} с · вход B {:.3} с · смена {:.2} с · пауза {:.2} с", "A exit {:.3} s · B entry {:.3} s · switch {:.2} s · pause {:.2} s",
        value("aExit"),
        value("bEntry"),
        value("swapAt"),
        value("gap")
    );
    setting(ui, crate::i18n::tr("Точки перехода", "Cue points"), &times, 0.);
    if let (Some(a), Some(b)) = (plan["keyInfo"]["a"].as_str(), plan["keyInfo"]["b"].as_str()) {
        let label = automix::label(plan["keyInfo"]["label"].as_str().unwrap_or_default());
        setting(ui, crate::i18n::tr("Тональность", "Key"), &format!("{a} → {b}  {label}"), 0.);
    }
    let gain = crate::i18n::format_tr!("A {:+.1} дБ · B {:+.1} дБ", "A {:+.1} dB · B {:+.1} dB", value("gainA"), value("gainB"));
    setting(ui, crate::i18n::tr("Громкость", "Volume"), &gain, 0.);
    for (field, title) in [("tempoA", crate::i18n::tr("Карта темпа A", "Tempo map A")), ("tempoB", crate::i18n::tr("Карта темпа B", "Tempo map B"))]
    {
        if let Some(points) = plan[field].as_array().filter(|v| !v.is_empty()) {
            let map = points
                .iter()
                .filter_map(|p| Some(crate::i18n::format_tr!("{:.1} с ×{:.4}", "{:.1} s ×{:.4}", p[0].as_f64()?, p[1].as_f64()?)))
                .collect::<Vec<_>>()
                .join(" → ");
            setting(ui, title, &map, 0.);
        }
    }
    if let Some(reasons) = plan["reasons"].as_array().filter(|v| !v.is_empty()) {
        let reasons = reasons
            .iter()
            .filter_map(Value::as_str)
            .map(automix::reason)
            .collect::<Vec<_>>()
            .join("\n");
        setting(ui, crate::i18n::tr("Причины выбора", "Why this transition"), &reasons, 0.);
    }
    if action(
        ui,
        crate::i18n::tr("План перехода", "Transition plan"),
        crate::i18n::tr("Точки, темп и автоматизация обеих дек.", "Cue points, tempo and automation for both decks."),
        crate::i18n::tr("Скопировать JSON", "Copy JSON"),
        true,
    ) {
        ui.ctx()
            .copy_text(serde_json::to_string_pretty(plan).unwrap());
    }
}

#[derive(Default)]
struct Chart {
    peaks: Vec<f32>,
    gain: Vec<[f64; 2]>,
    low: Vec<[f64; 2]>,
    mid: Vec<[f64; 2]>,
    beats: Vec<f32>,
    downbeats: Vec<f32>,
    phrases: Vec<f32>,
}

// Each deck's tempo automation maps output time back to its own source clock.
// Cache the projection so even a long analysis only needs parsing once.
fn chart(plan: &Value, analysis: Option<&Value>, incoming: bool) -> Chart {
    let secs = |key: &str| plan[key].as_f64().unwrap_or_default();
    let span = secs("duration") + secs("gap") + 16.;
    let offset = if !incoming {
        0.
    } else if secs("gap") > 0. {
        span - 16.
    } else {
        secs("bDelay")
    };
    let cue = if incoming {
        secs("bEntry")
    } else {
        secs("aExit")
    };
    let deck = if incoming { "B" } else { "A" };
    let mut out = Chart::default();
    for lane in plan["automation"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|l| l["deck"] == deck)
    {
        let curve = match lane["lane"].as_str() {
            Some("gain") => &mut out.gain,
            Some("low") => &mut out.low,
            Some("mid") if incoming => &mut out.mid,
            _ => continue,
        };
        *curve = serde_json::from_value(lane["points"].clone()).unwrap_or_default();
        for p in curve {
            p[0] = (p[0] + offset + 8.) / span;
        }
    }
    let Some(an) = analysis else { return out };
    let speed = &plan[if incoming { "tempoB" } else { "tempoA" }];
    let map: Vec<[f64; 2]> = serde_json::from_value(speed.clone()).unwrap_or_default();
    let rate = an["curves"]["rate"].as_f64().unwrap_or_default();
    let Some(samples) = an["peaks"].as_array() else {
        return out;
    };
    let loop_a = &plan["loopA"];
    let start = loop_a["start"].as_f64().unwrap_or_default();
    let end = loop_a["end"].as_f64().unwrap_or_default();
    let until = loop_a["until"].as_f64().unwrap_or_default();
    for i in 0..=500 {
        let at = i as f64 / 500. * span - 8. - offset;
        let mut seconds = cue + mora_audio::plan::integrate_tempo(&map, at);
        if !incoming && seconds >= start && end > start {
            seconds = if seconds >= until {
                -1.
            } else {
                start + (seconds - start) % (end - start)
            };
        }
        let peak = if seconds >= 0. && (!incoming || at >= 0.) {
            samples
                .get((seconds * rate).round() as usize)
                .and_then(|v| v.as_f64())
                .unwrap_or_default()
        } else {
            0.
        };
        out.peaks.push(peak.clamp(0., 1.) as f32);
    }
    let limit = span - 8. - offset;
    let max = mora_audio::plan::integrate_tempo(&map, limit);
    let region = &plan["beatAlign"]["regions"][deck];
    for lane in ["beats", "downbeats"] {
        for beat in beat_grid(an, region, lane) {
            let repeated = !incoming && end > start && beat >= start;
            if repeated && beat >= end {
                continue;
            }
            let phrase = lane == "downbeats"
                && an["phraseConfidence"].as_f64().unwrap_or_default() >= 0.2
                && an["phrases"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_f64)
                    .any(|s| (s - beat).abs() < 0.025);
            for i in 0..if repeated { 4 } else { 1 } {
                let source = beat + i as f64 * (end - start);
                let delta = source - cue;
                if repeated && source >= until || delta > max {
                    break;
                }
                if delta < -8. || incoming && delta < 0. {
                    continue;
                }
                let out_time = if delta < 0. {
                    delta
                } else {
                    mora_audio::plan::output_time_at(&map, delta, limit)
                };
                let x = ((out_time + 8. + offset) / span) as f32;
                if lane == "beats" {
                    out.beats.push(x);
                } else if phrase {
                    out.phrases.push(x);
                } else {
                    out.downbeats.push(x);
                }
            }
        }
    }
    out
}
// A local grid selected by the planner supersedes the whole-track estimate.
fn beat_grid(an: &Value, region: &Value, lane: &str) -> Vec<f64> {
    if let (Some(start), Some(end), Some(period), Some(anchor)) = (
        region["start"].as_f64(),
        region["end"].as_f64(),
        region["period"].as_f64(),
        region["downbeat"].as_f64(),
    ) && period > 0.
        && end > start
    {
        let step = if lane == "beats" { period } else { period * 4. };
        let first = ((start - anchor) / step - 1e-6).ceil();
        return (0..20_000)
            .map(|i| anchor + (first + i as f64) * step)
            .take_while(|v| *v < end - 1e-6)
            .collect();
    }
    an["beat"][lane]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_f64)
        .collect()
}

fn waveform(ui: &mut Ui, plan: &Value, db: &store::Store, t: Option<&Track>, incoming: bool) {
    use std::sync::Arc;
    let c = palette(ui.ctx());
    let r = row(ui, ui.available_width(), 122.).shrink2(vec2(16., 6.));
    if !ui.is_rect_visible(r) {
        return;
    }
    let id = ui.id().with(("transition-chart", incoming));
    let hash = t.map_or("", |t| &t.hash);
    let stamp = Id::new((
        &plan["id"],
        &plan["aExit"],
        &plan["bEntry"],
        &plan["duration"],
        &plan["gap"],
        &plan["bDelay"],
        &plan["automation"],
        &plan["beatAlign"],
        &plan[if incoming { "tempoB" } else { "tempoA" }],
        &plan["loopA"],
        hash,
        t.is_some_and(|t| t.features.is_some()),
    ));
    let values = ui
        .data(|d| d.get_temp::<(Id, Arc<Chart>)>(id))
        .filter(|(k, _)| *k == stamp)
        .map(|(_, v)| v)
        .unwrap_or_else(|| {
            let analysis = db.analysis(hash).ok().flatten();
            let data = Arc::new(chart(plan, analysis.as_ref(), incoming));
            ui.data_mut(|d| d.insert_temp(id, (stamp, data.clone())));
            data
        });
    let point = if incoming {
        crate::i18n::tr("B · вход", "B · entry")
    } else {
        crate::i18n::tr("A · выход", "A · exit")
    };
    let cue = plan[if incoming { "bEntry" } else { "aExit" }]
        .as_f64()
        .unwrap_or_default() as f32;
    label(
        ui,
        r.min + vec2(0., 8.),
        &format!("{point} {}", time(cue)),
        12.,
        c.text,
        r.width(),
    );
    let plot = Rect::from_min_max(r.min + vec2(0., 22.), r.max);
    let span = plan["duration"].as_f64().unwrap_or_default() as f32
        + plan["gap"].as_f64().unwrap_or_default() as f32
        + 16.;
    let x = |fraction: f32| plot.left() + fraction.clamp(0., 1.) * plot.width();
    ui.painter().rect_filled(plot, 8, c.control);
    ui.painter().rect_filled(
        plot.shrink2(vec2(plot.width() * 8. / span, 0.)),
        0,
        c.glow.gamma_multiply(0.08),
    );
    let color = if incoming { rgb(0xbc9bfc) } else { c.primary };
    for (i, &height) in values.peaks.iter().enumerate() {
        if height > 0. {
            let h = plot.height() * height * 0.49;
            ui.painter().vline(
                x(i as f32 / 500.),
                plot.center().y - h..=plot.center().y + h,
                Stroke::new(plot.width() / 500., color.gamma_multiply(0.5)),
            );
        }
    }
    for &beat in &values.downbeats {
        ui.painter()
            .vline(x(beat), plot.y_range(), Stroke::new(1_f32, c.tint(56)));
    }
    for &beat in &values.beats {
        ui.painter().vline(
            x(beat),
            plot.bottom() - 8. ..=plot.bottom(),
            Stroke::new(1_f32, c.tint(86)),
        );
    }
    for &beat in &values.phrases {
        ui.painter()
            .vline(x(beat), plot.y_range(), Stroke::new(2_f32, rgb(0xc9a7ff)));
    }
    for (curve, stroke, dash) in [
        (&values.gain, Stroke::new(2_f32, c.primary), 0.),
        (&values.low, Stroke::new(1.5_f32, c.accent), 4.),
        (&values.mid, Stroke::new(1.2_f32, c.glow), 2.),
    ] {
        if curve.is_empty() {
            continue;
        }
        let mut points: Vec<_> = curve
            .iter()
            .map(|&[t, v]| {
                pos2(
                    x(t as f32),
                    plot.bottom() - plot.height() * (v as f32).clamp(0., 1.),
                )
            })
            .collect();
        if let Some(last) = points.last()
            && last.x < plot.right()
        {
            points.push(pos2(plot.right(), last.y));
        }
        if dash > 0. {
            ui.painter()
                .extend(Shape::dashed_line(&points, stroke, dash, 3.));
        } else {
            ui.painter().add(Shape::line(points, stroke));
        }
    }
    let swap = plan["swapAt"].as_f64().unwrap_or_default() as f32;
    for t in [8., swap + 8., span - 8.] {
        ui.painter()
            .vline(x(t / span), plot.y_range(), Stroke::new(1_f32, c.glow));
    }
}

#[test]
fn incoming_deck_aligns_waveform_beats_and_gain_after_delay() {
    let plan = json!({
        "duration":4., "bDelay":1., "bEntry":1., "tempoB":[[0.,2.]],
        "automation":[{"deck":"B","lane":"gain","points":[[0.,0.],[1.,1.]]}],
    });
    let analysis =
        json!({"curves":{"rate":1.},"peaks":[0.9,0.5,0.1,0.8],"beat":{"downbeats":[0.,1.,3.]}});
    let plot = chart(&plan, Some(&analysis), true);
    // Eight seconds of pre-roll, then the delay. One output second consumes two source seconds.
    assert!(plot.peaks[..225].iter().all(|p| *p == 0.));
    assert_eq!(plot.peaks[225], 0.5);
    assert_eq!(plot.peaks[250], 0.8);
    assert_eq!(plot.downbeats, [0.45, 0.5]);
    assert_eq!(plot.gain, [[0.45, 0.], [0.5, 1.]]);
}

#[test]
fn planner_local_grid_and_repeated_phrases_override_global_beats() {
    let plan = json!({"duration":4., "aExit":0., "loopA":{"start":4.,"end":6.,"until":10.},
        "beatAlign":{"regions":{"A":{"start":0.,"end":12.,"downbeat":0.,"period":0.5}}},
        "automation":[{"deck":"A","lane":"low","points":[[0.,1.],[4.,0.]]}]});
    let analysis = json!({"curves":{"rate":2.},"peaks":[],"beat":{"downbeats":[1.,3.,5.]},
        "phraseConfidence":0.9,"phrases":[4.]});
    let plot = chart(&plan, Some(&analysis), false);
    assert_eq!(plot.downbeats, [0.4, 0.5]);
    assert_eq!(plot.phrases, [0.6, 0.7, 0.8]);
    assert_eq!(plot.beats.len(), 20);
    assert_eq!(plot.low, [[0.4, 1.], [0.6, 0.]]);
}
