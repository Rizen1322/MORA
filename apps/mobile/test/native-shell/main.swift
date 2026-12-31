import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

let albumRows = [["title": "Same", "externalId": "11"], ["title": "Same", "externalId": "12"]]
func albumAct(_ index: Int) -> NativePageAct? {
    NativePageAct(["name": "catalogPlay", "args": ["tracks": albumRows, "index": index] as [String: Any]])
}
precondition(albumAct(1)?.catalogTrack?["externalId"] as? String == "12")
precondition(albumAct(0)?.catalogRowID != nil && albumAct(0)?.catalogRowID != albumAct(1)?.catalogRowID,
             "Two same-title songs must not share a pending indicator")
precondition(albumAct(0)?.catalogRowID == albumAct(0)?.catalogRowID && albumAct(-1)?.catalogRowID == nil)
let otherSource = NativePageAct(["name": "catalogPlay", "args": ["tracks": [["externalId": "11", "audioProvider": "youtube"]], "index": 0] as [String: Any]])
precondition(otherSource?.catalogRowID != nil && otherSource?.catalogRowID != albumAct(0)?.catalogRowID)
precondition(albumAct(-1)?.catalogTrack == nil && albumAct(2)?.catalogTrack == nil)


let rows: [[String: Any]] = [
    ["id": "a", "title": "Ёлка", "artist": "Звери", "album": "Районы", "duration": 200.0, "reaction": 1, "cover": "/api/tracks/a/cover", "ok": true],
    ["id": "b", "title": "Night Call", "artist": "Kavinsky", "album": "OutRun", "duration": -4.0, "reaction": 0, "ok": false],
    ["title": "no id"],
]
let tracks = rows.compactMap(NativeTrack.init)
do {
    let a = NSObject(), b = NSObject()
    let key = NativeMiniArtworkKey(entry: "e", track: "song", item: ObjectIdentifier(a))
    precondition(key == NativeMiniArtworkKey(entry: "e", track: "song", item: ObjectIdentifier(a)))
    precondition(key != NativeMiniArtworkKey(entry: "e", track: "song", item: ObjectIdentifier(b)))
    precondition(key != NativeMiniArtworkKey(entry: "e", track: "song", item: nil))
    precondition(key != NativeMiniArtworkKey(entry: "e", track: "other", item: ObjectIdentifier(a)))
    precondition(key != NativeMiniArtworkKey(entry: "repeat", track: "song", item: ObjectIdentifier(a)))
}
precondition(tracks.map(\.id) == ["a", "b"] && tracks[0].liked && !tracks[1].liked && !tracks[1].ok && tracks[1].duration == 0)
precondition(NativeSearchText.filter(tracks, "елка звер").map(\.id) == ["a"], "ё and case are ignored, every word must match")
precondition(NativeSearchText.filter(tracks, "  ").count == 2 && NativeSearchText.filter(tracks, "outrun KAV").map(\.id) == ["b"])
precondition(NativeSearchText.filter(tracks, "kavinsky звери").isEmpty)
print("Native shell: tracks and search-as-you-type")

let stationTracks = [
    NativeTrack(["id": "frequent", "artist": "Zeta", "play_count": 12, "last_played_at": 200])!,
    NativeTrack(["id": "collab", "artist": "zeta FEAT. Alpha", "playCount": 2])!,
    NativeTrack(["id": "liked", "artist": "Beta", "reaction": 1])!,
    NativeTrack(["id": "disliked", "artist": "No", "playCount": 100, "reaction": -1])!,
    NativeTrack(["id": "missing", "artist": "Missing", "playCount": 100, "ok": false])!,
    NativeTrack(["id": "unheard", "artist": "Unheard"] )!,
    NativeTrack(["id": "blank", "artist": " ", "playCount": 99])!,
]
let stations = NativeArtistStation.build(stationTracks)
precondition(stations.map(\.artist) == ["Zeta", "Beta"] && stations[0].score == 14)
precondition(NativeArtistStation.build(Array(stationTracks.reversed())).map(\.artist) == stations.map(\.artist))
precondition(NativeArtistStation.build([]).isEmpty)
print("Native shell: artist stations use listening counts and likes, exclude dislikes, and group collaborations")

