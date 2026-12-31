import Foundation

func require(_ condition: Bool, _ message: String) { precondition(condition, message) }
func rejects(_ message: String, _ operation: () throws -> Void) {
    do { try operation(); fatalError(message) } catch {}
}

let raw: [String: Any] = [
    "automix": ["enabled": true, "style": "smooth", "loudnessTarget": -16, "maxStretchPercent": 12.5, "futureOption": "keep"],
    "wave": ["continueRadio": false, "yandexSeeds": ["seed"]],
    "ui": ["motion": "reduced"],
    "sound": ["tone": ["enabled": true, "gains": [1, 2, 3]]],
    "analysis": ["onlyWhenIdle": true],
]
let state = try NativeSettingsState(raw)
require(state.bool("automix", "enabled", fallback: false), "Boolean value")
require(!state.bool("wave", "continueRadio", fallback: true), "Explicit false must not become the default")
require(!state.bool("downloads", "autoLiked", fallback: false), "Old settings receive download default")
require(state.bool("automix", "mixOnNext", fallback: true), "Old settings receive mix-on-next default")
require(state.string("ui", "motion", fallback: "system") == "reduced", "Motion preference")
require(state.number("automix", "maxStretchPercent", fallback: 0) == 12.5, "Fractional slider value")
require(state.number("automix", "enabled", fallback: 42) == 42, "Boolean is not a numeric slider value")
require(state.picker("automix", "loudnessTarget", fallback: "off") == "-16", "Numeric picker mapping")
require(state.picker("downloads", "keepWave", fallback: "0") == "0", "Missing numeric picker default")

// The party picker persists a NativeLayoutFont raw value independently of the portrait profile.
let partyChoices = NativeLayoutFont.allCases
require(partyChoices == [.system, .rounded, .serif, .monospaced], "Party font options")
require(Set(partyChoices.map(\.title)).count == partyChoices.count, "Distinct accessible font labels")
for choice in partyChoices {
    require(NativeLayoutFont(rawValue: choice.rawValue) == choice, "Stored party font round trip")
}
let legacy = NativeScreenAppearance(.home, ["order": ["liked", "wave"]])
require(legacy.visible.suffix(2) == [.releases, .charts], "Legacy Home gets both discovery shelves at the bottom")
let originalAppearance = state.nativeAppearance
require(originalAppearance[.home].order == NativeLayoutScreen.home.blocks, "Legacy Home keeps its original order")
require(originalAppearance[.player].visible == NativeLayoutScreen.player.blocks, "Legacy player keeps all blocks")
var profile = NativeAppearance([
    "home": ["order": ["liked", "liked", "unknown"], "hidden": ["greeting", "artwork"], "accent": "blue"],
    "player": ["order": ["transport", "seek"], "hidden": ["transport", "artwork", "volume"], "font": "serif"],
])
require(profile[.home].order.first == .liked && Set(profile[.home].order).count == 13, "Home filters duplicate/unknown blocks and appends missing blocks")
require(profile[.home].hidden == [.greeting] && profile[.home].accent == .blue, "Home supports independent visibility and color")
require(profile[.player].visible == [.transport, .seek, .track], "Core player actions stay visible")
profile[.player].move(.track, by: -1)
profile[.player].move(.track, by: -1)
let legacyLayout = NativeScreenAppearance(.player, ["order": ["volume", "track", "seek"], "font": "serif"])
require(legacyLayout.visible == [.track, .seek, .artwork, .transport] && legacyLayout.font == .serif, "Ignore obsolete volume control without losing saved layout")
profile[.player].setVisible(.artwork, true)
profile[.player].setVisible(.seek, false)
require(profile[.player].visible == [.transport, .track, .seek, .artwork], "Player reorder and optional visibility apply together")
require(profile[.player].font == .serif && NativeAppearance(profile.wire) == profile, "Appearance survives the wire round trip")
for layout in [originalAppearance[.player], profile[.player], legacyLayout] {
    let cover = layout.portraitPlayerBlocks(lyrics: false, queue: false)
    require(cover == layout.visible, "Cover respects the user's block order")
    for controls in [layout.portraitPlayerBlocks(lyrics: true, queue: false),
                     layout.portraitPlayerBlocks(lyrics: false, queue: true)] {
        require(controls == [.seek, .transport], "Text and queue pin scrubber above transport")
        for key in controls.map(\.rawValue) {
            require(cover.filter { $0.rawValue == key }.count == 1, "A control has exactly one matching cover key")
        }
    }
}
profile[.player] = NativeScreenAppearance(.player)
require(profile[.player] == originalAppearance[.player] && profile[.home].accent == .blue, "A screen reset preserves the other screen")

let changed = try state.replacing("automix", "enabled", with: false)
require(!changed.bool("automix", "enabled", fallback: true), "Edited key changes")
require(changed.string("automix", "futureOption", fallback: "") == "keep", "Other settings survive an edit")
require((changed.value("wave", "yandexSeeds") as? [String]) == ["seed"], "Other groups survive an edit")
let sound = changed.raw["sound"] as? [String: Any]
require((sound?["tone"] as? [String: Any])?["gains"] as? [Int] == [1, 2, 3], "Sound settings are preserved")
require(state.bool("automix", "enabled", fallback: false), "Editing does not mutate confirmed state")

