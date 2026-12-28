use super::*;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
pub(in crate::ui) struct Plugin {
    id: String,
    name: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    enabled: bool,
    widget: Widget,
}

#[derive(Deserialize, Serialize)]
struct Widget {
    slot: String,
    #[serde(default)]
    title: String,
    template: String,
}

impl Plugin {
    pub(in crate::ui) fn load(value: &serde_json::Value) -> Vec<Self> {
        value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| Self::read(s.clone()).ok())
            .take(32)
            .collect()
    }
    fn read(value: serde_json::Value) -> Result<Self, &'static str> {
        if value["script"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty())
        {
            return Err(crate::i18n::tr("В этой версии поддерживаются виджеты без JavaScript", "This version supports widgets without JavaScript"));
        }
        let mut p: Plugin =
            serde_json::from_value(value).map_err(|_| crate::i18n::tr("Проверьте id, name и widget в JSON", "Check id, name and widget in the JSON"))?;
        if !(2..=41).contains(&p.id.len())
            || !p
                .id
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            || p.name.trim().is_empty()
        {
            return Err(crate::i18n::tr("Некорректное имя или идентификатор виджета", "Invalid widget name or ID"));
        }
        if !matches!(p.widget.slot.as_str(), "home" | "player" | "player-bar")
            || p.widget.template.trim().is_empty()
            || p.widget.template.len() > 4096
        {
            return Err(crate::i18n::tr("Проверьте slot и template виджета", "Check widget slot and template"));
        }
        if p.version.is_empty() {
            p.version = "1.0.0".into();
        }
        Ok(p)
    }

    fn text(&self, player: &Playback) -> String {
        let mut s = self.widget.template.as_str();
        let mut out = String::new();
        let track = player.current();
        let duration = track.map_or(0., |t| t.duration);
        let features = track.and_then(|t| t.features.as_ref());
        while let Some((before, rest)) = s.split_once("{{") {
            let Some((key, after)) = rest.split_once("}}") else {
                break;
            };
            let text = match key.trim() {
                "title" => track.map(|t| t.title.clone()),
                "artist" => track.map(|t| t.artist.clone()),
                "album" => track.map(|t| t.album.clone()),
                "bpm" => features.and_then(|f| f.bpm).map(|b| format!("{b:.0}")),
                "key" => features.and_then(|f| f.camelot.clone()),
                "status" => Some(
                    if player.paused {
                        crate::i18n::tr("Пауза", "Paused")
                    } else {
                        crate::i18n::tr("Играет", "Playing")
                    }
                    .into(),
                ),
                "time" => Some(time(player.pos)),
                "duration" => Some(time(duration)),
                "progress" => Some(format!(
                    "{:.0}%",
                    (100. * player.pos / duration.max(0.1)).clamp(0., 100.)
                )),
                "queueCount" => Some(player.queue.len().to_string()),
                "liked" => Some(
                    if track.is_some_and(|t| t.reaction > 0) {
                        crate::i18n::tr("да", "yes")
                    } else {
                        crate::i18n::tr("нет", "no")
                    }
                    .into(),
                ),
                _ => None,
            };
            out.push_str(before);
            out.push_str(text.as_deref().filter(|s| !s.is_empty()).unwrap_or("—"));
            s = after;
            if out.len() > 4096 {
                return out;
            }
        }
        out.push_str(s);
        out
    }
}

impl Mora {
    pub(in crate::ui) fn widgets(&self, ui: &mut Ui, slot: &str) {
        let c = palette(ui.ctx());
        for p in self
            .shell
            .plugins
            .iter()
            .filter(|p| p.enabled && p.widget.slot == slot)
        {
            let text = p.text(&self.player);
            let name = if p.widget.title.is_empty() {
                &p.name
            } else {
                &p.widget.title
            };
            if slot == "home" {
                ui.add_space(16.);
                let r = row(ui, ui.available_width(), 68.);
                surface_card(ui, r);
                bold(
                    ui,
                    r.min + vec2(17., 22.),
                    name,
                    14.,
                    c.primary,
                    r.width() - 34.,
                );
                label(
                    ui,
                    r.min + vec2(17., 46.),
                    &text,
                    13.,
                    c.text,
                    r.width() - 34.,
                );
            } else if slot == "player-bar" {
                ui.separator();
                ui.strong(name);
                ui.label(text);
            } else {
                let b = ui.max_rect();
                let center = b.center_bottom() - vec2(0., 21.);
                let width = (b.width() * 0.32).min(450.);
                let extra = self
                    .shell
                    .plugins
                    .iter()
                    .filter(|q| q.enabled && q.widget.slot == slot && q.id != p.id)
                    .map(|q| q.text(&self.player));
                let parts: Vec<_> = std::iter::once(text).chain(extra).collect();
                let value = parts.join("   ·   ");
                let size = ui
                    .painter()
                    .layout_no_wrap(value.clone(), font("medium", 11.), c.text)
                    .size()
                    .x
                    .min(width);
                medium(ui, center - vec2(size / 2., 0.), &value, 11., c.text, width);
                break;
            }
        }
    }
}