let favoriteRows: [[String: Any]] = [
    ["id": "old", "reaction": 1, "likedAt": 100, "addedAt": 900],
    ["id": "new", "reaction": 1, "likedAt": 300, "addedAt": 700],
    ["id": "legacy", "reaction": 1, "addedAt": 200],
    ["id": "disliked", "reaction": -1, "likedAt": 1000],
    ["id": "neutral", "reaction": 0, "addedAt": 2000],
    ["id": "a-tie", "reaction": 1, "likedAt": 300],
]
let favorites = favoriteRows.compactMap(NativeTrack.init)
precondition(NativeTrack.favorites(favorites).map(\.id) == ["a-tie", "new", "legacy", "old"], "Favorites must follow like dates, not import completion")
precondition(NativeTrack.favorites(Array(favorites.reversed())).map(\.id) == ["a-tie", "new", "legacy", "old"])
print("Native shell: favorites newest first, legacy fallback and stable ties")

precondition(NativeRoute.screen("/") == .home && NativeRoute.screen("/more") == .more && NativeRoute.screen("/liked") == .liked)
precondition(NativeRoute.screen("/library") == .library && NativeRoute.screen("/library/albums") == .page && NativeRoute.screen("/search") == .search)
precondition(NativeRoute.screen("/album/x/y") == .page && NativeRoute.screen("/settings") == .page && NativeRoute.screen("/playlist/7") == .page)
precondition(NativeRoute.screen("/playlist/7/mix") == .web && NativeRoute.screen("/diagnostics/charts") == .web && NativeRoute.screen("/album/x") == .web)
precondition(NativeRoute.screen("/yandex") == .search && NativeRoute.screen("/library/tracks") == .library)
precondition(NativeRoute.tab("/wave") == .home && NativeRoute.tab("/playlist/1") == .library && NativeRoute.tab("/libraryx") == .home)
precondition(NativeRoute.tab("/catalog/artist/1") == .search && NativeRoute.tab("/library/albums") == .library && NativeRoute.tab("/liked") == .library)
precondition(NativeTab.allCases == [.home, .search, .library, .settings])
precondition(NativeTab.allCases.allSatisfy { NativeRoute.tab(NativeRoute.root($0)) == $0 && NativeRoute.screen(NativeRoute.root($0)) != .web })
print("Native shell: routes")

for path in ["", "/"] {
    precondition(NativeRoute.repeatsHome(.home, active: .home, path: path, homeStack: []))
}
for other in NativeTab.allCases where other != .home {
    precondition(!NativeRoute.repeatsHome(.home, active: other, path: "/", homeStack: []))
    precondition(!NativeRoute.repeatsHome(other, active: .home, path: "/", homeStack: []))
}
// During a pop either the stack or its route may update first.
precondition(!NativeRoute.repeatsHome(.home, active: .home, path: "/liked", homeStack: []))
precondition(!NativeRoute.repeatsHome(.home, active: .home, path: "/", homeStack: ["/liked"]))
precondition(!NativeRoute.repeatsHome(.home, active: .home, path: "/liked", homeStack: ["/liked"]))
print("Native shell: Home reselection, tab changes and nested routes")

