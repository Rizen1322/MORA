use super::*;

impl Playback {
    /// Replace just the current queue occurrence. Keep surrounding tracks,
    /// transport settings and library entries unchanged.
    pub(crate) fn play_instead(&mut self, mut t: Track) {
        t.clear_queue_context();
        t.exact_source = true;
        if self.current().is_none() {
            self.start(vec![t], 0);
            return;
        }
        self.leave_current(&t.source, "skip");
        self.audition = None;
        t.original_index = self.queue[self.index].original_index;
        self.queue[self.index] = t;
        self.select(self.index);
    }
}

// Use the normal native output and decoding path, but never submit the
// audition's play history, radio feedback or scrobbles.
pub(crate) struct Preview {
    pub player: Box<Playback>,
    resume: Option<(usize, i64, String, f32)>,
}
impl Preview {
    pub fn new(main: &mut Playback, mut t: Track) -> Self {
        t.exact_source = true;
        let resume = if !main.paused
            && !main.dormant
            && let Some(id) = main.current().map(|t| t.id.clone())
        {
            main.toggle();
            Some((main.index, main.started, id, main.pos))
        } else {
            None
        };
        let mut player = Box::new(Playback::new(&Value::Null));
        player.volume = main.volume;
        player.sound = main.sound.clone();
        player.start(vec![t], 0);
        Self { player, resume }
    }

    pub fn stop(self, main: &mut Playback) {
        drop(self.player);
        if let Some((index, started, id, pos)) = self.resume
            && main.paused
            && !main.dormant
            && main.index == index
            && main.started == started
            && (main.pos - pos).abs() < 1.
            && main.current().is_some_and(|t| t.id == id)
        {
            main.toggle();
        }
    }
}

#[test]
fn preview_respects_new_playback_intent_and_once_preserves_the_queue() {
    fn sample(id: &str) -> Track {
        Track::new(
            id.into(),
            Source::File("fixture.wav".into()),
            "Проверка".into(),
        )
    }
    let mut p = Playback::new(&Value::Null);
    p.start(vec![sample("a"), sample("b"), sample("c")], 1);
    let listen = Preview::new(&mut p, sample("d"));
    assert!(listen.player.current().unwrap().exact_source);
    assert!(p.paused);
    listen.stop(&mut p);
    assert!(!p.paused);
    let listen = Preview::new(&mut p, sample("d"));
    p.jump(2);
    p.toggle();
    listen.stop(&mut p);
    assert!(p.paused);
    p.play_instead(sample("d"));
    assert!(p.current().unwrap().exact_source);
    assert_eq!(p.index, 2);
    assert_eq!(
        p.queue.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        ["a", "b", "d"]
    );
    assert!(!p.paused);
}
