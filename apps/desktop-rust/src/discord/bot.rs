//! An explicitly started bot session. Login does not send audio or join voice.
mod gateway;
mod pipe;
mod voice;
use super::VoiceSettings;
use crate::{Playback, credentials::Login};
use gateway::{Client, State, Target};
pub(crate) use pipe::Tap;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use voice::Id;

pub(crate) struct Bot {
    login: Login,
    token: Option<String>,
    client: Option<Client>,
    attached: Option<Arc<Tap>>,
    idle: Instant,
    save_after_login: bool,
    pub state: State,
    pub input: String,
    pub guild_input: String,
    pub guild: Option<Id>,
    pub channel: Option<Id>,
    pub remember: bool,
    pub guide: bool,
    pub notice: &'static str,
}

impl Bot {
    pub fn new(settings: &VoiceSettings) -> Self {
        Self {
            login: Login::new("discord-bot", settings.saved_token, &None),
            token: None,
            client: None,
            attached: None,
            idle: Instant::now(),
            save_after_login: false,
            state: State::default(),
            input: String::new(),
            guild_input: settings.guild_id.clone(),
            guild: settings.guild_id.parse().ok(),
            channel: None,
            remember: settings.saved_token,
            guide: false,
            notice: "",
        }
    }

    #[cfg(any(windows, test))]
    pub(crate) fn install_migrated(&mut self, token: String) {
        self.token = Some(token);
        self.remember = true;
        self.login.saved = true;
    }

    pub fn running(&self) -> bool {
        self.client.is_some()
    }
    pub fn busy(&self) -> bool {
        self.login.busy()
    }
    pub fn configured(&self) -> bool {
        self.token.is_some() || self.login.saved
    }
    pub fn invite(&self) -> Option<String> {
        let (id, _) = self.state.profile.as_ref()?;
        Some(format!(
            "https://discord.com/oauth2/authorize?client_id={id}&scope=bot&permissions=3146752"
        ))
    }

    pub fn start(&mut self, settings: &mut VoiceSettings) {
        if self.busy() || self.running() {
            return;
        }
        let guild = self.guild_input.trim();
        if !guild.is_empty() && guild.parse::<Id>().is_err() {
            self.notice = crate::i18n::tr("Укажите числовой ID сервера или оставьте поле пустым.", "Enter a numeric server ID or leave blank.");
            return;
        }
        let replacing = !self.input.trim().is_empty();
        let token = if replacing {
            self.input.trim()
        } else {
            self.token.as_deref().unwrap_or_default()
        };
        let token = token.strip_prefix("Bot ").unwrap_or(token);
        if token.len() < 15
            || token.len() > 512
            || !token
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
        {
            self.notice = crate::i18n::tr("Вставьте Bot Token из Discord Developer Portal.", "Paste the Bot Token from the Discord Developer Portal.");
            return;
        }
        settings.guild_id = guild.to_string();
        self.guild = guild.parse().ok();
        self.channel = None;
        self.notice = "";
        self.save_after_login = self.remember && (replacing || !self.login.saved);
        self.client = Some(Client::start(token.to_string()));
        self.token = Some(token.to_string());
        self.input.clear();
    }

    pub fn stop(&mut self) {
        if let Some(tap) = &self.state.tap {
            tap.stop();
        }
        self.client = None;
        self.state = State::default();
        self.notice = "";
        self.save_after_login = false;
    }

    pub fn clear(&mut self) {
        self.stop();
        self.input.clear();
        self.token = None;
        self.remember = false;
        self.login.forget();
    }

    pub fn remember_changed(&mut self) {
        if !self.remember {
            self.login.forget();
            self.save_after_login = false;
        } else if let Some(token) = self.token.as_deref() {
            if self.state.profile.is_some() {
                self.login.remember(token);
            } else {
                self.save_after_login = true;
            }
        }
    }

    pub fn join(&mut self) {
        if let (Some(guild), Some(channel), Some(client)) = (self.guild, self.channel, &self.client)
        {
            let target = Target { guild, channel };
            if self.state.contains(target) && self.state.target.is_none() {
                self.notice = "";
                let _ = client.control.send(Some(target));
            }
        }
    }

    pub fn leave(&mut self) {
        if let Some(tap) = &self.state.tap {
            tap.stop()
        }
        if let Some(client) = &self.client {
            let _ = client.control.send(None);
        }
    }

    pub fn select_channel(&mut self) {
        if let Some(target) = self.state.target {
            self.guild = Some(target.guild);
            self.channel = Some(target.channel);
            return;
        }
        if let Ok(preferred) = self.guild_input.trim().parse::<Id>()
            && self.state.guilds.contains_key(&preferred)
        {
            self.guild = Some(preferred);
        }
        if !self
            .guild
            .is_some_and(|id| self.state.guilds.contains_key(&id))
        {
            self.guild = self.state.guilds.keys().next().copied();
        }
        let channels = self
            .guild
            .and_then(|id| self.state.guilds.get(&id))
            .map(|g| &g.channels);
        if !self
            .channel
            .is_some_and(|id| channels.is_some_and(|c| c.contains_key(&id)))
        {
            self.channel = channels.and_then(|c| c.keys().next().copied());
        }
    }