let described: [String: Any] = ["title": "Плейлист", "refresh": 0.4, "sections": [
    ["play": ["type": "playlist", "id": "p1", "label": "Плейлист"], "reorder": ["name": "reorderPlaylist", "args": ["id": "p1"]], "rows": [
        ["kind": "track", "id": "a", "remove": ["title": "Убрать", "symbol": "minus", "act": ["name": "removeFromPlaylist", "args": ["entry": 3]]]],
        ["kind": "item", "title": "Ёлка", "subtitle": "Звери", "cover": NSNull(), "path": "/album/x/y"],
        ["kind": "item", "title": "Job"],
        ["kind": "slider", "title": "Длина", "value": 12, "min": 8, "max": 48, "step": 1, "unit": "с", "act": ["name": "set"]],
        ["kind": "slider", "title": "Broken", "min": 4, "max": 4, "act": ["name": "set"]],
        ["kind": "choice", "title": "Стиль", "value": "auto", "options": [["auto", "Авто"], ["bad"]], "act": ["name": "set"]],
        ["kind": "url", "title": "http", "url": "http://example.com"],
        ["kind": "unknown"],
    ]],
]]
let page = NativePage(described)!
let pageRows = page.sections[0].rows
precondition(page.title == "Плейлист" && page.refresh == 1 && page.search == nil && page.sections[0].reorder?.name == "reorderPlaylist")
precondition(pageRows.count == 5, "invalid sliders, plain http links and unknown kinds are dropped")
if case .track(let id, let remove) = pageRows[0] { precondition(id == "a" && remove?.act.args["entry"] as? Int == 3) } else { preconditionFailure() }
if case .item(_, _, let cover, _, _, let path, _, _, _) = pageRows[1] { precondition(cover != nil && cover! == nil && path == "/album/x/y") } else { preconditionFailure() }
if case .item(_, _, let cover, _, _, _, _, _, _) = pageRows[2] { precondition(cover == nil, "no cover key: no picture") } else { preconditionFailure() }
if case .choice(_, _, let value, let options, _, _) = pageRows[4] { precondition(value == "auto" && options.count == 1) } else { preconditionFailure() }
precondition(pageRows[1].searchText == "елка звери" && pageRows[0].searchText == nil)
precondition(NativePage(["sections": []]) == nil)

for bad in [Double.infinity, .nan, -1, 0, 1e150] {
    precondition(NativePage(["title": "Test", "refresh": bad])?.refresh == nil)
}
precondition(NativePage(["title": "Test", "refresh": 1.2])?.refresh == 1.2)
func slider(_ value: Double, min: Double = 0, max: Double = 10, step: Double = 1) -> NativePageRow? {
    NativePageRow(["kind": "slider", "title": "Test", "value": value, "min": min, "max": max,
                   "step": step, "act": ["name": "set"]])
}
for bad in [Double.infinity, .nan, 0, -1, .leastNonzeroMagnitude] {
    precondition(slider(4, step: bad) == nil)
}
precondition(slider(.infinity) == nil && slider(.nan) == nil)
precondition(slider(4, min: -1e150) == nil && slider(4, max: Double(Int.max)) == nil)
for (input, expected) in [(1e150, 10.0), (-50.0, 0.0), (1.5, 1.5)] {
    guard case .slider(_, _, let actual, _, _, _, _, _) = slider(input, step: 0.5) else { preconditionFailure() }
    precondition(actual == expected)
}

// Catalog pages: header, numbered album tracks, card shelves (an empty shelf is dropped).
let catalogPage = NativePage(["title": "Альбом", "style": "catalog", "sections": [["rows": [
    ["kind": "hero", "style": "album", "title": "SZN", "subtitle": "OG Buda", "detail": "2025 · 12 треков", "cover": "https://x/c.jpg", "play": ["name": "searchItem", "args": ["kind": "playAll"]]],
    ["kind": "item", "title": "Интро", "number": 1],
    ["kind": "shelf", "items": [["title": "FREERIO", "subtitle": "2024", "path": "/public/album/1"], ["title": "no path"]]],
    ["kind": "shelf", "items": []],
]]]])!
let catalogRows = catalogPage.sections[0].rows
precondition(catalogPage.style == "catalog" && catalogRows.count == 3)
if case .hero(let style, let title, _, let detail, _, let play, let shuffle) = catalogRows[0] { precondition(style == "album" && title == "SZN" && detail == "2025 · 12 треков" && play?.name == "searchItem" && shuffle == nil) } else { preconditionFailure() }
if case .item(_, _, _, _, _, _, _, _, let number) = catalogRows[1] { precondition(number == 1) } else { preconditionFailure() }
if case .shelf(let items) = catalogRows[2] { precondition(items.count == 1 && items[0].path == "/public/album/1" && !items[0].round) } else { preconditionFailure() }
print("Native shell: described pages")

