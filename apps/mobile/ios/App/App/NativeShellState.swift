import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

/// What the native shell shows, mapped from the page's snapshot (apps/web/src/lib/native-ui.ts).
/// Foundation only (swiftc test).
struct NativeTrack: Equatable, Identifiable {
    let id: String
    let title: String, artist: String, album: String
    /// Album and track credits; empty/nil for recordings without embedded tags.
    let albumArtist: String, genre: String
    let trackNo: Int?, year: Int?
    let duration: Double
    let playCount: Int
    let lastPlayedAt: Double
    var reaction: Int
    let likedAt: Double
    let cover: String?
    var ok: Bool
    let binding: String?
    /// Plays without the internet (downloaded, or a file of the library).
    let offline: Bool
    let provider: String, sourceKind: String
    let catalogArtists: [NativeCatalogLink]
    let pinned: Bool
    /// Lowercased, ё → е: what search-as-you-type matches against.
    let key: String

    init?(_ value: [String: Any]) {
        guard let id = value["id"] as? String, !id.isEmpty else { return nil }
        self.id = id
        title = value["title"] as? String ?? ""
        artist = value["artist"] as? String ?? ""
        album = value["album"] as? String ?? ""
        albumArtist = value["albumArtist"] as? String ?? value["album_artist"] as? String ?? ""
        genre = value["genre"] as? String ?? ""
        trackNo = (value["trackNo"] as? NSNumber)?.intValue ?? (value["track_no"] as? NSNumber)?.intValue
        year = (value["year"] as? NSNumber)?.intValue
        duration = max(0, value["duration"] as? Double ?? 0)
        playCount = max(0, (value["playCount"] as? NSNumber)?.intValue ?? (value["play_count"] as? NSNumber)?.intValue ?? 0)
        lastPlayedAt = (value["lastPlayedAt"] as? NSNumber)?.doubleValue ?? (value["last_played_at"] as? NSNumber)?.doubleValue ?? 0
        reaction = value["reaction"] as? Int ?? 0
        likedAt = (value["likedAt"] as? NSNumber)?.doubleValue ?? (value["addedAt"] as? NSNumber)?.doubleValue ?? 0
        cover = value["cover"] as? String
        ok = value["ok"] as? Bool ?? true
        binding = value["binding"] as? String
        offline = value["offline"] as? Bool == true
        provider = value["provider"] as? String ?? "local"
        sourceKind = value["sourceKind"] as? String ?? value["source_kind"] as? String ?? ""
        let refs = value["catalogArtists"] as? [[String: Any]] ?? []
        let prefix: String
        let pattern: String
        switch provider {
        case "yandex": prefix = "/catalog/artist/"; pattern = "^[0-9]{1,20}$"
        case "youtube": prefix = "/public/artist/"; pattern = "^UC[\\w-]{22}$"
        case "soundcloud": prefix = "/soundcloud/artist/"; pattern = "^[0-9]{1,20}$"
        default: prefix = ""; pattern = "^$"
        }
        catalogArtists = refs.compactMap { ref in
            guard !prefix.isEmpty, let id = ref["id"] as? String, id.range(of: pattern, options: .regularExpression) != nil,
                  let name = ref["name"] as? String, !name.isEmpty else { return nil }
            return NativeCatalogLink(["id": id, "title": name, "path": prefix + id])
        }
        pinned = (value["pinned"] as? NSNumber)?.boolValue == true
        key = NativeSearchText.normalize("\(title) \(artist) \(album)")
    }
    var liked: Bool { reaction > 0 }

    /// Both NativeLibraryStore and the page snapshot supply newest first.
    static func recentlyAdded(_ tracks: [NativeTrack]) -> [NativeTrack] {
        Array(tracks.prefix(24))
    }

    static func favorites(_ tracks: [NativeTrack]) -> [NativeTrack] {
        tracks.filter(\.liked).sorted { $0.likedAt == $1.likedAt ? $0.id < $1.id : $0.likedAt > $1.likedAt }
    }
}

struct NativeArtistStation: Identifiable {
    private static let splitRegex = try! NSRegularExpression(
        pattern: #",|&| feat\.? | ft\.? | featuring "#,
        options: [.caseInsensitive]
    )

    var id: String { NativeSearchText.normalize(artist) }
    let artist: String, cover: String?
    let score: Int, lastPlayedAt: Double

