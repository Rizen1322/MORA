import Foundation

/// Native artist/album catalog pages (`/catalog/...`, `/public/...`, `/soundcloud/...`) and
/// native Yandex catalog search sessions, backed by Swift providers with JSC API fallback.
/// Foundation-only (covered by standalone `swiftc` self-checks).
final class NativeCatalogState {
    typealias Request = (_ method: String, _ path: String, _ body: [String: Any]?) async throws -> [String: Any]
    typealias LocalTrackLookup = (_ provider: String, _ externalId: String) -> (trackId: String, saved: Bool, reaction: Int)?

    /// This switch is shared by all albums and AutoMix preferences.
    static let albumTransitionsRow: [String: Any] = [
        "kind": "toggle", "title": "Переходы между треками",
        "detail": "Для всех альбомов. Выключите, чтобы треки шли подряд без наложения.",
        "on": false, "act": ["name": "albumTransitions"],
    ]

    struct SearchSession {
        let id: String
        let source: String
        let query: String
        let scope: String
        var page: Int
        var items: [[String: Any]]
        var artists: [[String: Any]]
        var albums: [[String: Any]]
        var playlists: [[String: Any]]
        var more: Bool
        let context: [String: Any]
    }

    private struct CachedPage {
        let data: [String: Any]
        let expires: Date
    }

    private let now: () -> Date
    // Requests resume concurrently. Keep mutations synchronous and never lock across an await.
    private let stateLock = NSRecursiveLock()
    private var cache: [String: CachedPage] = [:]
    private var _pageGeneration = 0
    private var pageGeneration: Int { stateLock.withLock { _pageGeneration } }
    private var _yandexGeneration = 0
    var yandexGeneration: Int { stateLock.withLock { _yandexGeneration } }
    /// Stage 3: SoundCloud, Public (YouTube Music) and Yandex catalog providers in Swift.
    var soundcloud: NativeSoundCloud? = .live
    var publicCatalog: NativePublicCatalog? = .live
    var yandex: NativeYandexCatalog?

    init(now: @escaping () -> Date = Date.init) {
        self.now = now
    }

    /// Search sessions keyed by token (bounded to 24, matching lib/native-catalog.ts).
    private var searchSessions: [String: SearchSession] = [:]
    private var searchSessionOrder: [String] = []
    /// Optimistic reactions for remote catalog tracks not yet imported into local SQLite.
    private var _externalReactions: [String: Int] = [:]
    private var externalReactions: [String: Int] { stateLock.withLock { _externalReactions } }

    /// Simulator UI check fixtures (never active in production unless explicitly installed).
    private var fixtures: [String: [String: Any]] = [:]
    private var searchFixtures: [String: [String: Any]] = [:]
    private var _recordedSearchQueries: [String] = []
    var recordedSearchQueries: [String] { stateLock.withLock { _recordedSearchQueries } }

    private func recordQuery(_ query: String) {
        stateLock.withLock {
            if _recordedSearchQueries.count == 24 { _recordedSearchQueries.removeFirst() }
            _recordedSearchQueries.append(query)
        }
    }

    func installFixture(_ path: String, _ page: [String: Any]) {
        stateLock.lock(); defer { stateLock.unlock() }
        fixtures[path] = page; cache.removeAll(); _pageGeneration += 1
    }
    func removeFixtures() {
        stateLock.lock(); defer { stateLock.unlock() }
        fixtures.removeAll(); cache.removeAll(); _pageGeneration += 1
    }

    func installSearchFixture(_ source: String, _ result: [String: Any]) {
        stateLock.lock(); defer { stateLock.unlock() }
        searchFixtures[source] = result
    }
    func removeSearchFixtures() {
        stateLock.lock(); defer { stateLock.unlock() }
        searchFixtures.removeAll()
        _recordedSearchQueries.removeAll()
    }

    /// A catalog track action (like/save/queue) or pull-to-refresh invalidated cached state.
    func invalidate() {
        stateLock.lock(); defer { stateLock.unlock() }
        cache.removeAll()
        _pageGeneration += 1
        yandex?.invalidate()
        publicCatalog?.invalidate()
    }

    func resetNetworkBreakers() {
        publicCatalog?.resetBreakers()
        soundcloud?.resetBreakers()
    }

    /// Drops Yandex account credentials and cached Yandex pages/sessions when account changes.
    func clearYandex() {
        stateLock.lock(); defer { stateLock.unlock() }
        for key in cache.keys where key.hasPrefix("yandex/") { cache.removeValue(forKey: key) }
        for (sid, session) in searchSessions where session.source == "yandex" {
            searchSessions.removeValue(forKey: sid)
            searchSessionOrder.removeAll { $0 == sid }
        }
        for key in externalReactions.keys where key.hasPrefix("yandex:") {
            _externalReactions.removeValue(forKey: key)
        }
        _pageGeneration += 1
        _yandexGeneration += 1
        yandex?.clear()
    }

    private func cached(_ key: String) -> [String: Any]? {
        stateLock.lock(); defer { stateLock.unlock() }
        guard let entry = cache[key] else { return nil }
        if entry.expires > now() { return entry.data }
        cache.removeValue(forKey: key)
        return nil
    }