var wave = NativeWave(["own": true, "yandex": false, "playing": true, "loading": false, "active": NSNull()])
precondition(wave.sources == [.own, .online] && wave.preferred == .own)
precondition(wave.button(.own) == ("Слушать волну", "waveform", true) && wave.button(.online).title == "Включить радио")
wave.active = .online
precondition(wave.button(.online) == ("Пауза", "pause.fill", true) && wave.preferred == .online)
wave.playing = false; wave.loading = true
precondition(wave.button(.online).title == "Продолжить" && wave.button(.own) == ("Подбираю…", "waveform", false))
precondition(!NativeWave([:]).button(.yandex).enabled && NativeWave(["yandex": true]).preferred == .yandex && NativeWave([:]).preferred == .online)
print("Native shell: wave button")

let ui = NativeUiState(["path": "/liked", "loaded": true, "overlay": false, "wave": ["own": true],
    "now": ["id": "a", "title": "Ёлка", "artist": "Звери", "playing": true, "label": "Медиатека"],
    "toast": ["id": 3, "text": "Добавлено в очередь", "kind": "info"], "preparing": NSNull()])
precondition(ui.path == "/liked" && ui.loaded && ui.now?.title == "Ёлка" && ui.now?.playing == true && ui.toast == NativeToast(id: 3, text: "Добавлено в очередь", error: false))
precondition(ui.preparing == nil && ui.wave.own && NativeUiState([:]) == NativeUiState())
print("Native shell: page state")

precondition(NativeText.tracks(1) == "1 трек" && NativeText.tracks(3) == "3 трека" && NativeText.tracks(11) == "11 треков")
precondition(NativeText.tracks(22) == "22 трека" && NativeText.tracks(105) == "105 треков" && NativeText.tracks(0) == "0 треков")
precondition(NativeText.greeting(hour: 3) == "Доброй ночи" && NativeText.greeting(hour: 20) == "Добрый вечер")
print("Native shell: text")

let reactionSuite = "mora-reaction-test-" + UUID().uuidString
let reactionDefaults = UserDefaults(suiteName: reactionSuite)!
var outbox = NativeReactionOutbox(defaults: reactionDefaults)
outbox.set("track", 1)
precondition(NativeReactionOutbox(defaults: reactionDefaults).pending["track"] == 1)
outbox.set("track", -1)
outbox.acknowledge("track", 1)
precondition(outbox.pending["track"] == -1, "an older response cannot erase the latest reaction")
outbox.acknowledge("track", -1)
precondition(NativeReactionOutbox(defaults: reactionDefaults).pending.isEmpty)
outbox.set("", 1); outbox.set("bad", 7)
precondition(outbox.pending.isEmpty)
outbox.set("old", 1); outbox.set("kept", -1)
outbox.remap(["old": "kept"])
precondition(outbox.pending == ["kept": 1], "merging preserves pending likes")
outbox.acknowledge("kept", 1)
reactionDefaults.removePersistentDomain(forName: reactionSuite)

let previewPaused: [String: Any] = ["active": true, "playing": false, "entryId": "same", "controlRevision": 4, "epoch": 7]
precondition(NativePreviewResume.allowed(previewPaused, after: previewPaused))
precondition(!NativePreviewResume.allowed(previewPaused.merging(["controlRevision": 5]) { _, new in new }, after: previewPaused))
precondition(!NativePreviewResume.allowed(previewPaused.merging(["entryId": "next"]) { _, new in new }, after: previewPaused))
precondition(!NativePreviewResume.allowed(previewPaused.merging(["playing": true]) { _, new in new }, after: previewPaused))
precondition(!NativePreviewResume.allowed(previewPaused, after: [:]))

precondition(!NativePreviewResume.allowed(previewPaused.merging(["epoch": 8]) { _, new in new }, after: previewPaused))

let modes = NativePlaybackModes(["shuffle": true, "repeat": "one", "automix": false, "canShuffle": false])
precondition(modes.shuffle && modes.repeatMode == "one" && !modes.automix && !modes.canShuffle)
precondition(modes.repeatLabel == "Повтор трека")
precondition(NativePlaybackModes(["repeat": "all"]).repeatLabel == "Повтор очереди")
precondition(NativePlaybackModes(["repeat": 1]).repeatMode == "off")
precondition(NativePlaybackModes(["repeat": "invalid"]).repeatMode == "off")
precondition(NativeUiState(["playback": ["shuffle": true]]).playback.shuffle)
precondition(NativePlaybackModes().automix && NativePlaybackModes().canShuffle)
print("Native shell: queue modes, defaults and invalid repeat values")