    static func primaryArtist(_ raw: String) -> String {
        let range = NSRange(raw.startIndex..., in: raw)
        let first = Self.splitRegex.firstMatch(in: raw, range: range).map {
            String(raw[..<Range($0.range, in: raw)!.lowerBound])
        } ?? raw
        return first.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func build(_ tracks: [NativeTrack]) -> [NativeArtistStation] {
        var stations: [String: NativeArtistStation] = [:]
        for track in tracks.sorted(by: { $0.lastPlayedAt == $1.lastPlayedAt ? $0.id < $1.id : $0.lastPlayedAt > $1.lastPlayedAt }) where track.ok && track.reaction >= 0 && (track.playCount > 0 || track.liked) {
            let artist = primaryArtist(track.artist)
            guard !artist.isEmpty else { continue }
            let key = NativeSearchText.normalize(artist), previous = stations[key]
            stations[key] = NativeArtistStation(artist: previous?.artist ?? artist, cover: previous?.cover ?? track.cover,
                score: (previous?.score ?? 0) + track.playCount + (track.liked ? 3 : 0),
                lastPlayedAt: max(previous?.lastPlayedAt ?? 0, track.lastPlayedAt))
        }
        return Array(stations.values.sorted {
            if $0.score != $1.score { return $0.score > $1.score }
            if $0.lastPlayedAt != $1.lastPlayedAt { return $0.lastPlayedAt > $1.lastPlayedAt }
            return $0.id < $1.id
        }.prefix(8))
    }
}

struct NativePlaylist: Equatable, Identifiable {
    let id: String, name: String, count: Int, cover: String?
    let createdAt: Double
    init?(_ value: [String: Any]) {
        guard let id = value["id"] as? String else { return nil }
        self.id = id
        name = value["name"] as? String ?? ""
        count = value["count"] as? Int ?? 0
        createdAt = (value["created_at"] as? NSNumber)?.doubleValue ?? 0
        cover = value["cover"] as? String
    }
}

struct NativeQueuedTrack: Equatable {
    let entryId: String, trackId: String
    init(entryId: String, trackId: String) {
        self.entryId = entryId
        self.trackId = trackId
    }
    init?(_ value: [String: Any]) {
        guard let entry = value["entryId"] as? String, let track = value["trackId"] as? String else { return nil }
        entryId = entry; trackId = track
    }
}

enum NativeWaveSource: String, CaseIterable { case own, online, yandex }

struct NativeWave: Equatable {
    var own = false, yandex = false, playing = false, loading = false
    var active: NativeWaveSource?
    var error: String?

    init() {}
    init(_ value: [String: Any]) {
        own = value["own"] as? Bool == true
        yandex = value["yandex"] as? Bool == true
        playing = value["playing"] as? Bool == true
        loading = value["loading"] as? Bool == true
        active = (value["active"] as? String).flatMap(NativeWaveSource.init(rawValue:))
        error = value["error"] as? String
    }

    var sources: [NativeWaveSource] { yandex ? [.own, .online, .yandex] : [.own, .online] }
    /// The switch position before the listener picks one (as on the web Home).
    var preferred: NativeWaveSource { active.flatMap { sources.contains($0) ? $0 : nil } ?? (yandex ? .yandex : own ? .own : .online) }

    /// The hero's Play button for the selected source.
    func button(_ source: NativeWaveSource) -> (title: String, symbol: String, enabled: Bool) {
        let selected = active == source
        if selected { return playing ? ("Пауза", "pause.fill", true) : ("Продолжить", "play.fill", true) }
        if loading { return ("Подбираю…", "waveform", false) }
        switch source {
        case .online: return ("Включить радио", "dot.radiowaves.left.and.right", true)
        case .own: return ("Слушать волну", "waveform", own)
        case .yandex: return ("Слушать волну", "waveform", yandex)
        }
    }
}

/// One cover can arrive late or be replaced without a change of queue index.
struct NativeMiniArtworkKey: Equatable {
    let entry: String
    let track: String
    let item: ObjectIdentifier?
}

struct NativeNow: Equatable {
    let id: String, title: String, artist: String, label: String
    let cover: String?
    let playing: Bool
    var entryId = ""
    var position = 0.0, duration = 0.0
}

struct NativeToast: Equatable { let id: Int, text: String, error: Bool }

struct NativePlaybackModes: Equatable {
    var shuffle = false, repeatMode = "off", automix = true, canShuffle = true
    init() {}
    init(_ value: [String: Any]) {
        shuffle = value["shuffle"] as? Bool == true
        if let mode = value["repeat"] as? String, ["off", "all", "one"].contains(mode) { repeatMode = mode }
        automix = value["automix"] as? Bool ?? true
        canShuffle = value["canShuffle"] as? Bool ?? true
    }
    var repeatLabel: String { repeatMode == "one" ? "Повтор трека" : repeatMode == "all" ? "Повтор очереди" : "Повтор выключен" }
}

/// The page's small state, sent whenever it changes.
struct NativeUiState: Equatable {
    var path = "/", loaded = false, overlay = false
    var wave = NativeWave()
    var playback = NativePlaybackModes()
    var now: NativeNow?
    /// The page sends the queue slice from the current entry, so `stationIndex` gives absolute positions.
    var queue: [NativeQueuedTrack] = []
    var stationIndex = 0, stationCount = 0
    var toast: NativeToast?
    var preparing: String?
    var searchQuery: String?, searchSource: String?, searchScope: String?