    private func store(_ key: String, data: [String: Any], generation: Int) {
        stateLock.lock(); defer { stateLock.unlock() }
        guard !Task.isCancelled, generation == _pageGeneration else { return }
        if cache[key] == nil && cache.count >= 40,
           let oldest = cache.min(by: { $0.value.expires < $1.value.expires })?.key {
            cache.removeValue(forKey: oldest)
        }
        let ttl: TimeInterval = key.hasPrefix("yandex/") ? 120 : 300
        cache[key] = CachedPage(data: data, expires: now().addingTimeInterval(ttl))
    }

    func setExternalReaction(provider: String, externalId: String, value: Int) {
        stateLock.lock(); defer { stateLock.unlock() }
        guard !provider.isEmpty, !externalId.isEmpty else { return }
        _externalReactions["\(provider):\(externalId)"] = value
    }

    static func handles(_ path: String) -> Bool {
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count == 3 else { return false }
        if parts[0] == "catalog" { return ["artist", "album", "playlist"].contains(parts[1]) }
        if parts[0] == "public" { return ["artist", "album"].contains(parts[1]) }
        return parts[0] == "soundcloud" && parts[1] == "artist"
    }

    static func supports(_ name: String) -> Bool {
        name == "catalogMore" || name == "catalogMoreTracks"
    }

    /// The two cursors share a cache entry. Merge against its latest contents
    /// under the same lock, including when the older network call returns last.
    private func mergeArtistPage(_ key: String, generation: Int, snapshot: [String: Any],
                                 cursor: String, page: Int, apply: (inout [String: Any]) -> Void) throws {
        try stateLock.withLock {
            guard !Task.isCancelled, _pageGeneration == generation else { throw CancellationError() }
            var latest = cached(key) ?? snapshot
            if let current = latest[cursor] as? Int, current >= page { return }
            apply(&latest)
            latest[cursor] = page
            store(key, data: latest, generation: generation)
        }
    }

    func execute(_ name: String, _ args: [String: Any], request: Request) async throws {
        guard Self.supports(name), let id = args["id"] as? String, !id.isEmpty else { return }
        let key = "yandex/artist/\(id)"
        let pageGen = pageGeneration
        let data = cached(key) ?? [:]
        if name == "catalogMoreTracks" {
            guard let yandex, data["hasMoreTracks"] as? Bool != false else { return }
            let current = data["trackPage"] as? Int ?? -1
            guard (-1..<100).contains(current) else { return }
            let page = current + 1
            let result = try await yandex.artistTracks(id, page: page)
            try mergeArtistPage(key, generation: pageGen, snapshot: data, cursor: "trackPage", page: page) { latest in
                let tracks = (latest["allTracks"] as? [[String: Any]] ?? []) + result.tracks
                latest["allTracks"] = Self.unique(tracks) { ($0["externalId"] ?? $0["id"]) as? String ?? "" }
                latest["hasMoreTracks"] = page < 100 && result.more
            }
            return
        }
        let nextPage = data["page"] as? Int ?? 0
        guard (0..<100).contains(nextPage), data["hasMoreAlbums"] as? Bool != false else { return }
        let more: [String: Any]
        if let yandex {
            more = try await yandex.artistPage(id, page: nextPage + 1)
        } else {
            more = try await request("GET", "/api/catalog/yandex/artists/\(Self.enc(id))?page=\(nextPage + 1)&sort=year", nil)
        }
        try mergeArtistPage(key, generation: pageGen, snapshot: data, cursor: "page", page: nextPage + 1) { latest in
            let existing = latest["albums"] as? [[String: Any]] ?? []
            let added = more["albums"] as? [[String: Any]] ?? []
            var seen = Set(existing.compactMap { $0["id"] as? String })
            latest["albums"] = existing + added.filter {
                guard let aid = $0["id"] as? String else { return false }
                return seen.insert(aid).inserted
            }
            latest["hasMoreAlbums"] = nextPage + 1 < 100 && more["hasMoreAlbums"] as? Bool == true
        }
    }

    /// One user action drains the provider cursor. Only materialize the SwiftUI rows once.
    func completeArtistSection(_ name: String, args: [String: Any], request: Request) async throws {
        guard Self.supports(name), let id = args["id"] as? String, !id.isEmpty else { return }
        let key = "yandex/artist/" + id
        let tracks = name == "catalogMoreTracks"
        let flag = tracks ? "hasMoreTracks" : "hasMoreAlbums"
        let generation = pageGeneration
        let account = yandexGeneration
        if cached(key) == nil {
            _ = try await page("/catalog/artist/" + Self.enc(id), request: request)
        }
        var previousPage: Set<String>?
        while let data = cached(key), data[flag] as? Bool != false {
            try Task.checkCancellation()
            guard generation == pageGeneration, account == yandexGeneration else { throw CancellationError() }
            if tracks && yandex == nil { throw CancellationError() }
            let cursor = tracks ? "trackPage" : "page"
            let before = data[cursor] as? Int ?? (tracks ? -1 : 0)
            try await execute(name, args, request: request)
            guard generation == pageGeneration, account == yandexGeneration, let latest = cached(key) else { throw CancellationError() }
            if latest[flag] as? Bool != true { break }
            let items = latest[tracks ? "allTracks" : "albums"] as? [[String: Any]] ?? []
            let tail = Set(items.suffix(10).compactMap { ($0["externalId"] ?? $0["id"]) as? String })
            guard (latest[cursor] as? Int ?? before) > before, tail != previousPage else {
                throw NSError(domain: "NativeCatalogState", code: 4, userInfo: [NSLocalizedDescriptionKey: "Сервис повторил страницу. Попробуйте загрузить продолжение позже."])
            }
            previousPage = tail
        }
    }

