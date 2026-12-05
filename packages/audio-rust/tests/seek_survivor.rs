use base64::{engine::general_purpose::STANDARD, Engine};
use mora_audio::{mixer::Mixer, source::CHUNK};
use serde_json::json;

#[test]
fn seek_just_before_transition_keeps_the_loaded_plan() {
    let mut mixer = Mixer::new(48000).unwrap();
    let pcm: Vec<u8> = (0..CHUNK).flat_map(|_| 0.1_f32.to_le_bytes()).collect();
    let encoded = STANDARD.encode(pcm);
    for (deck, token) in [(0, "A"), (1, "B")] {
        mixer.command(&json!({"cmd":"load","deck":deck,"token":token,"totalFrames":CHUNK,"gainDb":0})).unwrap();
        mixer.command(&json!({"cmd":"feed","deck":deck,"token":token,"chunk":0,"L":encoded,"R":encoded})).unwrap();
    }
    mixer.command(&json!({"cmd":"start","deck":0,"token":"A","frame":0})).unwrap();
    mixer.command(&json!({"cmd":"arm","transition":{
        "planId":"prepared-mix","method":"echo_out","fromToken":"A","toToken":"B","triggerFrame":12000,"entryFrame":0,
        "durationFrames":24000,"gapFrames":0,"swapFrame":12000,"tempoB":[[0,1]],"lanes":[]
    }})).unwrap();
    mixer.process(&mut [0.;512], &mut [0.;512]);
    mixer.take_events();
    mixer.command(&json!({"cmd":"seek","token":"A","frame":11980})).unwrap();
    for _ in 0..8 { mixer.process(&mut [0.;128], &mut [0.;128]); }
    let events = mixer.take_events();
    assert!(!events.iter().any(|e| e["type"] == "disarmed"), "{events:?}");
    assert!(events.iter().any(|e| e["type"] == "transitionStart" && e["planId"] == "prepared-mix"), "{events:?}");
}

#[test]
fn inactive_seek_stops_the_other_survivor_after_a_missed_transition_end() {
    for deck in 0..2 {
        let mut mixer = Mixer::new(48000).unwrap();
        let pcm: Vec<u8> = (0..CHUNK).flat_map(|_| 0.1_f32.to_le_bytes()).collect();
        let encoded = STANDARD.encode(pcm);
        for d in 0..2 {
            let token = format!("T{d}");
            mixer.command(&json!({"cmd":"load","deck":d,"token":token,"totalFrames":CHUNK,"gainDb":0})).unwrap();
            mixer.command(&json!({"cmd":"feed","deck":d,"token":token,"chunk":0,"L":encoded,"R":encoded})).unwrap();
        }
        mixer.command(&json!({"cmd":"start","deck":1-deck,"token":format!("T{}",1-deck),"frame":0})).unwrap();
        for _ in 0..32 { mixer.process(&mut [0.;128], &mut [0.;128]); }
        let events = mixer.take_events();
        let before = events.iter().rev().find(|e| e["type"] == "tick").unwrap();
        assert_eq!(before["decks"][1-deck]["playing"], true);
        assert!(before["transition"].is_null());
        mixer.command(&json!({"cmd":"seek","token":format!("T{deck}"),"frame":0})).unwrap();
        for _ in 0..128 { mixer.process(&mut [0.;128], &mut [0.;128]); }
        let events = mixer.take_events();
        let after = events.iter().rev().find(|e| e["type"] == "tick").unwrap();
        assert_eq!(after["decks"][deck]["playing"], true);
        assert_eq!(after["decks"][1-deck]["playing"], false, "Seek left two decks playing");
    }
}