    init() {}
    init(_ value: [String: Any]) {
        path = value["path"] as? String ?? "/"
        loaded = value["loaded"] as? Bool == true
        overlay = value["overlay"] as? Bool == true
        wave = NativeWave(value["wave"] as? [String: Any] ?? [:])
        playback = NativePlaybackModes(value["playback"] as? [String: Any] ?? [:])
        if let now = value["now"] as? [String: Any], let id = now["id"] as? String {
            self.now = NativeNow(id: id, title: now["title"] as? String ?? "", artist: now["artist"] as? String ?? "",
                                 label: now["label"] as? String ?? "", cover: now["cover"] as? String, playing: now["playing"] as? Bool == true,
                                 entryId: now["entryId"] as? String ?? "", position: now["position"] as? Double ?? 0, duration: now["duration"] as? Double ?? 0)
        }
        if let toast = value["toast"] as? [String: Any], let id = toast["id"] as? Int, let text = toast["text"] as? String {
            self.toast = NativeToast(id: id, text: text, error: toast["kind"] as? String == "error")
        }
        queue = (value["queue"] as? [[String: Any]] ?? []).compactMap(NativeQueuedTrack.init)
        let station = value["station"] as? [String: Any] ?? [:]
        stationIndex = max(0, (station["index"] as? NSNumber)?.intValue ?? 0)
        stationCount = max(stationIndex, (station["count"] as? NSNumber)?.intValue ?? stationIndex)
        preparing = value["preparing"] as? String
        let search = value["search"] as? [String: Any] ?? [:]
        if let query = search["q"] as? String { searchQuery = String(query.prefix(200)) }
        if let scope = search["type"] as? String, ["all", "track", "artist", "album", "playlist"].contains(scope) { searchScope = scope }
        if let source = search["source"] as? String, ["all", "local", "duo", "ytmusic", "youtube", "soundcloud", "yandex"].contains(source) { searchSource = source }
    }
}

enum NativeScreen: Equatable { case home, more, liked, library, search, page, web }
enum NativeTab: String, CaseIterable { case home, search, library, settings }

/// The page's hash route decides what is on screen: ported routes are native, the rest stay web.
enum NativeRoute {
    /// A pushed page can still belong to Home. Only a repeat tap on its root scrolls.
    static func repeatsHome(_ tab: NativeTab, active: NativeTab, path: String, homeStack: [String]) -> Bool {
        tab == .home && active == .home && screen(path) == .home && homeStack.isEmpty
    }

    static func screen(_ path: String) -> NativeScreen {
        switch path {
        case "", "/": return .home
        case "/more": return .more
        case "/liked": return .liked
        case "/library", "/library/tracks", "/library/search": return .library
        case "/search", "/yandex": return .search
        // Described by the page (apps/web/src/lib/native-pages.ts `describe`, same routes).
        case "/library/albums", "/library/artists", "/library/playlists", "/history", "/wave", "/downloads", "/import", "/sources", "/settings", "/diagnostics", "/sound", "/backups", "/smart-playlists", "/duplicates", "/statistics", "/yandex-playlists", "/lan-sync":
            return .page
        default:
            let parts = path.split(separator: "/")
            if parts.count == 2 && ["smart-playlist", "track-edit"].contains(parts[0]) { return .page }
            if parts.count == 3 && parts[0] == "smart-playlist" && parts[2] == "edit" { return .page }
            if parts.count == 3 && parts[0] == "playlist" && parts[2] == "yandex-refresh" { return .page }
            if parts.count == 3 && ((["catalog", "public"].contains(parts.first) && ["artist", "album"].contains(parts[1])) || (parts.first == "catalog" && parts[1] == "playlist") || (parts.first == "soundcloud" && parts[1] == "artist")) { return .page }
            if (parts.first == "album" && parts.count == 3) || (["artist", "playlist"].contains(parts.first) && parts.count == 2) { return .page }
            return .web
        }
    }
    /// The highlighted tab, as in the web TabBar (apps/web/src/components/Layout.tsx).
    static func tab(_ path: String) -> NativeTab {
        func under(_ p: String) -> Bool { path == p || path.hasPrefix(p + "/") }
        if path == "/settings" { return .settings }
        if path == "/liked" || path == "/downloads" { return .library }
        if path == "/search" || ["/catalog", "/yandex", "/public", "/soundcloud"].contains(where: under) { return .search }
        if under("/library") || under("/playlist") || under("/album") || under("/artist") { return .library }
        return .home
    }
    static func root(_ tab: NativeTab) -> String {
        switch tab {
        case .home: return "/"
        case .library: return "/library"
        case .search: return "/search"
        case .settings: return "/settings"
        }
    }
}

/// A native page as the page describes it (apps/web/src/lib/native-pages.ts, `Screen`).
struct NativePageAct {
    struct CatalogRowID: Equatable {
        let provider: String
        let id: String
        let index: Int
    }