    func page(_ path: String, request: Request, localLookup: LocalTrackLookup? = nil) async throws -> [String: Any] {
        if let fixture = stateLock.withLock({ fixtures[path] }) { return fixture }
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count == 3, ["artist", "album", "playlist"].contains(parts[1]) else {
            throw NSError(domain: "NativeCatalogState", code: 1, userInfo: [NSLocalizedDescriptionKey: "Неизвестная страница каталога"])
        }
        let source = parts[0], kind = parts[1]
        let id = parts[2].removingPercentEncoding ?? parts[2]
        let enc = Self.enc(id)

        let pageGen = pageGeneration
        if source == "catalog" {
            let account = yandexGeneration
            if kind == "playlist" {
                let key = "yandex/playlist/\(id)"
                let data: [String: Any]
                if let hit = cached(key) { data = hit }
                else {
                    guard let yandex else {
                        throw NSError(domain: "NativeCatalogState", code: 1, userInfo: [NSLocalizedDescriptionKey: "Подключите аккаунт Яндекс Музыки"])
                    }
                    let loaded = try await yandex.playlistPage(id)
                    guard yandexGeneration == account else { throw CancellationError() }
                    store(key, data: loaded, generation: pageGen)
                    data = loaded
                }
                let playlist = data["playlist"] as? [String: Any] ?? [:]
                let title = playlist["title"] as? String ?? ""
                let tracks = Self.enrichTracks(data["tracks"] as? [[String: Any]] ?? [], defaultProvider: "yandex", lookup: localLookup, pendingReactions: externalReactions)
                let ownerName = playlist["ownerName"] as? String
                let detail = Self.tracksWord(tracks.count)
                var sections: [[String: Any]] = [
                    ["rows": [Self.hero(style: "album", title: title, cover: playlist["imageUrl"] as? String, subtitle: ownerName, detail: detail, playable: !tracks.isEmpty, items: tracks, context: ["type": "playlist", "id": id, "label": title])]],
                    ["rows": Self.trackRows(tracks, numbered: true, source: "yandex", context: ["type": "playlist", "id": id, "label": title])],
                ]
                if let desc = data["description"] as? String, !desc.isEmpty {
                    sections.append(["title": "Описание", "rows": [["kind": "text", "title": desc]]])
                }
                return ["title": title, "style": "catalog", "sections": sections]
            }
            if kind == "album" {
                let key = "yandex/album/\(id)"
                let data: [String: Any]
                if let hit = cached(key) { data = hit }
                else {
                    let loaded: [String: Any]
                    if let yandex { loaded = try await yandex.albumPage(id) }
                    else { loaded = try await request("GET", "/api/catalog/yandex/albums/\(enc)", nil) }
                    guard yandexGeneration == account else { throw CancellationError() }
                    store(key, data: loaded, generation: pageGen)
                    data = loaded
                }
                let album = data["album"] as? [String: Any] ?? [:]
                let title = album["title"] as? String ?? ""
                let tracks = Self.enrichTracks(data["tracks"] as? [[String: Any]] ?? [], defaultProvider: "yandex", lookup: localLookup, pendingReactions: externalReactions)
                let artists = album["artists"] as? [[String: Any]] ?? []
                let subtitle = artists.compactMap { $0["name"] as? String }.joined(separator: ", ")
                let year = (album["year"] as? NSNumber).map { String($0.intValue) }
                let detail = [year, Self.tracksWord(tracks.count)].compactMap { $0 }.joined(separator: " · ")
                return [
                    "title": title,
                    "style": "catalog",
                    "sections": [
                        ["rows": [Self.hero(style: "album", title: title, cover: album["imageUrl"] as? String, subtitle: subtitle, detail: detail, playable: !tracks.isEmpty, items: tracks, context: ["type": "album", "id": id, "label": title])]],
                        ["title": "Переходы", "rows": [Self.albumTransitionsRow]],
                        ["rows": Self.trackRows(tracks, numbered: true, source: "yandex", context: ["type": "album", "id": id, "label": title])],
                        ["title": "Исполнители", "rows": Self.shelf(artists.map { Self.artistLink($0, pathPrefix: "/catalog/artist/") }, round: true)],
                    ],
                ]
            }

            let key = "yandex/artist/\(id)"
            let data: [String: Any]
            if let hit = cached(key) { data = hit }
            else {
                var loaded: [String: Any]
                if let yandex { loaded = try await yandex.artistPage(id, page: 0) }
                else { loaded = try await request("GET", "/api/catalog/yandex/artists/\(enc)?page=0&sort=year", nil) }
                guard yandexGeneration == account else { throw CancellationError() }
                loaded["page"] = 0
                store(key, data: loaded, generation: pageGen)
                data = loaded
            }
            let artist = data["artist"] as? [String: Any] ?? [:]
            let name = artist["name"] as? String ?? ""
            let popular = Self.enrichTracks(data["popularTracks"] as? [[String: Any]] ?? [], defaultProvider: "yandex", lookup: localLookup, pendingReactions: externalReactions)
            let albums = data["albums"] as? [[String: Any]] ?? []
            let similar = data["similarArtists"] as? [[String: Any]] ?? []
            let genres = (artist["genres"] as? [String] ?? []).joined(separator: " · ")
            let hasMore = data["hasMoreAlbums"] as? Bool == true
            var albumRows = Self.shelf(albums.map { Self.albumLink($0) }, round: false)
            if hasMore {
                albumRows.append(["kind": "button", "title": "Показать все альбомы", "symbol": "square.stack", "act": ["name": "catalogMore", "args": ["id": id]]])
            }
            let allTracks = data["allTracks"] as? [[String: Any]]
            let tracks = allTracks.map { Self.enrichTracks($0, defaultProvider: "yandex", lookup: localLookup, pendingReactions: externalReactions) } ?? popular
            let context: [String: Any] = ["type": "artist", "id": id, "label": name]
            var trackRows = Self.trackRows(tracks, numbered: false, source: "yandex", context: context)
            if yandex != nil, data["hasMoreTracks"] as? Bool != false {
                trackRows.append(["kind": "button", "title": allTracks == nil ? "Все треки" : "Загрузить ещё треки",
                                  "symbol": "music.note.list", "act": ["name": "catalogMoreTracks", "args": ["id": id]]])
            }
            var sections: [[String: Any]] = [
                ["rows": [Self.hero(style: "artist", title: name, cover: artist["imageUrl"] as? String, subtitle: genres, detail: nil, playable: !tracks.isEmpty, items: tracks, context: context)]],
                ["title": allTracks == nil ? "Популярные треки" : "Треки", "rows": trackRows],
                ["title": "Альбомы", "rows": albumRows],
                ["title": "Похожие исполнители", "rows": Self.shelf(similar.map { Self.artistLink($0, pathPrefix: "/catalog/artist/") }, round: true)],
            ]
            if let desc = artist["description"] as? String, !desc.isEmpty {
                sections.append(["title": "Об исполнителе", "rows": [["kind": "text", "title": desc]]])
            }
            return ["title": name, "style": "catalog", "sections": sections]
        }

        let key = "\(source)/\(kind)/\(id)"
        let data: [String: Any]
        if let hit = cached(key) { data = hit }
        else {
            var nativePage: [String: Any]?
            do {
                if source == "soundcloud", kind == "artist", let soundcloud {
                    nativePage = try await soundcloud.artist(id)
                } else if source == "public", let publicCatalog {
                    nativePage = try await (kind == "artist" ? publicCatalog.artist(id) : publicCatalog.album(id))
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch let failure as NativePublicCatalog.Failure where failure.statusCode == 503 || failure.statusCode == 504 {
                throw failure
            } catch let error as NSError where error.domain == NSURLErrorDomain && [
                NSURLErrorNotConnectedToInternet, NSURLErrorTimedOut, NSURLErrorNetworkConnectionLost,
                NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed, NSURLErrorCannotConnectToHost
            ].contains(error.code) {
                throw NSError(domain: "NativeCatalogState", code: error.code, userInfo: [NSLocalizedDescriptionKey: "Нет подключения к интернету"])
            } catch {
                if source == "soundcloud", let scErr = error as? NativeSoundCloud.Failure,
                   scErr.message.contains("интернету") || scErr.message.contains("сеть") || scErr.message.contains("вовремя") {
                    throw scErr
                }
                nativePage = nil
            }
            try Task.checkCancellation()
            if let nativePage, !(nativePage["tracks"] as? [Any] ?? []).isEmpty || !(nativePage["title"] as? String ?? "").isEmpty {
                store(key, data: nativePage, generation: pageGen)
                data = nativePage
            } else {
                let url = source == "soundcloud"
                    ? "/api/catalog/soundcloud/artists/\(enc)"
                    : "/api/catalog/public/\(kind == "artist" ? "artists" : "albums")/\(enc)"
                let loaded = try await request("GET", url, nil)
                store(key, data: loaded, generation: pageGen)
                data = loaded
            }
        }
        let title = data["title"] as? String ?? ""
        let defaultProvider = source == "soundcloud" ? "soundcloud" : "youtube"
        let tracks = Self.enrichTracks(data["tracks"] as? [[String: Any]] ?? [], defaultProvider: defaultProvider, lookup: localLookup, pendingReactions: externalReactions)
        let src = data["source"] as? String ?? source
        let albums = (data["albums"] as? [[String: Any]] ?? []).enumerated().sorted {
            let left = $0.element["year"] as? Int ?? 0, right = $1.element["year"] as? Int ?? 0
            return left == right ? $0.offset < $1.offset : left > right
        }.map(\.element)
        let isArtist = kind == "artist"
        let heroSub = isArtist ? (data["description"] as? String) : (tracks.first?["artist"] as? String)
        let heroDetail = isArtist ? nil : Self.tracksWord(tracks.count)
        let context: [String: Any] = ["type": kind, "id": id, "label": title]
        var trackSection: [String: Any] = ["rows": Self.trackRows(tracks, numbered: !isArtist, source: src, context: context)]
        if isArtist { trackSection["title"] = "Треки" }
        if data["limited"] as? Bool == true { trackSection["footer"] = "Показаны записи, доступные в этом источнике." }
        var sections: [[String: Any]] = [
            ["rows": [Self.hero(style: isArtist ? "artist" : "album", title: title, cover: data["coverUrl"] as? String, subtitle: heroSub, detail: heroDetail, playable: !tracks.isEmpty, items: tracks, context: context)]],
            trackSection,
        ]
        if !isArtist { sections.insert(["title": "Переходы", "rows": [Self.albumTransitionsRow]], at: 1) }
        if !albums.isEmpty {
            let links: [[String: Any]] = albums.compactMap { album in
                guard let aid = album["id"] as? String, let atitle = album["title"] as? String else { return nil }
                var card: [String: Any] = [
                    "id": aid,
                    "title": atitle,
                    "detail": [album["artist"] as? String, (album["year"] as? NSNumber)?.stringValue ?? album["year"] as? String]
                        .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "),
                    "path": "/public/album/\(Self.enc(aid))",
                ]
                if let cover = album["coverUrl"] as? String { card["cover"] = cover }
                return card
            }
            sections.append(["title": "Альбомы", "rows": Self.shelf(links, round: false)])
        }
        return ["title": title, "style": "catalog", "sections": sections]
    }

    // MARK: Native Yandex Search

    func searchSession(_ id: String) -> SearchSession? {
        stateLock.withLock { searchSessions[id] }
    }

    /// Runs Yandex Music search or Home likes feed directly in Swift (with JSC API fallback),
    /// returning the exact dictionary shape consumed by `NativeSearchResults`.
    func searchYandex(query: String, scope: String, more: Bool, previousSession: String?,
                      request: Request, localLookup: LocalTrackLookup? = nil) async throws -> [String: Any] {
        let cleanQuery = String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
        if let fixture = stateLock.withLock({ searchFixtures["yandex"] }) {
            recordQuery(cleanQuery)
            return fixture
        }
        let validScope = ["track", "artist", "album", "playlist"].contains(scope) ? scope : "all"
        let account = yandexGeneration
        let previous: SearchSession?
        if more {
            guard let previousSession, let prev = searchSession(previousSession) else {
                throw NSError(domain: "NativeCatalogState", code: 2, userInfo: [NSLocalizedDescriptionKey: "Результаты устарели. Повторите поиск."])
            }
            guard prev.source == "yandex", prev.query == cleanQuery, prev.scope == validScope else {
                throw NSError(domain: "NativeCatalogState", code: 3, userInfo: [NSLocalizedDescriptionKey: "Поиск уже изменился"])
            }
            guard prev.more, (0..<100).contains(prev.page) else {
                throw NSError(domain: "NativeCatalogState", code: 4, userInfo: [NSLocalizedDescriptionKey: "Больше результатов нет"])
            }
            previous = prev
        } else {
            previous = nil
        }

        let nextPage = previous.map { $0.page + 1 } ?? 0

        let found: [String: Any]
        if let yandex {
            found = cleanQuery.isEmpty ? try await yandex.home() : try await yandex.search(cleanQuery, page: nextPage, type: validScope)
        } else {
            let path = cleanQuery.isEmpty
                ? "/api/catalog/yandex/home"
                : "/api/catalog/yandex/search?q=\(Self.enc(cleanQuery))&page=\(nextPage)&type=\(Self.enc(validScope))"
            found = try await request("GET", path, nil)
        }
        guard !Task.isCancelled, yandexGeneration == account else { throw CancellationError() }
        if let returnedPage = found["page"], returnedPage as? Int != nextPage {
            throw NSError(domain: "NativeCatalogState", code: 4, userInfo: [NSLocalizedDescriptionKey: "Сервис вернул другую страницу. Повторите загрузку."])
        }

        let incomingTracks = Self.enrichTracks(found["tracks"] as? [[String: Any]] ?? [], defaultProvider: "yandex", lookup: localLookup, pendingReactions: externalReactions)
        let incomingArtists = (found["artists"] as? [[String: Any]] ?? []).map { raw -> [String: Any] in
            var link = Self.artistLink(raw, pathPrefix: "/catalog/artist/")
            if (link["detail"] as? String ?? "").isEmpty { link["detail"] = "Исполнитель" }
            return link
        }
        let incomingAlbums = (found["albums"] as? [[String: Any]] ?? []).map { raw -> [String: Any] in
            var link = Self.albumLink(raw)
            if (link["detail"] as? String ?? "").isEmpty { link["detail"] = "Альбом" }
            return link
        }
        let incomingPlaylists = (found["playlists"] as? [[String: Any]] ?? []).map { raw -> [String: Any] in
            Self.playlistLink(raw)
        }

        let mergedTracks = Self.unique((previous?.items ?? []) + incomingTracks) { Self.trackId($0) }
        let mergedArtists = Self.unique((previous?.artists ?? []) + incomingArtists) { $0["id"] as? String ?? "" }
        let mergedAlbums = Self.unique((previous?.albums ?? []) + incomingAlbums) { $0["id"] as? String ?? "" }
        let mergedPlaylists = Self.unique((previous?.playlists ?? []) + incomingPlaylists) { $0["id"] as? String ?? "" }
        let hasMoreMap = found["hasMore"] as? [String: Any] ?? [:]
        let hasMore = (hasMoreMap["tracks"] as? Bool == true) || (hasMoreMap["artists"] as? Bool == true) || (hasMoreMap["albums"] as? Bool == true) || (hasMoreMap["playlists"] as? Bool == true)

        let token = UUID().uuidString
        let label = "Яндекс Музыка" + (cleanQuery.isEmpty ? "" : " · " + cleanQuery)
        let session = SearchSession(
            id: token, source: "yandex", query: cleanQuery, scope: validScope, page: nextPage,
            items: mergedTracks, artists: mergedArtists, albums: mergedAlbums, playlists: mergedPlaylists, more: nextPage < 100 && hasMore,
            context: ["type": "search", "label": label]
        )
        try storeSession(session, account: account)
        let rendered = renderSearchSession(session, lookup: localLookup)
        guard !Task.isCancelled, account == yandexGeneration else { throw CancellationError() }
        return rendered
    }

    /// Runs public search (`ytmusic`, `youtube`, `soundcloud`) via the JSC server search route,
    /// returning the dictionary shape consumed by `NativeSearchResults` and storing a `SearchSession`.
    func searchPublic(source: String, query: String, request: Request,
                      localLookup: LocalTrackLookup? = nil) async throws -> [String: Any] {
        guard ["ytmusic", "youtube", "soundcloud"].contains(source) else {
            throw NSError(domain: "NativeCatalogState", code: 1, userInfo: [NSLocalizedDescriptionKey: "Неизвестный источник"])
        }
        let cleanQuery = String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
        if !cleanQuery.isEmpty {
            recordQuery(cleanQuery)
        }
        if let fixture = stateLock.withLock({ searchFixtures[source] }) {
            return fixture
        }
        let defaultProvider = source == "soundcloud" ? "soundcloud" : "youtube"
        let rawItems: [[String: Any]]
        if cleanQuery.isEmpty {
            rawItems = []
        } else {
            let path = "/api/search/\(Self.enc(source))?q=\(Self.enc(cleanQuery))"
            let found = try await request("GET", path, nil)
            rawItems = found["items"] as? [[String: Any]] ?? []
        }
        let combinedLookup: LocalTrackLookup? = localLookup.map { lookup in
            { provider, externalId in
                lookup(provider, externalId) ?? (provider != source ? lookup(source, externalId) : nil)
            }
        }
        let enriched = Self.enrichTracks(
            rawItems,
            defaultProvider: defaultProvider,
            lookup: combinedLookup,
            pendingReactions: externalReactions
        )
        let sourceTitle: String
        switch source {
        case "ytmusic": sourceTitle = "YouTube Music"
        case "youtube": sourceTitle = "YouTube"
        case "soundcloud": sourceTitle = "SoundCloud"
        default: sourceTitle = source
        }
        let label = cleanQuery.isEmpty ? sourceTitle : "\(sourceTitle) · \(cleanQuery)"
        let session = SearchSession(
            id: UUID().uuidString,
            source: source,
            query: cleanQuery,
            scope: "all",
            page: 0,
            items: enriched,
            artists: [],
            albums: [],
            playlists: [],
            more: false,
            context: ["type": "search", "label": label]
        )
        try storeSession(session)
        return renderSearchSession(session, lookup: combinedLookup)
    }

    func updateSearchSessionTrack(sessionId: String, externalId: String, reaction: Int? = nil,
                                  libraryTrackId: String? = nil, saved: Bool? = nil,
                                  lookup: LocalTrackLookup? = nil) -> [String: Any]? {
        stateLock.lock()
        guard var session = searchSessions[sessionId] else { stateLock.unlock(); return nil }
        let defaultProvider = session.source == "soundcloud" ? "soundcloud" : (session.source == "yandex" ? "yandex" : "youtube")
        if let reaction {
            setExternalReaction(provider: defaultProvider, externalId: externalId, value: reaction)
            if defaultProvider != session.source {
                setExternalReaction(provider: session.source, externalId: externalId, value: reaction)
            }
        }
        for i in session.items.indices where Self.trackId(session.items[i]) == externalId {
            if let reaction {
                let itemProvider = (session.items[i]["audioProvider"] as? String)
                    ?? (session.items[i]["provider"] as? String)
                    ?? defaultProvider
                setExternalReaction(provider: itemProvider, externalId: externalId, value: reaction)
                session.items[i]["reaction"] = reaction
            }
            if let libraryTrackId { session.items[i]["libraryTrackId"] = libraryTrackId }
            if let saved { session.items[i]["saved"] = saved }
        }
        searchSessions[sessionId] = session
        stateLock.unlock()
        return renderSearchSession(session, lookup: lookup)
    }

    private func storeSession(_ session: SearchSession, account: Int? = nil) throws {
        stateLock.lock(); defer { stateLock.unlock() }
        try Task.checkCancellation()
        if let account, account != _yandexGeneration { throw CancellationError() }
        searchSessions[session.id] = session
        searchSessionOrder.removeAll { $0 == session.id }
        searchSessionOrder.append(session.id)
        while searchSessionOrder.count > 24, let oldest = searchSessionOrder.first {
            searchSessionOrder.removeFirst()
            searchSessions.removeValue(forKey: oldest)
        }
    }

    private func renderSearchSession(_ session: SearchSession, lookup: LocalTrackLookup?) -> [String: Any] {
        let defaultProvider = session.source == "soundcloud" ? "soundcloud" : (session.source == "yandex" ? "yandex" : "youtube")
        let externalReactions = self.externalReactions
        let formattedTracks = session.items.map { item -> [String: Any] in
            let id = Self.trackId(item)
            let provider = (item["audioProvider"] as? String) ?? (item["provider"] as? String) ?? defaultProvider
            let local = lookup?(provider, id) ?? (provider != session.source ? lookup?(session.source, id) : nil)
            let pending = externalReactions["\(provider):\(id)"] ?? (provider != session.source ? externalReactions["\(session.source):\(id)"] : nil)
            let reaction = local?.reaction ?? (item["reaction"] as? NSNumber)?.intValue ?? pending ?? 0
            let saved = local?.saved ?? (item["saved"] as? Bool == true)
            let localTrackId = local?.trackId ?? (item["libraryTrackId"] as? String)
            let tags: String = {
                if let labels = item["labels"] as? [[String: Any]] {
                    return labels.compactMap { $0["tag"] as? String }.filter { !$0.isEmpty }.joined(separator: " · ")
                }
                if let labels = item["labels"] as? [String] {
                    return labels.filter { !$0.isEmpty }.joined(separator: " · ")
                }
                return item["tags"] as? String ?? ""
            }()
            var row: [String: Any] = [
                "id": id,
                "externalId": id,
                "provider": provider,
                "title": item["title"] as? String ?? "",
                "artist": item["artist"] as? String ?? "",
                "album": item["album"] as? String ?? "",
                "duration": (item["duration"] as? NSNumber)?.doubleValue ?? 0.0,
                "reaction": reaction,
                "ok": item["playable"] as? Bool != false,
                "saved": saved,
                "explicit": item["explicit"] as? Bool == true,
                "tags": tags,
            ]
            if let localTrackId, !localTrackId.isEmpty { row["localTrackId"] = localTrackId }
            if let cover = item["coverUrl"] as? String, !cover.isEmpty { row["cover"] = cover }
            return row
        }
        return [
            "session": session.id,
            "page": session.page,
            "more": session.more,
            "artists": session.artists,
            "albums": session.albums,
            "playlists": session.playlists,
            "tracks": formattedTracks,
        ]
    }

    // MARK: helpers

    static func enrichTracks(_ tracks: [[String: Any]], defaultProvider: String, lookup: LocalTrackLookup?,
                             pendingReactions: [String: Int] = [:]) -> [[String: Any]] {
        tracks.map { raw in
            var t = raw
            let extId = trackId(raw)
            let provider = (raw["audioProvider"] as? String) ?? (raw["provider"] as? String) ?? defaultProvider
            let source = raw["source"] as? String
            if t["provider"] == nil { t["provider"] = provider }
            if t["externalId"] == nil && !extId.isEmpty { t["externalId"] = extId }
            if t["coverUrl"] == nil, let thumb = raw["thumbnail"] as? String { t["coverUrl"] = thumb }
            if t["artistId"] == nil, let aid = raw["artist_id"] as? String { t["artistId"] = aid }
            if t["pageUrl"] == nil, let page = raw["webpage_url"] as? String { t["pageUrl"] = page }
            if t["playable"] == nil { t["playable"] = true }
            if !extId.isEmpty, let local = lookup?(provider, extId) {
                t["libraryTrackId"] = local.trackId
                t["saved"] = local.saved
                t["reaction"] = local.reaction
            } else if !extId.isEmpty,
                      let pending = pendingReactions["\(provider):\(extId)"] ?? source.flatMap({ pendingReactions["\($0):\(extId)"] }) {
                t["reaction"] = pending
            }
            return t
        }
    }

    private static func trackId(_ item: [String: Any]) -> String {
        if let s = item["externalId"] as? String, !s.isEmpty { return s }
        if let s = item["id"] as? String, !s.isEmpty { return s }
        if let n = item["id"] as? NSNumber { return String(n.int64Value) }
        return ""
    }

    private static func unique(_ items: [[String: Any]], by key: ([String: Any]) -> String) -> [[String: Any]] {
        var seen = Set<String>()
        var out: [[String: Any]] = []
        for item in items {
            let k = key(item)
            if k.isEmpty || seen.insert(k).inserted { out.append(item) }
        }
        return out
    }

    private static func hero(style: String, title: String, cover: String?, subtitle: String?, detail: String?,
                             playable: Bool, items: [[String: Any]], context: [String: Any]) -> [String: Any] {
        var row: [String: Any] = ["kind": "hero", "style": style, "title": title]
        if let cover, !cover.isEmpty { row["cover"] = cover }
        if let subtitle, !subtitle.isEmpty { row["subtitle"] = subtitle }
        if let detail, !detail.isEmpty { row["detail"] = detail }
        if playable {
            let payload: [String: Any] = ["tracks": items, "context": context]
            row["play"] = ["name": "catalogPlay", "args": payload.merging(["shuffle": false]) { a, _ in a }]
            row["shuffle"] = ["name": "catalogPlay", "args": payload.merging(["shuffle": true]) { a, _ in a }]
        }
        return row
    }

    static func albumPath(for track: [String: Any], provider: String) -> String? {
        guard let id = track["albumId"] as? String else { return nil }
        switch provider {
        case "yandex":
            guard id.range(of: #"^[0-9]{1,20}$"#, options: .regularExpression) != nil else { return nil }
            return "/catalog/album/\(id)"
        case "youtube", "ytmusic":
            guard NativePublicCatalog.validCatalogId(type: "album", id: id) else { return nil }
            return "/public/album/\(id)"
        default:
            return nil
        }
    }

    private static func trackRows(_ items: [[String: Any]], numbered: Bool, source: String, context: [String: Any]) -> [[String: Any]] {
        let provider = source == "ytmusic" ? "youtube" : source
        return items.enumerated().map { index, track in
            let title = track["title"] as? String ?? ""
            let artist = track["artist"] as? String ?? ""
            let duration = (track["duration"] as? NSNumber)?.doubleValue ?? 0
            let saved = (track["saved"] as? Bool) ?? ((track["libraryTrackId"] as? String) != nil)
            let reaction = (track["reaction"] as? NSNumber)?.intValue ?? 0
            let liked = reaction > 0
            let disliked = reaction < 0
            let subtitle = numbered && !artist.isEmpty ? "\(index + 1). \(artist)" : artist
            var canonicalTrack = track
            if canonicalTrack["provider"] == nil { canonicalTrack["provider"] = provider }
            let playPayload: [String: Any] = ["tracks": items, "index": index, "context": context]
            var actions: [[String: Any]] = [
                ["title": "Играть следующим", "symbol": "text.line.first.and.arrowtriangle.forward", "act": ["name": "catalogTrack", "args": ["kind": "next", "track": canonicalTrack]]],
                ["title": "В очередь", "symbol": "text.append", "act": ["name": "catalogTrack", "args": ["kind": "queue", "track": canonicalTrack]]],
                ["title": liked ? "Убрать лайк" : "Нравится", "symbol": liked ? "heart.fill" : "heart", "act": ["name": "catalogTrack", "args": ["kind": "like", "track": canonicalTrack]]],
                ["title": disliked ? "Убрать дизлайк" : "Не нравится", "symbol": "hand.thumbsdown", "act": ["name": "catalogTrack", "args": ["kind": "dislike", "track": canonicalTrack]]],
            ]
            if !saved {
                actions.append(["title": "Сохранить в медиатеку", "symbol": "plus", "act": ["name": "catalogTrack", "args": ["kind": "save", "track": canonicalTrack]]])
            }
            actions.append(["title": "Скачать", "symbol": "arrow.down.circle", "act": ["name": "catalogTrack", "args": ["kind": "download", "track": canonicalTrack]]])
            actions.append(["title": "Версии трека", "symbol": "arrow.triangle.swap", "act": ["name": "catalogTrack", "args": ["kind": "versions", "track": canonicalTrack]]])
            let trackProvider = (canonicalTrack["audioProvider"] as? String) ?? (canonicalTrack["provider"] as? String) ?? provider
            if albumPath(for: canonicalTrack, provider: trackProvider) != nil {
                actions.append(["title": "Перейти к альбому", "symbol": "square.stack", "act": ["name": "catalogTrack", "args": ["kind": "album", "track": canonicalTrack]]])
            }
            var row: [String: Any] = [
                "kind": "item",
                "title": title,
                "subtitle": subtitle,
                "act": ["name": "catalogPlay", "args": playPayload],
                "actions": actions,
            ]
            if duration > 0 { row["tag"] = Self.time(duration) }
            if let cover = track["coverUrl"] as? String, !cover.isEmpty { row["cover"] = cover }
            return row
        }
    }

    private static func shelf(_ items: [[String: Any]], round: Bool) -> [[String: Any]] {
        items.isEmpty ? [] : [["kind": "shelf", "round": round, "items": items]]
    }

    private static func artistLink(_ raw: [String: Any], pathPrefix: String) -> [String: Any] {
        let id = raw["id"] as? String ?? ""
        let name = raw["name"] as? String ?? ""
        var card: [String: Any] = [
            "id": id,
            "title": name,
            "path": pathPrefix + (Self.enc(id)),
        ]
        if let cover = raw["imageUrl"] as? String { card["cover"] = cover }
        return card
    }

    private static func albumLink(_ raw: [String: Any]) -> [String: Any] {
        let id = raw["id"] as? String ?? ""
        let title = raw["title"] as? String ?? ""
        let year = (raw["year"] as? NSNumber)?.stringValue ?? raw["year"] as? String ?? ""
        var card: [String: Any] = [
            "id": id,
            "title": title,
            "detail": year,
            "path": "/catalog/album/" + (Self.enc(id)),
        ]
        if let cover = raw["imageUrl"] as? String { card["cover"] = cover }
        return card
    }

    private static func playlistLink(_ raw: [String: Any]) -> [String: Any] {
        let id = raw["id"] as? String ?? ""
        let title = raw["title"] as? String ?? ""
        let count = (raw["trackCount"] as? NSNumber)?.intValue
        let owner = raw["ownerName"] as? String
        let detail = [owner, count.map(tracksWord)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        var card: [String: Any] = [
            "id": id,
            "title": title,
            "detail": detail.isEmpty ? "Плейлист" : detail,
            "path": "/catalog/playlist/" + (Self.enc(id)),
        ]
        if let cover = raw["imageUrl"] as? String { card["cover"] = cover }
        return card
    }

    /// Strict segment encoding: ids come from the API and must not add path parts.
    private static func enc(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")) ?? value
    }
    private static func time(_ seconds: Double) -> String? {
        guard seconds.isFinite, seconds > 0,
              let value = Int32(exactly: seconds.rounded(.towardZero)) else { return nil }
        return String(format: "%d:%02d", value / 60, value % 60)
    }
    private static func tracksWord(_ n: Int) -> String {
        let m10 = n % 10, m100 = n % 100
        let word = (m10 == 1 && m100 != 11) ? "трек" : ([2, 3, 4].contains(m10) && ![12, 13, 14].contains(m100) ? "трека" : "треков")
        return "\(n) \(word)"
    }
}