precondition(NativeRoute.screen("/catalog/artist/77") == .page && NativeRoute.screen("/catalog/album/88") == .page)
precondition(NativeRoute.screen("/public/artist/UC123") == .page && NativeRoute.screen("/public/album/MPRE123") == .page && NativeRoute.screen("/soundcloud/artist/123") == .page)
precondition(NativeRoute.screen("/catalog/wrong/77") == .web)
precondition(NativeRoute.screen("/sound") == .page && NativeRoute.tab("/sound") == .home)
let searchState = NativeUiState(["search": ["q": String(repeating: "x", count: 250), "source": "yandex"]])
precondition(searchState.searchQuery?.count == 200 && searchState.searchSource == "yandex")
precondition(NativeUiState(["search": ["source": "wrong"]]).searchSource == nil)
let searchRows = NativeSearchResults(["session": "one", "more": true, "tracks": [["id": "one", "title": "Song", "explicit": true, "saved": true]], "artists": [["id": "artist", "title": "Artist", "path": "/catalog/artist/1"]]])!
precondition(searchRows.more && searchRows.tracks[0].explicit && searchRows.tracks[0].saved && searchRows.artists[0].path == "/catalog/artist/1")
precondition(NativeSearchResults(["session": ""]) == nil && NativeCatalogLink(["id": "x", "path": "https://bad"]) == nil)
print("Native search: routes, query validation and catalog rows")
precondition(NativeUiState(["search": ["type": "artist"]]).searchScope == "artist")
precondition(NativeUiState(["search": ["type": "wrong"]]).searchScope == nil)
let artistPath = "/artist/Artist%20One"
let internalArtistURL = URL(string: "mora-native:" + artistPath)!
precondition(internalArtistURL.scheme == "mora-native" && String(internalArtistURL.absoluteString.dropFirst("mora-native:".count)) == artistPath)
let parsedMenuPage = NativePage(["title": "Playlist", "style": "catalog",
    "menu": [["kind": "button", "title": "Rename", "symbol": "pencil", "act": ["name": "renamePlaylist"]],
             ["kind": "link", "title": "Mix", "symbol": "wand.and.stars", "path": "/playlist/1/mix"]],
    "sections": []])!
precondition(parsedMenuPage.style == "catalog" && parsedMenuPage.menu.count == 2)