    var catalogRowID: CatalogRowID? {
        guard let row = catalogTrack, let index = args["index"] as? Int,
              let id = (row["externalId"] ?? row["id"] ?? row["libraryTrackId"]) as? String, !id.isEmpty else { return nil }
        let provider = (row["audioProvider"] as? String) ?? (row["provider"] as? String) ?? "yandex"
        return CatalogRowID(provider: provider, id: id, index: index)
    }

    var catalogTrack: [String: Any]? {
        guard name == "catalogPlay", let tracks = args["tracks"] as? [[String: Any]],
              let index = args["index"] as? Int, tracks.indices.contains(index) else { return nil }
        return tracks[index]
    }

    let name: String
    let args: [String: Any]
    init?(_ value: Any?) {
        guard let value = value as? [String: Any], let name = value["name"] as? String else { return nil }
        self.name = name
        args = value["args"] as? [String: Any] ?? [:]
    }
}

struct NativeItemAction {
    let title: String, symbol: String, act: NativePageAct, destructive: Bool
    init?(_ value: Any?) {
        guard let value = value as? [String: Any], let title = value["title"] as? String, let act = NativePageAct(value["act"]) else { return nil }
        self.title = title
        symbol = value["symbol"] as? String ?? "circle"
        self.act = act
        destructive = value["destructive"] as? Bool == true
    }
}

enum NativeTone: String { case ok, warn, error, accent }

enum NativePageRow {
    struct Confirm { let title: String, text: String, button: String }
    struct Prompt { let title: String, initial: String, placeholder: String }

    case text(title: String, detail: String?, value: String?, tone: NativeTone?)
    case toggle(title: String, detail: String?, on: Bool, act: NativePageAct, disabled: Bool)
    case choice(title: String, detail: String?, value: String, options: [(value: String, label: String)], act: NativePageAct, disabled: Bool)
    case slider(title: String, detail: String?, value: Double, range: ClosedRange<Double>, step: Double, unit: String, act: NativePageAct, disabled: Bool)
    case button(title: String, symbol: String?, act: NativePageAct, style: String?, disabled: Bool, confirm: Confirm?, prompt: Prompt?)
    case link(title: String, detail: String?, symbol: String?, path: String)
    case url(title: String, url: URL)
    case field(key: String, title: String, value: String, placeholder: String, secure: Bool, help: String?)
    case file(title: String, symbol: String?, types: [String], multiple: Bool, act: NativePageAct)
    case progress(title: String, value: Double?, detail: String?)
    /// `cover` is nil for rows without a picture, `.some(nil)` for a placeholder.
    /// `number` (an album's track list) is drawn in place of the cover.
    case item(title: String, subtitle: String?, cover: String??, tag: String?, tone: NativeTone?, path: String?, act: NativePageAct?, actions: [NativeItemAction], number: Int?)
    case track(id: String, remove: NativeItemAction?)
    /// A catalog page's header: an artist's full-width photo, or an album's centred cover, with play and shuffle.
    case hero(style: String, title: String, subtitle: String?, detail: String?, cover: String?, play: NativePageAct?, shuffle: NativePageAct?)
    /// A horizontal row of cards: albums, singles, artists.
    case shelf(items: [NativeShelfItem])

