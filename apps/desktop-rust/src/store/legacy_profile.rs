use super::*;
use crate::{player::Playback, spotify::Repeat};
use std::path::Path;

fn original_0524(dir: &Path) -> Result<()> {
    let source = include_str!("../../../server/src/db.ts");
    let baseline = source
        .split_once("const BASELINE = `")
        .unwrap()
        .1
        .split_once("`;")
        .unwrap()
        .0;
    let spotify = source
        .split_once("CREATE TABLE IF NOT EXISTS spotify_playlist_tracks")
        .unwrap()
        .1
        .split_once("`")
        .unwrap()
        .0;
    let db = Connection::open(dir.join("automix.sqlite"))?;
    db.execute_batch(baseline)?;
    db.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS spotify_playlist_tracks{spotify}"
    ))?;
    db.execute_batch("ALTER TABLE tracks ADD COLUMN saved INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE tracks ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version=6;
        INSERT INTO tracks(id,content_hash,title,duration,provider,added_at,updated_at,saved) VALUES
          ('song','h1','Маяк',180,'local',1,1,1),
          ('liked','h2','Река',125,'yandex',2,2,0),
          ('queued','h3','Дорога',60,'yandex',3,3,0),
          ('recent','h4','Гости',123,'youtube',4,4,0),
          ('orphan','h5','Без файла',186,'local',5,5,1);
        UPDATE tracks SET year=-1,track_no=-1 WHERE id='recent';
        INSERT INTO track_sources(track_id,provider,kind,external_id) VALUES
          ('liked','yandex','remote','11:2'),
          ('queued','yandex','remote','22:2'),
          ('recent','youtube','remote','aaaaaaaaaaa');
        INSERT INTO reactions VALUES ('liked',1,7),('orphan',1,8);
        INSERT INTO plays(track_id,started_at,played_ms,end_reason) VALUES
          ('song',31,120000,'finished'),('recent',39,2100,'skip');
        INSERT INTO playlists(id,name,created_at,updated_at) VALUES('mix','Ночной',11,12),('empty','Пустой',10,10);
        INSERT INTO playlist_tracks(id,playlist_id,track_id,position,added_at) VALUES
          (5,'mix','song',2,21),(1,'mix','song',0,20),(3,'mix','liked',1,20);
        INSERT INTO spotify_playlist_tracks(id,playlist_id,track_id) VALUES (1,'mix','0123456789012345678901');
        INSERT INTO transition_recipes VALUES ('mix',1,3,'h1','h2','{\"version\":1}',26);
        INSERT INTO kv VALUES ('library:hidden','[\"recent\"]',42);")?;
    let file = dir.join("fixture.wav");
    std::fs::write(&file, [])?;
    db.execute(
        "INSERT INTO track_sources(track_id,provider,kind,path) VALUES ('song','local','linked',?)",
        [file.to_str().unwrap()],
    )?;
    let queue = json!({
        "items":[
           {"trackId":"song","origin":"context","entryId":"a","sourcePlaylistId":"mix","playlistEntryId":5},
           {"trackId":"queued","origin":"user","entryId":"b"},
           {"trackId":"song","origin":"context","entryId":"c","sourcePlaylistId":"mix","playlistEntryId":1}],
        "index":1,"position":23.25,"shuffle":true,"repeat":"all",
        "originalOrder":[{"entryId":"c"},{"entryId":"a"},{"entryId":"b"}]
    });
    db.execute("INSERT INTO kv VALUES('queue',?,41)", [queue.to_string()])?;
    Ok(())
}