print("MORA discovery: catalog, audio provider, routes and account state")
precondition(MoraFeed.resolve("yandex", linked: false) == .duo)
precondition(MoraFeed.resolve("ytmusic", linked: false) == .duo)
precondition(MoraFeed.choices(linked: true) == [.duo, .soundcloud, .yandex])
func discovery(_ provider: MoraFeed, _ seed: String, account: Int = 1, offline: Bool = false, retry: Int = 0) -> MoraFeedRequest {
    MoraFeedRequest(feed: provider, account: account, seed: seed, offline: offline, retry: retry)
}
let warm = discovery(.yandex, "A")
precondition(warm == discovery(.yandex, "B"))
precondition(!warm.canKeep(discovery(.yandex, "A", account: 2)))
precondition(!warm.canKeep(discovery(.yandex, "A", offline: true)))
precondition(discovery(.yandex, "A", retry: 1).canKeep(warm))
precondition(!warm.canKeep(discovery(.duo, "A")))
precondition(discovery(.duo, "A") != discovery(.duo, "B"))
precondition(discovery(.duo, "B").canKeep(discovery(.duo, "A")))
func tideVisible(_ y: CGFloat, height: CGFloat = 348) -> Bool {
    MoraTidePhase.intersects(height: height, viewport: CGRect(x: 0, y: y, width: 396, height: 720))
}
precondition(MoraTidePhase.intersects(height: 0, viewport: nil))
precondition(MoraTidePhase.intersects(height: 348, viewport: .zero))
precondition(tideVisible(600, height: 0))
precondition(tideVisible(-719) && tideVisible(347) && tideVisible(-80))
precondition(!tideVisible(-720) && !tideVisible(348) && !tideVisible(900))
for playing in [false, true] {
    var clock = MoraTidePhase()
    func rate(_ active: Bool = true, _ y: CGFloat = 0, _ foreground: Bool = true, _ reduced: Bool = false) -> Double {
        MoraTidePhase.rate(playing: playing, active: active, visible: tideVisible(y), foreground: foreground, reduced: reduced)
    }
    let normal = rate()
    precondition(normal == (playing ? 1.65 : 0.65))
    clock.setSpeed(normal, at: 0)
    for (index, halted) in [rate(false), rate(true, 900), rate(true, 0, false), rate(true, 0, true, true)].enumerated() {
        let now = Double(index * 100 + 1)
        precondition(halted == 0)
        clock.setSpeed(halted, at: now)
        let frozen = clock.value(at: now)
        precondition(clock.value(at: now + 60) == frozen)
        clock.setSpeed(normal, at: now + 60)
        precondition(clock.value(at: now + 60) == frozen)
        precondition(abs(clock.value(at: now + 61) - frozen - normal) < 1e-8)
    }
}
var tide = MoraTidePhase()
tide.setSpeed(0.65, at: 0)
let phaseAtTap = tide.value(at: 1234)
tide.setSpeed(1.65, at: 1234)
precondition(tide.value(at: 1234) == phaseAtTap)
precondition(abs(tide.value(at: 1235) - phaseAtTap - 1.65) < 1e-8)
tide.setSpeed(0, at: 1235)
precondition(tide.value(at: 2000) == tide.value(at: 1235))
let arcTracks = MoraFeed.duo.combine([
    "ytmusic": [["externalId":"a"], ["externalId":"b"]],
    "youtube": [["externalId":"x","playable":false], ["externalId":"c"], ["externalId":"a"]]
])
precondition(arcTracks.compactMap { $0["externalId"] as? String } == ["a","c","b"])
precondition(arcTracks.compactMap { $0["catalogOrigin"] as? String } == ["ytmusic","youtube","ytmusic"])
precondition(arcTracks.allSatisfy { $0["audioProvider"] as? String == "youtube" })
precondition(MoraFeed.duo.combine(["youtube":[["externalId":"c"]]]).count == 1)
precondition(MoraFeed.artistPath(["artistId":"../"], catalog:"youtube") == nil)
precondition(MoraFeed.artistPath(["artists":[["id":123]]], catalog:"yandex") == "/catalog/artist/123")
precondition(MoraFeed.artistPath(["artist_id":"55"], catalog:"soundcloud") == "/soundcloud/artist/55")
precondition(MoraFeed.artistPath(["artistId":"UCabcdefghijklmnopqrstuv"], catalog:"ytmusic") == "/public/artist/UCabcdefghijklmnopqrstuv")

precondition(!MoraFeedSwipe.horizontal(dx: 0, dy: -367))
precondition(!MoraFeedSwipe.horizontal(dx: 14, dy: 10))
precondition(!MoraFeedSwipe.horizontal(dx: 0, dy: 0))
precondition(MoraFeedSwipe.horizontal(dx: -15, dy: 10))
precondition(MoraFeedSwipe.horizontal(dx: 15, dy: -10))
let shortDrag = MoraFeedSwipe(from: .duo, linked: false, dx: -25, dy: 1, projected: -30, width: 360)!
precondition(!shortDrag.commits && shortDrag.target == .soundcloud)
precondition(shortDrag.weight(of: .yandex) == 0 && shortDrag.weight(of: .duo) + shortDrag.weight(of: .soundcloud) == 1)
precondition(MoraFeedSwipe(from: .duo, linked: true, dx: 55, dy: 90, projected: 190, width: 390) == nil)
let flick = MoraFeedSwipe(from: .duo, linked: true, dx: 35, dy: 0, projected: 220, width: 390)!
precondition(flick.commits && flick.target == .yandex)
let wrap = MoraFeedSwipe(from: .soundcloud, linked: false, dx: -480, dy: 0, projected: -500, width: 320)!
precondition(wrap.commits && wrap.target == .duo && wrap.progress == 1)
precondition(MoraFeedSwipe(from: .yandex, linked: false, dx: 75, dy: 0, projected: 100, width: 390) == nil)
print("MORA swipe: drag preview, cancellation, flick, wrap and account disconnect passed")