    init?(_ v: [String: Any]) {
        let title = v["title"] as? String ?? "", detail = v["detail"] as? String, disabled = v["disabled"] as? Bool == true
        switch v["kind"] as? String {
        case "text": self = .text(title: title, detail: detail, value: v["value"] as? String, tone: (v["tone"] as? String).flatMap(NativeTone.init))
        case "toggle":
            guard let act = NativePageAct(v["act"]) else { return nil }
            self = .toggle(title: title, detail: detail, on: v["on"] as? Bool == true, act: act, disabled: disabled)
        case "choice":
            guard let act = NativePageAct(v["act"]) else { return nil }
            let options = (v["options"] as? [[String]] ?? []).compactMap { $0.count == 2 ? (value: $0[0], label: $0[1]) : nil }
            self = .choice(title: title, detail: detail, value: v["value"] as? String ?? "", options: options, act: act, disabled: disabled)
        case "slider":
            // Both the integer label and SwiftUI's step count must be representable.
            guard let act = NativePageAct(v["act"]),
                  let lower = (v["min"] as? NSNumber)?.doubleValue,
                  let upper = (v["max"] as? NSNumber)?.doubleValue,
                  lower >= Double(Int.min), upper < Double(Int.max), lower < upper else { return nil }
            let step = (v["step"] as? NSNumber)?.doubleValue ?? 1
            let value = (v["value"] as? NSNumber)?.doubleValue ?? lower
            guard value.isFinite, step.isFinite, step > 0, (upper - lower) / step < Double(Int.max) else { return nil }
            self = .slider(title: title, detail: detail, value: min(upper, max(lower, value)), range: lower...upper, step: step,
                           unit: v["unit"] as? String ?? "", act: act, disabled: disabled)
        case "button":
            guard let act = NativePageAct(v["act"]) else { return nil }
            let c = v["confirm"] as? [String: Any], p = v["prompt"] as? [String: Any]
            self = .button(title: title, symbol: v["symbol"] as? String, act: act, style: v["style"] as? String, disabled: disabled,
                           confirm: c.map { Confirm(title: $0["title"] as? String ?? title, text: $0["text"] as? String ?? "", button: $0["button"] as? String ?? title) },
                           prompt: p.map { Prompt(title: $0["title"] as? String ?? title, initial: $0["initial"] as? String ?? "", placeholder: $0["placeholder"] as? String ?? "") })
        case "link":
            guard let path = v["path"] as? String else { return nil }
            self = .link(title: title, detail: detail, symbol: v["symbol"] as? String, path: path)
        case "url":
            guard let url = (v["url"] as? String).flatMap(URL.init(string:)), url.scheme == "https" else { return nil }
            self = .url(title: title, url: url)
        case "field":
            guard let key = v["key"] as? String else { return nil }
            self = .field(key: key, title: title, value: v["value"] as? String ?? "", placeholder: v["placeholder"] as? String ?? "", secure: v["secure"] as? Bool == true, help: v["help"] as? String)
        case "file":
            guard let act = NativePageAct(v["act"]) else { return nil }
            self = .file(title: title, symbol: v["symbol"] as? String, types: v["types"] as? [String] ?? [], multiple: v["multiple"] as? Bool == true, act: act)
        case "progress": self = .progress(title: title, value: (v["value"] as? NSNumber)?.doubleValue, detail: detail)
        case "item":
            let cover: String?? = v.keys.contains("cover") ? .some(v["cover"] as? String) : nil
            self = .item(title: title, subtitle: v["subtitle"] as? String, cover: cover, tag: v["tag"] as? String, tone: (v["tone"] as? String).flatMap(NativeTone.init),
                         path: v["path"] as? String, act: NativePageAct(v["act"]), actions: (v["actions"] as? [Any] ?? []).compactMap(NativeItemAction.init),
                         number: (v["number"] as? NSNumber)?.intValue)
        case "track":
            guard let id = v["id"] as? String else { return nil }
            self = .track(id: id, remove: NativeItemAction(v["remove"]))
        case "hero":
            self = .hero(style: v["style"] as? String == "artist" ? "artist" : "album", title: title, subtitle: v["subtitle"] as? String, detail: detail,
                         cover: v["cover"] as? String, play: NativePageAct(v["play"]), shuffle: NativePageAct(v["shuffle"]))
        case "shelf":
            let items = (v["items"] as? [[String: Any]] ?? []).compactMap(NativeShelfItem.init)
            guard !items.isEmpty else { return nil }
            self = .shelf(items: items)
        default: return nil
        }
    }

    /// What the page's search field matches (items and tracks only; other rows always show).
    var searchText: String? {
        switch self {
        case .item(let title, let subtitle, _, _, _, _, _, _, _): return NativeSearchText.normalize("\(title) \(subtitle ?? "")")
        default: return nil
        }
    }
}

struct NativeShelfItem: Identifiable {
    let title: String, subtitle: String?, cover: String?, path: String, round: Bool
    var id: String { path }
    init?(_ v: [String: Any]) {
        guard let title = v["title"] as? String, let path = v["path"] as? String else { return nil }
        self.title = title; self.path = path
        let subtitleText = v["subtitle"] as? String ?? ""
        let detail = v["detail"] as? String ?? ""
        subtitle = subtitleText.isEmpty ? (detail.isEmpty ? nil : detail) : subtitleText
        cover = v["cover"] as? String; round = v["round"] as? Bool == true
    }
}

struct NativePageSection {
    let title: String?, footer: String?
    let rows: [NativePageRow]
    /// Play context of the section's track rows: type, id and label for `play`.
    let play: [String: Any]?
    let reorder: NativePageAct?
}

/// The same route can represent different data after an account or Wave change.
struct NativePageScope: Equatable {
    let path: String
    let source: NativeWaveSource?
    let account: Int?