    pub fn poll(&mut self, settings: &mut VoiceSettings, player: &mut Playback) -> bool {
        if self.login.poll(&mut self.token).is_err() {
            self.remember = false;
            self.notice = crate::i18n::tr("Проверьте системное хранилище паролей. Токен не записан в настройки.", "Check the system password manager. The token was not saved in settings.");
        }
        if let Some(client) = &mut self.client
            && client.status.has_changed().unwrap_or(true)
        {
            let state = client.status.borrow_and_update().clone();
            if let Some(error) = state.failed {
                self.stop();
                self.notice = error;
            } else {
                let ready = self.state.profile.is_none() && state.profile.is_some();
                if self.state.tap.is_none() && state.tap.is_some() {
                    self.idle = Instant::now();
                }
                self.state = state;
                if ready
                    && self.save_after_login
                    && let Some(token) = self.token.as_deref()
                {
                    self.login.remember(token);
                    self.save_after_login = false;
                }
                self.select_channel();
            }
        }
        if let Some(tap) = &self.state.tap {
            tap.configure(
                settings.sync_with_mora,
                settings.mute_local_in_discord,
                settings.volume,
            );
        }
        let requested = self.state.tap.as_ref().filter(|_| settings.sync_with_mora);
        let changed = match (self.attached.as_ref(), requested) {
            (Some(a), Some(b)) => !Arc::ptr_eq(a, b),
            (None, None) => false,
            _ => true,
        };
        if changed {
            self.idle = Instant::now();
            self.attached = requested.cloned();
            player.set_voice(self.attached.clone());
        }
        if let Some(tap) = &self.state.tap {
            if settings.stay247 || (tap.heard() && self.state.listeners > 0) {
                self.idle = Instant::now();
            } else if self.idle.elapsed() >= Duration::from_secs(300) {
                self.leave();
                self.idle = Instant::now();
                self.notice = crate::i18n::tr("Бот вышел из канала после пяти минут без слушателей или музыки.", "Bot left the channel after five minutes without listeners or music.");
            }
        }
        let changed = settings.saved_token != self.login.saved;
        settings.saved_token = self.login.saved;
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn untrusted_settings_never_start_the_bot_or_serialize_credentials() {
        let settings = VoiceSettings::new(&json!({
            "guildId":"4&token=dummy","volume":1000,"enabled":true,"token":"dummy"
        }));
        let mut cfg = settings;
        let mut bot = Bot::new(&cfg);
        bot.input = "invalid token".into();
        bot.start(&mut cfg);
        assert!(!bot.running());
        assert!(!bot.notice.contains("invalid token"));
        assert!(cfg.guild_id.is_empty());
        assert_eq!(cfg.volume, 150);
        assert!(!json!(cfg).to_string().contains("dummy"));
        bot.guild_input = "https://example.invalid".into();
        bot.start(&mut cfg);
        assert!(!bot.running());
        assert!(bot.invite().is_none());
        bot.state.profile = Some(("1234".parse().unwrap(), "Fixture".into()));
        let link = bot.invite().unwrap();
        assert!(link.starts_with("https://discord.com/oauth2/authorize?client_id=1234&"));
        assert!(!link.contains("token"));
    }

    #[test]
    fn sync_can_be_disabled_and_reenabled_without_leaving_voice() {
        let mut cfg = VoiceSettings::new(&json!({"muteLocalInDiscord":true}));
        let mut bot = Bot::new(&cfg);
        let mut player = Playback::new(&json!({}));
        let (tap, _input) = pipe::input();
        bot.state.tap = Some(tap.clone());
        for enabled in [true, false, true] {
            cfg.sync_with_mora = enabled;
            assert!(!bot.poll(&mut cfg, &mut player));
            assert_eq!(bot.attached.is_some(), enabled);
            assert_eq!(tap.push(&[0.; 512], &[0.; 512]), enabled);
        }
        cfg.stay247 = true;
        bot.idle = Instant::now() - Duration::from_secs(301);
        bot.poll(&mut cfg, &mut player);
        assert!(tap.push(&[0.; 512], &[0.; 512]));
        cfg.stay247 = false;
        bot.idle = Instant::now() - Duration::from_secs(301);
        bot.poll(&mut cfg, &mut player);
        assert!(!tap.push(&[0.; 512], &[0.; 512]));
        bot.stop();
        bot.poll(&mut cfg, &mut player);
        assert!(bot.attached.is_none());
    }
}