let yandexProfiles: [[String: Any]] = [
    ["name": "Soda Luv Tribute", "id": "30", "imageUrl": "wrong"],
    ["name": "SODA LUV", "id": "51", "imageUrl": "portrait"]
]
let exactArtist = MoraArtistProfile.match(" Soda   luv ", feed: .yandex, rows: yandexProfiles)
precondition(exactArtist?.path == "/catalog/artist/51" && exactArtist?.portrait == "portrait")
precondition(MoraArtistProfile.match("SODA LUV", feed: .yandex, rows: yandexProfiles + [["name": "SODA LUV", "id": "66"]]) == nil)
let channelID = "UC" + String(repeating: "A", count: 22)
let ytProfile = MoraArtistProfile.match("SODA LUV", feed: .duo, rows: [["artist": "SODA LUV", "artistId": channelID, "coverUrl": "album"]])
precondition(ytProfile?.path == "/public/artist/" + channelID && ytProfile?.portrait == nil)
let scRows: [[String: Any]] = [["artist": "SODA LUV", "uploader": "Other", "artist_id": "45"]]
precondition(MoraArtistProfile.match("SODA LUV", feed: .soundcloud, rows: scRows) == nil)
precondition(MoraArtistProfile.match("Other", feed: .soundcloud, rows: scRows)?.path == "/soundcloud/artist/45")
print("Artist routing: exact names, images, ambiguous results and provider identities passed")

precondition(NativeShelfItem(["title": "Album", "path": "/catalog/album/1", "detail": "2024"])?.subtitle == "2024")

var dock = MoraDockScroll()
dock.update(35)
precondition(!dock.compact)
dock.update(80)
dock.update(68)
precondition(dock.compact)
dock.update(60)
precondition(!dock.compact)
dock.update(87)
precondition(!dock.compact)
dock.update(108)
precondition(dock.compact)
dock.update(0)
precondition(!dock.compact)

func searchIdentity(_ source: String, account: Int, linked: Bool = true, offline: Bool = false, scope: String = "all") -> NativeSearchKey {
    NativeSearchKey(query: "alpha", source: source, scope: scope, offline: offline, linked: linked, generation: account)
}
let allProviders = searchIdentity("all", account: 3)
precondition(allProviders != searchIdentity("all", account: 4))
precondition(allProviders != searchIdentity("all", account: 3, linked: false))
precondition(allProviders != searchIdentity("all", account: 3, offline: true))
precondition(searchIdentity("yandex", account: 1) != searchIdentity("yandex", account: 1, scope: "track"))
for provider in ["duo", "soundcloud", "local"] {
    precondition(searchIdentity(provider, account: 1) == searchIdentity(provider, account: 2, linked: false))
}
let previousSearchBatch = NativeSearchBatch(key: allProviders)
precondition(previousSearchBatch != NativeSearchBatch(key: allProviders), "same-key refresh owns a new batch")
print("Native search query, account, scope and refresh ownership passed")

func pageScope(_ path: String, _ account: Int, _ source: NativeWaveSource? = nil) -> NativePageScope {
    NativePageScope(path: path, source: source, generation: account)
}
for path in ["/catalog/artist/local-id", "/catalog/playlist/test", "/yandex-playlists", "/wave"] {
    precondition(pageScope(path, 1) != pageScope(path, 2), "relink must invalidate protected content")
}
precondition(pageScope("/wave", 1, .own) == pageScope("/wave", 2, .own))
precondition(pageScope("/wave", 1, .yandex) != pageScope("/wave", 2, .yandex))
precondition(pageScope("/wave", 1, .own) != pageScope("/wave", 1, .online))
precondition(pageScope("/public/album/1", 1) == pageScope("/public/album/1", 2))
precondition(pageScope("/public/album/1", 1) != pageScope("/public/album/2", 1))
print("Page route, account and source scope passed")