    init(path: String, source: NativeWaveSource?, generation: @autoclosure () -> Int) {
        self.path = path
        self.source = source
        let usesYandex = path.hasPrefix("/catalog/") || path == "/yandex-playlists" ||
            source == .yandex || (path == "/wave" && source == nil)
        account = usesYandex ? generation() : nil
    }
}

struct NativePage {
    let title: String
    let sections: [NativePageSection]
    let menu: [NativePageRow]
    let search: String?
    let refresh: Double?
    /// "catalog": artist and album pages, drawn as a plain list with large section titles.
    let style: String?

    init?(_ value: Any?) {
        guard let value = value as? [String: Any], let title = value["title"] as? String else { return nil }
        self.title = title
        sections = (value["sections"] as? [[String: Any]] ?? []).map { s in
            NativePageSection(title: s["title"] as? String, footer: s["footer"] as? String,
                              rows: (s["rows"] as? [[String: Any]] ?? []).compactMap(NativePageRow.init),
                              play: s["play"] as? [String: Any], reorder: NativePageAct(s["reorder"]))
        }
        menu = (value["menu"] as? [[String: Any]] ?? []).compactMap(NativePageRow.init)
        search = value["search"] as? String
        refresh = (value["refresh"] as? Double).flatMap { seconds in
            // Reject invalid bridge values before converting to a sleep duration.
            guard seconds > 0, seconds <= Double(UInt64.max / 1_000_000_000) else { return nil }
            return max(1, seconds)
        }
        style = value["style"] as? String
    }
}

/// Identity shared by the debounce, retry, pagination, and displayed results.
/// Account changes only affect searches that actually include Yandex.
struct NativeSearchKey: Equatable {
    let query: String
    let source: String
    let scope: String
    let offline: Bool
    let account: Int?

    init(query: String, source: String, scope: String, offline: Bool, linked: Bool, generation: Int) {
        self.query = query
        self.source = source
        self.scope = scope
        self.offline = offline
        account = linked && (source == "yandex" || source == "all") ? generation : nil
    }
}

/// A new refresh of the same query supersedes previously issued child work.
struct NativeSearchBatch: Equatable {
    let key: NativeSearchKey
    private let id = UUID()

    init(key: NativeSearchKey) { self.key = key }
}

enum NativeSearchText {
    private static let ruLocale = Locale(identifier: "ru_RU")
    static func normalize(_ text: String) -> String {
        text.lowercased(with: ruLocale).replacingOccurrences(of: "ё", with: "е")
    }
    /// Every word of the query must occur in title, artist or album (as the web search does).
    static func filter(_ tracks: [NativeTrack], _ query: String) -> [NativeTrack] {
        let parts = normalize(query).split(whereSeparator: \.isWhitespace)
        if parts.isEmpty { return tracks }
        return tracks.filter { t in parts.allSatisfy { t.key.contains($0) } }
    }
}

enum NativeText {
    /// 1 трек, 2 трека, 5 треков.
    static func tracks(_ n: Int) -> String {
        let d = n % 10, h = n % 100
        let word = d == 1 && h != 11 ? "трек" : (2...4).contains(d) && !(12...14).contains(h) ? "трека" : "треков"
        return "\(n) \(word)"
    }
    static func greeting(hour: Int) -> String {
        hour < 5 ? "Доброй ночи" : hour < 12 ? "Доброе утро" : hour < 18 ? "Добрый день" : "Добрый вечер"
    }
}


struct NativeReactionOutbox {
    private let defaults: UserDefaults
    private(set) var pending: [String: Int]
    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        pending = [:]
        for (id, raw) in defaults.dictionary(forKey: "mora.pendingReactions") ?? [:] {
            guard !id.isEmpty, id.utf8.count <= 512, let value = raw as? Int, [-1, 0, 1].contains(value) else { continue }
            pending[id] = value
        }
    }
    mutating func set(_ id: String, _ value: Int) {
        set([id], value)
    }
    mutating func set(_ ids: [String], _ value: Int) {
        guard [-1, 0, 1].contains(value) else { return }
        var changed = false
        for id in ids where !id.isEmpty && id.utf8.count <= 512 && pending[id] != value {
            pending[id] = value
            changed = true
        }
        if changed { defaults.set(pending, forKey: "mora.pendingReactions") }
    }
    mutating func acknowledge(_ id: String, _ value: Int) {
        guard pending[id] == value else { return }
        pending.removeValue(forKey: id)
        defaults.set(pending, forKey: "mora.pendingReactions")
    }
    mutating func remap(_ mapping: [String: String]) {
        var next: [String: Int] = [:]
        for (id, value) in pending {
            let key = mapping[id] ?? id, previous = next[key] ?? 0
            next[key] = value == 1 || previous == 1 ? 1 : value == -1 || previous == -1 ? -1 : 0
        }
        pending = next
        defaults.set(pending, forKey: "mora.pendingReactions")
    }
}