#[test]
fn desktop_0524_profile_survives_upgrade_and_restarts_without_mutating_the_original() -> Result<()>
{
    let dir = tempfile::tempdir()?;
    original_0524(dir.path())?;
    let source = dir.path().join("automix.sqlite");
    let before = std::fs::read(&source)?;
    let open = || Store::open(Some(dir.path().into()));
    {
        let store = open()?;
        let tracks = store.tracks()?;
        assert_eq!(tracks.len(), 4);
        let find = |id: &str| tracks.iter().find(|t| t.id == id).unwrap();
        assert_eq!(tracks.iter().filter(|t| t.collected()).count(), 3);
        assert!(find("song").available);
        assert_eq!(find("liked").reaction, 1);
        assert_eq!(find("orphan").reaction, 1);
        assert!(!find("orphan").available);
        assert!(store.hidden_tracks()?.contains("recent"));
        assert_eq!(store.history()?[0].id, "recent");
        assert!(store.history()?[0].skipped);
        let list = store.playlists()?.remove(0);
        let entries = store.playlist_tracks(&list, &tracks)?;
        assert_eq!(
            entries.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            [
                "song",
                "liked",
                "song",
                "spotify:track:0123456789012345678901"
            ]
        );
        let ids: Vec<_> = entries
            .iter()
            .map(|t| t.entry.as_ref().unwrap().id)
            .collect();
        assert_ne!(ids[0], ids[2]);
        assert!(store.recipe(&entries[0], &entries[1])?.is_some());
        let mut p = Playback::new(&Value::Null);
        store.restore_queue(&mut p, &tracks)?;
        assert_eq!(p.queue.len(), 3);
        assert_eq!(p.queue[0].entry.as_ref().unwrap().id, ids[2]);
        assert_eq!(p.queue[2].entry.as_ref().unwrap().id, ids[0]);
        assert_eq!(p.queue[1].id, "queued");
        assert!(p.queue[1].queued_by_user && p.dormant && p.paused && p.shuffled);
        assert_eq!(p.queue[1].original_index, Some(2));
        assert_eq!((p.index, p.pos, p.repeat), (1, 23.25, Repeat::All));
        // A stale move must roll back both the edit and the lazy copy.
        assert!(
            store
                .change_playlist(&list, Change::Move(ids[0], 999))
                .is_err()
        );
        assert_eq!(
            store
                .db
                .query_row("SELECT count(*) FROM playlists", [], |r| r
                    .get::<_, usize>(0))?,
            0
        );
        store.change_playlist(&list, Change::Rename("Новый".into()))?;
        assert!(store.recipe(&entries[0], &entries[1])?.is_some());
        store.reorder_playlist(&list, &[ids[2], ids[3], ids[0], ids[1]])?;
        store.append_playlist(Some(&list), "", &[find("song").clone()])?;
        store.react("liked", 0)?;
        store.played(
            &Play {
                id: "song".into(),
                at: 55,
                played_ms: 42000,
                duration_ms: 180000,
                skipped: false,
            },
            "finished",
        )?;
        p.pos = 29.;
        store.save_queue(&p, &tracks)?;
    }
    {
        let store = open()?;
        let tracks = store.tracks()?;
        assert_eq!(tracks.iter().find(|t| t.id == "liked").unwrap().reaction, 0);
        assert_eq!(
            store.history()?.iter().map(|p| p.at).collect::<Vec<_>>(),
            [55, 39, 31]
        );
        let lists = store.playlists()?;
        assert_eq!(lists.len(), 2);
        let list = &lists[0];
        assert_eq!(
            (list.id.as_str(), list.name.as_str(), list.count),
            ("mix", "Новый", 5)
        );
        let entries = store.playlist_tracks(list, &tracks)?;
        assert!(matches!(entries[1].source, Source::Spotify(_)));
        assert!(store.recipe(&entries[2], &entries[3])?.is_some());
        let mut p = Playback::new(&Value::Null);
        store.restore_queue(&mut p, &tracks)?;
        assert_eq!((p.queue.len(), p.pos, p.index), (3, 29., 1));
        assert_eq!(
            p.queue[0].entry.as_ref().unwrap().id,
            entries[0].entry.as_ref().unwrap().id
        );
        store.change_playlist(list, Change::Delete)?;
    }
    assert_eq!(open()?.playlists()?.len(), 1);
    assert_eq!(before, std::fs::read(source)?);
    Ok(())
}

#[test]
fn existing_native_lists_overrides_and_queue_take_precedence() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let open = || Store::open(Some(dir.path().into()));
    {
        let native = open()?;
        let song = Track::new(
            "other".into(),
            Source::File("fixture.wav".into()),
            "Прежний".into(),
        );
        native.append_playlist(None, "Прежний", &[song])?;
        native.react("liked", -1)?;
        native.save_outbox("queue",Some(json!({"items":[{"trackId":"song","playlistEntry":{"playlist":"mix","id":1}}],"index":0,"position":17.5}).to_string()))?;
    }
    original_0524(dir.path())?;
    {
        let store = open()?;
        let tracks = store.tracks()?;
        assert_eq!(
            tracks.iter().find(|t| t.id == "liked").unwrap().reaction,
            -1
        );
        let mut p = Playback::new(&Value::Null);
        store.restore_queue(&mut p, &tracks)?;
        assert_eq!((p.queue.len(), p.pos), (1, 17.5));
        let list = store
            .playlists()?
            .into_iter()
            .find(|l| l.id == "mix")
            .unwrap();
        let entries = store.playlist_tracks(&list, &tracks)?;
        assert_eq!(
            p.queue[0].entry.as_ref().unwrap().id,
            entries[0].entry.as_ref().unwrap().id
        );
        store.set_recipe(&entries[0], &entries[1], Value::Null)?;
        store.change_playlist(&list, Change::Remove(entries[2].entry.as_ref().unwrap().id))?;
        let edited = store.playlist_tracks(&list, &tracks)?;
        assert_eq!(edited.len(), 3);
        assert!(store.recipe(&edited[0], &edited[1])?.is_none());
        assert_eq!(store.playlists()?.len(), 3);
        store.save_queue(&Playback::new(&Value::Null), &tracks)?;
    }
    let store = open()?;
    let mut p = Playback::new(&Value::Null);
    store.restore_queue(&mut p, &store.tracks()?)?;
    assert!(p.queue.is_empty());
    assert_eq!(
        store
            .playlists()?
            .iter()
            .find(|l| l.name == "Прежний")
            .unwrap()
            .count,
        1
    );
    Ok(())
}

#[test]
fn restored_yandex_audio_uses_exact_recording_id_even_outside_saved_library() -> Result<()> {
    let dir = tempfile::tempdir()?;
    original_0524(dir.path())?;
    let hash = "b".repeat(64);
    let path = dir.path().join("remote/yandex").join(format!("{hash}.mp3"));
    std::fs::create_dir_all(path.parent().unwrap())?;
    std::fs::write(&path, b"fixture")?;
    let db = Connection::open(dir.path().join("automix.sqlite"))?;
    db.execute(
        "UPDATE tracks SET content_hash=? WHERE id='queued'",
        [&hash],
    )?;
    db.execute(
        "UPDATE track_sources SET meta=? WHERE track_id='queued'",
        [json!({"audioOrigin":"uncensored","audioHash":hash}).to_string()],
    )?;
    let store = Store::open(Some(dir.path().to_owned()))?;
    let t = store.restored_yandex("22").unwrap();
    assert_eq!(t.cached.as_deref(), Some(path.as_path()));
    assert_eq!(t.hash, hash);
    assert!(store.restored_yandex("2").is_none());
    db.execute(
        "UPDATE track_sources SET meta='{}' WHERE track_id='queued'",
        [],
    )?;
    assert!(store.restored_yandex("22").is_none());
    Ok(())
}
