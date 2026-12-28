use super::*;
use mora_audio::phrase_mix;
use serde_json::{Value, json};

pub(super) struct Editor {
    a: Track,
    b: Track,
    analysis_a: Value,
    analysis_b: Value,
    base: Value,
    recipe: Value,
}
impl Editor {
    fn new(store: &store::Store, settings: &Value, a: Track, b: Track) -> anyhow::Result<Self> {
        anyhow::ensure!(
            a.duration > 0. && b.duration > 0.,
            "{}", crate::i18n::tr("Сначала дождитесь определения длительности обоих треков", "Wait for both track durations to load")
        );
        let analysis_a = store.analysis(&a.hash)?.unwrap_or_default();
        let analysis_b = store.analysis(&b.hash)?.unwrap_or_default();
        let mut from = audio::planner_track(&a, a.duration as f64);
        let mut to = audio::planner_track(&b, b.duration as f64);
        from["analysis"] = analysis_a.clone();
        to["analysis"] = analysis_b.clone();
        let mut settings = settings.clone();
        settings["enabled"] = json!(true);
        let base = mora_audio::plan::plan(&json!({"from":from,"to":to,"settings":settings}))
            .map_err(anyhow::Error::msg)?;
        let recipe = store
            .recipe(&a, &b)?
            .unwrap_or_else(|| phrase_mix::create(&base, &analysis_a, &analysis_b));
        Ok(Self {
            a,
            b,
            analysis_a,
            analysis_b,
            base,
            recipe,
        })
    }

    fn plan(&self) -> Result<Value, String> {
        audio::phrase::compile(
            &self.base,
            &self.recipe,
            &self.analysis_a,
            &self.analysis_b,
            self.a.duration as f64,
            self.b.duration as f64,
        )
    }
}