enum NativePreviewResume {
    static func allowed(_ current: [String: Any], after paused: [String: Any]) -> Bool {
        guard let entry = paused["entryId"] as? String, !entry.isEmpty,
              let revision = paused["controlRevision"] as? Int else { return false }
        return current["active"] as? Bool == true && current["playing"] as? Bool != true
            && current["entryId"] as? String == entry && current["controlRevision"] as? Int == revision
            && current["epoch"] as? Int == paused["epoch"] as? Int
    }
}
struct NativeCatalogLink: Identifiable, Equatable {
    let id: String, title: String, detail: String, path: String
    let cover: String?
    init?(_ value: [String: Any]) {
        guard let id = value["id"] as? String, let path = value["path"] as? String, path.hasPrefix("/") else { return nil }
        self.id = id; self.path = path; title = value["title"] as? String ?? ""
        detail = value["detail"] as? String ?? ""; cover = value["cover"] as? String
    }
}
struct NativeSearchHit: Identifiable {
    var id: String { track.id }
    let track: NativeTrack, explicit: Bool, saved: Bool, tags: String
    init?(_ value: [String: Any]) {
        guard let track = NativeTrack(value) else { return nil }
        self.track = track; explicit = value["explicit"] as? Bool == true
        saved = value["saved"] as? Bool == true; tags = value["tags"] as? String ?? ""
    }
}
struct NativeSearchResults {
    let session: String, tracks: [NativeSearchHit], artists: [NativeCatalogLink], albums: [NativeCatalogLink], playlists: [NativeCatalogLink], more: Bool
    init?(_ value: Any?) {
        guard let value = value as? [String: Any], let session = value["session"] as? String, !session.isEmpty else { return nil }
        self.session = session
        tracks = (value["tracks"] as? [[String: Any]] ?? []).compactMap(NativeSearchHit.init)
        artists = (value["artists"] as? [[String: Any]] ?? []).compactMap(NativeCatalogLink.init)
        albums = (value["albums"] as? [[String: Any]] ?? []).compactMap(NativeCatalogLink.init)
        playlists = (value["playlists"] as? [[String: Any]] ?? []).compactMap(NativeCatalogLink.init)
        more = value["more"] as? Bool == true
    }
    var isEmpty: Bool { tracks.isEmpty && artists.isEmpty && albums.isEmpty && playlists.isEmpty }
}

/// Only inputs that actually change a catalog request belong in the task identity.
struct MoraFeedRequest: Equatable {
    let feed: MoraFeed
    let account: Int
    let seed: String
    let offline: Bool
    let retry: Int

    init(feed: MoraFeed, account: Int, seed: String, offline: Bool, retry: Int) {
        self.feed = feed
        self.account = feed == .yandex ? account : 0
        self.seed = feed == .yandex ? "" : String(seed.prefix(180))
        self.offline = offline
        self.retry = retry
    }

    func canKeep(_ previous: Self?) -> Bool {
        guard let previous else { return false }
        return !offline && !previous.offline && previous.feed == feed && previous.account == account
    }
}

/// Advance continuously across Play/Pause, even after a long session.
struct MoraTidePhase {
    /// The named viewport is expressed in the canvas's local coordinates.
    /// An unresolved initial layout must not permanently stop the first frame.
    static func intersects(height: CGFloat, viewport: CGRect?) -> Bool {
        guard height > 0, height.isFinite, let viewport, viewport.height > 0,
              viewport.minY.isFinite, viewport.maxY.isFinite else { return true }
        return viewport.maxY > 0 && viewport.minY < height
    }

    static func rate(playing: Bool, active: Bool, visible: Bool, foreground: Bool, reduced: Bool) -> Double {
        guard active, visible, foreground, !reduced else { return 0 }
        return playing ? 1.65 : 0.65
    }

    private var anchor = ProcessInfo.processInfo.systemUptime
    private var phase = 0.0
    private var speed = 0.0
    func value(at now: TimeInterval) -> Double { phase + max(0, now - anchor) * speed }
    mutating func setSpeed(_ rate: Double, at now: TimeInterval) {
        phase = value(at: now)
        anchor = now
        speed = rate
    }
}

/// The recommendation catalog is independent of the current playback queue.
enum MoraFeed: String, CaseIterable {
    case duo, soundcloud, yandex

    static func choices(linked: Bool) -> [Self] {
        linked ? [.duo, .soundcloud, .yandex] : [.duo, .soundcloud]
    }

    static func resolve(_ key: String, linked: Bool) -> Self {
        choices(linked: linked).first { $0.rawValue == key } ?? .duo
    }