impl Editor {
    pub(super) fn plugins(&mut self, ui: &mut Ui, plugins: &mut Vec<Plugin>) {
        ui.label(crate::i18n::tr(
            "Текстовые виджеты MORA для главной, полного плеера и нижней панели. Вставьте JSON с объектом widget. JavaScript, CSS и ссылки плагина не выполняются.",
            "MORA text widgets for Home, Full Player, and Dock. Paste JSON with a widget object. JavaScript, CSS, and plugin links are not executed.",
        ));
        ui.add(
            TextEdit::multiline(&mut self.plugin)
                .font(TextStyle::Monospace)
                .desired_rows(5)
                .desired_width(ui.available_width())
                .char_limit(16_384),
        );
        ui.horizontal_wrapped(|ui| {
            if ui
                .button(crate::i18n::tr("Установить виджет", "Install widget"))
                .clicked()
            {
                self.plugin_status = match serde_json::from_str(&self.plugin)
                    .map_err(|_| crate::i18n::tr("Проверьте синтаксис JSON", "Check JSON syntax"))
                    .and_then(Plugin::read)
                {
                    Ok(mut p) => {
                        if plugins.iter().any(|q| q.id == p.id) {
                            crate::i18n::tr(
                                "Виджет с таким id уже установлен",
                                "A widget with this id is already installed",
                            )
                            .into()
                        } else if plugins.len() >= 32 {
                            crate::i18n::tr(
                                "Уже установлено 32 виджета",
                                "32 widgets are already installed",
                            )
                            .into()
                        } else {
                            p.enabled = true;
                            plugins.push(p);
                            self.plugin.clear();
                            crate::i18n::tr("Виджет добавлен", "Widget added").into()
                        }
                    }
                    Err(e) => e.into(),
                };
            }
            if ui
                .button(crate::i18n::tr("Пример", "Example"))
                .clicked()
            {
                self.plugin = crate::i18n::tr(
                    r#"{"id":"track-info","name":"Сейчас играет","widget":{"slot":"home","title":"Сейчас играет","template":"{{artist}} · {{title}} · {{time}} / {{duration}}"}}"#,
                    r#"{"id":"track-info","name":"Now playing","widget":{"slot":"home","title":"Now playing","template":"{{artist}} · {{title}} · {{time}} / {{duration}}"}}"#,
                ).into();
            }
            if ui
                .button(crate::i18n::tr("Промпт для ИИ-виджета", "AI widget prompt"))
                .clicked()
            {
                ui.ctx().copy_text(crate::i18n::tr(AI_WIDGET_PROMPT, AI_WIDGET_PROMPT_EN).to_string());
                self.plugin_status = crate::i18n::tr(
                    "Промпт для ИИ-виджета скопирован",
                    "AI widget prompt copied",
                )
                .into();
            }
        });
        if !self.plugin_status.is_empty() {
            ui.label(&self.plugin_status);
        }
        let mut remove = None;
        for (i, p) in plugins.iter_mut().enumerate() {
            ui.push_id(("plugin", i), |ui| {
                ui.horizontal_wrapped(|ui| {
                    ui.checkbox(&mut p.enabled, format!("{} · v{}", p.name, p.version));
                    if ui
                        .button(crate::i18n::tr("Копировать JSON", "Copy JSON"))
                        .clicked()
                    {
                        ui.ctx()
                            .copy_text(serde_json::to_string_pretty(p).unwrap_or_default());
                    }
                    if ui
                        .button(crate::i18n::tr("Удалить", "Delete"))
                        .clicked()
                    {
                        remove = Some(i);
                    }
                });
            });
        }
        if let Some(i) = remove {
            plugins.remove(i);
        }
    }
}

const AI_WIDGET_PROMPT_EN: &str = r#"Create a JSON widget for the native MORA player. Return ONLY valid JSON without Markdown or explanations:
{
  "id": "my-widget",
  "name": "Widget name",
  "version": "1.0.0",
  "widget": {
    "slot": "home" | "player" | "dock",
    "title": "Title",
    "template": "Text with variables: {{title}}, {{artist}}, {{album}}, {{time}}, {{duration}}, {{state}}, {{queue_len}}, {{bpm}}"
  }
}
USER REQUEST:
"#;

const AI_WIDGET_PROMPT: &str = r#"Создай JSON-виджет для нативного плеера MORA. Верни ТОЛЬКО валидный JSON без Markdown и пояснений:
{
  "id": "my-widget",
  "name": "Название виджета",
  "version": "1.0.0",
  "widget": {
    "slot": "home" | "player" | "dock",
    "title": "Заголовок",
    "template": "Текст с переменными: {{title}}, {{artist}}, {{album}}, {{time}}, {{duration}}, {{state}}, {{queue_len}}, {{bpm}}"
  }
}
ЗАДАЧА ПОЛЬЗОВАТЕЛЯ:
"#;