fn seconds(ui: &mut Ui, field: &mut Value, title: &str, min: f64, max: f64) {
    let mut value = field.as_f64().unwrap_or(min);
    if ui
        .add(
            Slider::new(&mut value, min..=max.max(min))
                .step_by(0.01)
                .suffix(crate::i18n::tr(" с", " s"))
                .text(title),
        )
        .changed()
    {
        *field = json!(value);
    }
}
impl Mora {
    pub(in crate::ui) fn edit_phrase(&mut self, i: usize) {
        match Editor::new(
            &self.store,
            &self.player.mix,
            self.results[i].clone(),
            self.results[i + 1].clone(),
        ) {
            Ok(editor) => self.lists.editor = Some(editor),
            Err(e) => self.player.error = e.to_string(),
        }
    }
    pub(super) fn phrase_editor(&mut self, ctx: &Context) {
        let Some(editor) = &mut self.lists.editor else {
            return;
        };
        let c = palette(ctx);
        let mut open = true;
        let mut save = None;
        let mut audition = None;
        let frame = Frame::NONE
            .fill(c.card)
            .inner_margin(24)
            .corner_radius(c.radius.unwrap_or(20))
            .stroke(Stroke::new(1_f32, c.line))
            .shadow(epaint::Shadow {
                offset: [0, 24],
                blur: 64,
                spread: 0,
                color: Color32::from_black_alpha(125),
            });
        let response = Modal::new(Id::new("phrase-editor"))
            .frame(frame)
            .backdrop_color(if c.light {
                Color32::from_rgba_unmultiplied(16, 32, 24, 97)
            } else {
                Color32::from_rgba_unmultiplied(6, 7, 9, 184)
            })
            .show(ctx, |ui| {
                let width = (ctx.screen_rect().width() - 72.).clamp(280., 490.);
                ui.set_width(width);
                let top = row(ui, width, 34.);
                bold(ui, top.left_center(), crate::i18n::tr("Переход", "Transition"), 18., c.primary, width - 36.);
                if icon_button(
                    ui,
                    top.right_center() - vec2(16., 0.),
                    crate::i18n::tr("Закрыть", "Close"),
                    icon::X,
                    18.,
                    false,
                )
                .clicked()
                {
                    open = false;
                }
                ui.add_space(8.);
                ui.horizontal_wrapped(|ui| {
                    ui.strong(&editor.a.title);
                    ui.label(icon::ARROW_RIGHT);
                    ui.strong(&editor.b.title);
                });
                let r = &mut editor.recipe;
                ui.horizontal(|ui| {
                    for (id, name) in [
                        ("bass_swap", crate::i18n::tr("Смена баса", "Bass swap")),
                        ("drop_in", crate::i18n::tr("Дроп", "Drop")),
                        ("tail_to_start", crate::i18n::tr("Кроссфейд", "Crossfade")),
                    ] {
                        ui.selectable_value(&mut r["preset"], json!(id), name);
                    }
                });
                let duration = r["timing"]["seconds"]
                    .as_f64()
                    .or_else(|| r["timing"]["resolvedDuration"].as_f64())
                    .unwrap_or(6.);
                ui.horizontal(|ui| {
                    if ui
                        .selectable_label(r["timing"]["unit"] == "seconds", crate::i18n::tr("Секунды", "Seconds"))
                        .clicked()
                    {
                        r["timing"] = json!({"unit":"seconds","seconds":duration});
                    }
                    for bars in [4, 8, 16] {
                        if ui
                            .selectable_label(r["timing"]["bars"] == bars, crate::i18n::format_tr!("{bars} такт.", "{bars} bars"))
                            .clicked()
                        {
                            r["timing"] = json!({"unit":"bars","bars":bars});
                        }
                    }
                });
                ui.spacing_mut().slider_width = 245.;
                if r["timing"]["unit"] == "seconds" {
                    seconds(ui, &mut r["timing"]["seconds"], crate::i18n::tr("Длительность", "Duration"), 0.5, 64.);
                }
                seconds(ui, &mut r["aExit"], crate::i18n::tr("Выход A", "Exit A"), 0., editor.a.duration as f64);
                seconds(ui, &mut r["bEntry"], crate::i18n::tr("Вход B", "Entry B"), 0., editor.b.duration as f64);
                seconds(ui, &mut r["bDelay"], crate::i18n::tr("Задержка B", "Delay B"), 0., 64.);
                seconds(ui, &mut r["handoff"], crate::i18n::tr("Передача", "Handoff"), 0., 64.);
                if ui.button(crate::i18n::tr("Исходные точки", "Original cues")).clicked() {
                    editor.recipe =
                        phrase_mix::create(&editor.base, &editor.analysis_a, &editor.analysis_b);
                }
                if self.player.mix["enabled"] != true {
                    ui.weak(crate::i18n::tr("Сохранённые переходы применяются при включённом AutoMix.", "Saved transitions apply when AutoMix is on."));
                }
                match editor.plan() {
                    Err(e) => {
                        let issues = e.split("; ")
                            .map(crate::i18n::automix::reason)
                            .collect::<Vec<_>>()
                            .join("\n");
                        ui.colored_label(Color32::LIGHT_RED, issues);
                    }
                    Ok(plan) => {
                        let mut recipe = editor.recipe.clone();
                        if recipe["timing"]["unit"] == "bars" {
                            recipe["timing"]["resolvedDuration"] = plan["duration"].clone();
                        }
                        ui.label(crate::i18n::format_tr!("Длительность перехода · {:.2} с", "Transition length · {:.2} s",
                            plan["duration"].as_f64().unwrap_or_default()
                        ));
                        ui.horizontal(|ui| {
                            if ui.button(crate::i18n::tr("Прослушать", "Preview")).clicked() {
                                audition = Some((
                                    recipe.clone(),
                                    (plan["aExit"].as_f64().unwrap_or_default() - 8.).max(0.)
                                        as f32,
                                ));
                            }
                            if ui.button(crate::i18n::tr("Сохранить", "Save")).clicked() {
                                save = Some(recipe);
                            }
                        });
                    }
                }
                if ui.button(crate::i18n::tr("Вернуть автоматический переход", "Restore automatic transition")).clicked()
                {
                    save = Some(Value::Null);
                }
            });
        if let Some((recipe, position)) = audition {
            self.player
                .start(vec![editor.a.clone(), editor.b.clone()], 0);
            self.player.pos = position;
            self.player.audition = Some(recipe);
        }
        if let Some(recipe) = save {
            match self.store.set_recipe(&editor.a, &editor.b, recipe) {
                Ok(()) => {
                    self.player.update_mix();
                    open = false;
                }
                Err(e) => self.player.error = e.to_string(),
            }
        }
        if !open || response.should_close() {
            self.lists.editor = None;
        }
    }
}

#[test]
fn editor_creates_a_playable_recipe_for_a_pair_without_analysis() {
    let store = store::Store::open(None).unwrap();
    let mut track = Track::new(
        "a".into(),
        library::Source::File("test.wav".into()),
        "A".into(),
    );
    track.duration = 90.;
    let mut b = track.clone();
    b.id = "b".into();
    let editor = Editor::new(&store, &audio::mix_settings(&Value::Null), track, b).unwrap();
    let plan = editor.plan().unwrap();
    assert!(plan["duration"].as_f64().unwrap() > 0.);
    mora_audio::arm::plan_to_armed(&plan, 44100, "from", "to").unwrap();
}