    var catalogs: [String] {
        self == .duo ? ["ytmusic", "youtube"] : [rawValue]
    }

    static func artistPath(_ item: [String: Any], catalog: String) -> String? {
        let first = (item["artists"] as? [[String: Any]])?.first
        let raw = item["artistId"] ?? item["artist_id"] ?? first?["id"]
        guard let id = (raw as? String) ?? (raw as? NSNumber)?.stringValue else { return nil }
        switch catalog {
        case "ytmusic", "youtube":
            guard id.range(of: "^UC[A-Za-z0-9_-]{22}$", options: .regularExpression) != nil else { return nil }
            return "/public/artist/" + id
        case "soundcloud", "yandex":
            guard id.range(of: "^[0-9]{1,20}$", options: .regularExpression) != nil else { return nil }
            return (catalog == "yandex" ? "/catalog/artist/" : "/soundcloud/artist/") + id
        default: return nil
        }
    }

    /// Interleave before trimming so a full first page cannot hide the second catalog.
    func combine(_ batches: [String: [[String: Any]]]) -> [[String: Any]] {
        var seen = Set<String>()
        var result: [[String: Any]] = []
        let pages = catalogs.map { key in
            (key, (batches[key] ?? []).filter { $0["playable"] as? Bool != false })
        }
        for index in 0..<(pages.map { $0.1.count }.max() ?? 0) {
            for (key, items) in pages where items.indices.contains(index) {
                var item = items[index]
                guard let id = item["externalId"] as? String, !id.isEmpty, seen.insert(id).inserted else { continue }
                item["catalogOrigin"] = key
                if item["audioProvider"] == nil {
                    item["audioProvider"] = self == .duo ? "youtube" : key
                }
                result.append(item)
                if result.count == 16 { return result }
            }
        }
        return result
    }
}

/// Keep the dock stable through small reversals and rubber-banding at either edge.
struct MoraDockScroll {
    private var anchor: CGFloat = 0
    private(set) var compact = false

    mutating func update(_ offset: CGFloat) {
        if compact {
            anchor = max(anchor, offset)
            if offset < 28 || offset < anchor - 18 {
                compact = false
                anchor = offset
            }
        } else {
            anchor = min(anchor, offset)
            if offset > 46 && offset > anchor + 34 {
                compact = true
                anchor = offset
            }
        }
    }
}

/// Live preview is transient. Only a completed horizontal swipe may change a catalog.
struct MoraFeedSwipe: Equatable {
    let source: MoraFeed
    let target: MoraFeed
    let progress: Double
    let direction: Double
    let commits: Bool

    // Check direction before a recognizer can preempt the vertical feed.
    static func horizontal(dx: Double, dy: Double) -> Bool {
        abs(dx) > abs(dy) * 1.4
    }

    init?(from source: MoraFeed, linked: Bool, dx: Double, dy: Double, projected: Double, width: Double) {
        let options = MoraFeed.choices(linked: linked)
        guard let index = options.firstIndex(of: source), width > 0,
              abs(dx) > 8, Self.horizontal(dx: dx, dy: dy) else { return nil }
        let step = dx < 0 ? 1 : -1
        self.source = source
        target = options[(index + step + options.count) % options.count]
        direction = Double(-step)
        progress = min(1, abs(dx) / (width * 0.54))
        commits = abs(dx) >= min(76, width * 0.2) ||
            (abs(dx) >= 24 && projected * direction >= width * 0.34)
    }

    func weight(of feed: MoraFeed) -> Double {
        if feed == source { return 1 - progress }
        return feed == target ? progress : 0
    }
}

struct MoraArtistProfile: Equatable {
    let path: String
    let portrait: String?

    static func key(_ name: String) -> String {
        NativeSearchText.normalize(name).split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// The uploader owns the SoundCloud ID. Publisher credits can refer to a different person.
    static func match(_ name: String, feed: MoraFeed, rows: [[String: Any]]) -> Self? {
        let target = key(name)
        guard !target.isEmpty else { return nil }
        var matches: [String: MoraArtistProfile] = [:]
        for row in rows {
            let field = feed == .yandex ? "name" : feed == .soundcloud ? "uploader" : "artist"
            guard let candidate = row[field] as? String, key(candidate) == target else { continue }
            var item = row
            if feed == .yandex { item["artistId"] = row["id"] }
            guard let path = MoraFeed.artistPath(item, catalog: feed.catalogs[0]) else { continue }
            let image = feed == .yandex ? row["imageUrl"] as? String : nil
            matches[path] = Self(path: path, portrait: image)
        }
        // Ambiguous artist names should lead to the selected catalog's search.
        return matches.count == 1 ? matches.values.first : nil
    }
}