let patch = NativeSettingsState.patch("downloads", "keepWave", try NativeSettingsState.pickerValue("20", numeric: true))
require(patch.count == 1 && (patch["downloads"] as? [String: Any])?.count == 1, "PUT sends only the edited key")
require(((patch["downloads"] as? [String: Any])?["keepWave"] as? NSNumber)?.doubleValue == 20, "Numeric picker sends a JSON number")
let disabledLoudness = try NativeSettingsState.pickerValue("off", numeric: true)
require(disabledLoudness is NSNull, "Disabled loudness is null, never zero")
let muted = try state.replacing("automix", "loudnessTarget", with: disabledLoudness)
require(muted.picker("automix", "loudnessTarget", fallback: "-16") == "off", "Null round-trips through the picker")
require(try NativeSettingsState.pickerValue("tight", numeric: false) as? String == "tight", "String picker remains a string")
let nullPatch = NativeSettingsState.patch("automix", "loudnessTarget", disabledLoudness)
let nullJSON = try JSONSerialization.data(withJSONObject: nullPatch)
let decoded = try JSONSerialization.jsonObject(with: nullJSON) as! [String: Any]
require((decoded["automix"] as? [String: Any])?["loudnessTarget"] is NSNull, "Wire patch preserves JSON null")
for invalid in ["no-number", "NaN", "infinity", ""] {
    rejects("Invalid number was accepted: \(invalid)") { _ = try NativeSettingsState.pickerValue(invalid, numeric: true) }
}
rejects("Incomplete server response was accepted") { _ = try NativeSettingsState(["automix": [:], "wave": [:]]) }
rejects("Malformed group was accepted") { _ = try NativeSettingsState(["automix": [], "wave": [:], "ui": [:]]) }

let backupData = Data("""
    {"format":"mora-playlists","version":1,"origin":"fixture","tracks":[],"playlists":[{"key":"p","name":"Плейлист","description":"","tracks":[]}]}
    """.utf8)
let backup = try NativeSettingsBackup(data: backupData, name: "Моя копия.json")
require(backup.count == 1 && backup.name == "Моя копия.json", "Backup inspection preserves count and filename")
require(backup.raw["origin"] as? String == "fixture", "Full backup object reaches the server validator unchanged")
for invalid in [
    "[]", "{}", "{broken}",
    "{\"format\":\"other\",\"version\":1,\"playlists\":[]}",
    "{\"format\":\"mora-playlists\",\"version\":1.5,\"playlists\":[]}",
    "{\"format\":\"mora-playlists\",\"version\":true,\"playlists\":[]}",
    "{\"format\":\"mora-playlists\",\"version\":1,\"playlists\":{}}",
] {
    rejects("Invalid backup was accepted") { _ = try NativeSettingsBackup(data: Data(invalid.utf8), name: "bad.json") }
}
rejects("Oversized backup was accepted") { _ = try NativeSettingsBackup(data: Data(repeating: 0, count: 16 * 1024 * 1024 + 1), name: "large.json") }
print("Native settings: patch isolation, defaults, numeric/null pickers, preserved sound and backup inspection passed")

// The switch on an album is the inverse of the global AutoMix preference.
var album = NativeAlbumTransitions()
require(!album.enabled, "default respects the album")
require(NativeAlbumTransitions.enabled(in: [:]) == nil, "missing group")
require(NativeAlbumTransitions.enabled(in: ["automix": ["respectAlbums": true]]) == false, "album through")
require(NativeAlbumTransitions.enabled(in: ["automix": ["respectAlbums": false]]) == true, "allow transitions")
album.load(false)
require(!album.request(false), "no identical PUT")
require(album.request(true), "writer starts once")
album.load(false)
require(album.enabled, "old load cannot hide pending value")
require(!album.request(false) && !album.enabled, "latest edit wins immediately")
require(!album.finish(true, saved: true), "first success has a successor")
require(album.finish(false, saved: false) && album.enabled, "roll back only to confirmed state")
require(album.request(false) && !album.request(true), "same writer across screens")
require(!album.finish(false, saved: false) && album.pending == true, "superseded failure still confirms latest choice")
require(album.finish(true, saved: true) && album.pending == nil, "finish")
require(album.request(false) && !album.request(true) && !album.request(false), "ABA")
require(album.finish(false, saved: true) && !album.enabled && album.pending == nil, "ABA needs just one PUT")
print("Album transition setting passed")

// A late settings response must retain the selected mode and style, but must
// still refresh fields not changed by the switch.
var edits = NativeMixEdits()
let oldMix: [String: Any] = ["automix": ["enabled": true, "style": "tight", "fallbackSeconds": 7], "wave": ["mood": "calm"]]
let read = edits
edits.note(enabled: false)
let offMix = edits.applying(to: oldMix, since: read)
let offOptions = offMix["automix"] as! [String: Any]
require(offOptions["enabled"] as? Bool == false && offOptions["style"] as? String == "tight", "only mode edited")
require((offMix["wave"] as? [String: String])?["mood"] == "calm", "preserve other sections")
edits.note(enabled: true, style: "smooth")
edits.note(enabled: false)
let lateMix = edits.applying(to: oldMix, since: read)["automix"] as! [String: Any]
require(lateMix["enabled"] as? Bool == false && lateMix["style"] as? String == "smooth", "stick to last style and switch")
require(lateMix["fallbackSeconds"] as? Int == 7, "allow unrelated edits")
let freshMix = edits.applying(to: oldMix, since: edits)["automix"] as! [String: Any]
require(freshMix["enabled"] as? Bool == true && freshMix["style"] as? String == "tight", "new reads can observe outside edits")
require(edits.applying(to: [:], since: read).isEmpty, "do not synthesize missing groups")
print("AutoMix edits and overlapping settings replies passed")
