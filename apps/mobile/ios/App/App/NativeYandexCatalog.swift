import Foundation
import CoreFoundation

enum NativeHTTPRetryAfter {
    /// RFC 9110 §10.2.3. Decimal delta-seconds or HTTP-date, never arbitrary
    /// provider text. An explicit zero means there is no additional delay.
    static func seconds(_ header: String?, now: Date = Date()) -> Int? {
        guard let field = header?.trimmingCharacters(in: .whitespacesAndNewlines),
              !field.isEmpty, field.utf8.count <= 128 else { return nil }
        let cap = Int(Int32.max)
        if field.utf8.allSatisfy({ (48...57).contains($0) }) { return min(cap, Int(field) ?? cap) }
        let parser = DateFormatter()
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.timeZone = TimeZone(secondsFromGMT: 0)
        parser.isLenient = false
        for format in ["EEE, dd MMM yyyy HH:mm:ss 'GMT'", "EEEE, dd-MMM-yy HH:mm:ss 'GMT'", "EEE MMM d HH:mm:ss yyyy"] {
            parser.dateFormat = format
            if let date = parser.date(from: field) { return Int(max(0, min(Double(cap), ceil(date.timeIntervalSince(now))))) }
        }
        return nil
    }
}

/// One delegate per session. Bound both declared size and received
/// bytes (including chunked or compressed responses) before parsing any metadata.
final class NativeBoundedHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let refusal: (Int, String?) -> Error
    private let publicArtwork: Bool
    init(publicArtwork: Bool = false, refusal: @escaping (Int, String?) -> Error) {
        self.publicArtwork = publicArtwork
        self.refusal = refusal
        super.init()
    }

    private struct Transfer {
        let limit: Int
        let waiter: CheckedContinuation<(Int, Data), Error>
        var data = Data()
    }
    private let lock = NSLock()
    private var transfers: [Int: Transfer] = [:]

    func fetch(_ task: URLSessionDataTask, limit: Int) async throws -> (Int, Data) {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { waiter in
                let registered = lock.withLock {
                    guard !Task.isCancelled else { return false }
                    transfers[task.taskIdentifier] = Transfer(limit: limit, waiter: waiter)
                    return true
                }
                if registered { task.resume() }
                else {
                    task.cancel()
                    waiter.resume(throwing: CancellationError())
                }
            }
        } onCancel: {
            self.finish(task, error: CancellationError())
            task.cancel()
        }
    }

    private func finish(_ task: URLSessionTask, error: Error?) {
        guard let item = lock.withLock({ transfers.removeValue(forKey: task.taskIdentifier) }) else { return }
        if let error { item.waiter.resume(throwing: error) }
        else { item.waiter.resume(returning: ((task.response as? HTTPURLResponse)?.statusCode ?? 0, item.data)) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        finish(task, error: error)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(redirect(from: task.originalRequest, to: request))
    }

    /// Provider calls never follow redirects. A public image may move to
    /// another CDN only over HTTPS and without credentials on either request.
    func redirect(from original: URLRequest?, to request: URLRequest) -> URLRequest? {
        func publicGet(_ r: URLRequest) -> Bool {
            guard let url = r.url else { return false }
            return r.httpMethod == "GET" && url.scheme?.lowercased() == "https" &&
                url.host?.isEmpty == false && url.user == nil && url.password == nil &&
                r.value(forHTTPHeaderField: "Authorization") == nil &&
                r.value(forHTTPHeaderField: "Proxy-Authorization") == nil &&
                r.value(forHTTPHeaderField: "Cookie") == nil
        }
        guard publicArtwork, let original, publicGet(original), publicGet(request) else { return nil }
        return request
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let limit = lock.withLock({ transfers[dataTask.taskIdentifier]?.limit }) else {
            completionHandler(.cancel)
            return
        }
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            // No provider error body (which can include user data) is needed.
            let after = http.value(forHTTPHeaderField: "Retry-After")
            finish(dataTask, error: refusal(http.statusCode, after))
            completionHandler(.cancel)
        } else if response.expectedContentLength > Int64(limit) {
            finish(dataTask, error: URLError(.dataLengthExceedsMaximum))
            completionHandler(.cancel)
        } else { completionHandler(.allow) }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let id = dataTask.taskIdentifier
        let exceeded = lock.withLock {
            guard let remaining = transfers[id].map({ $0.limit - $0.data.count }) else { return false }
            guard data.count <= remaining else { return true }
            transfers[id]?.data.append(data)
            return false
        }
        if exceeded {
            finish(dataTask, error: URLError(.dataLengthExceedsMaximum))
            dataTask.cancel()
        }
    }
}

/// Stage 3: Yandex Music catalog provider in Swift (`search`, `home`, `artistPage`, `albumPage`).
/// Foundation-only (covered by standalone `swiftc` self-checks). Credentials come strictly from memory
/// via the private mobile token handoff closure, never from `/api/settings` or logs.
final class NativeYandexCatalog {
    struct Failure: LocalizedError {
        let statusCode: Int
        let message: String
        enum Network: String { case offline, connection, dns, timeout, tls, oversized }
        var network: Network? = nil
        var retryAfterSeconds: Int? = nil
        var errorDescription: String? { message }
    }

    typealias CredentialsLoader = () async throws -> (token: String, apiBase: String)
    typealias Fetch = (_ request: URLRequest, _ limit: Int) async throws -> (Int, Data)

    private struct CacheEntry { let owner: UUID; let expires: Date; let value: [String: Any] }
    private struct CredCache { let id: UUID; let token: String; let apiBase: String; let expires: Date; var uid: String? = nil }

    private static let maxResponseBytes = 4 << 20
    private static let cacheLimit = 40
    private static let cacheTTL: TimeInterval = 120
    private static let credentialsTTL: TimeInterval = 60

    private static let trackIdRegex = try! NSRegularExpression(
        pattern: #"^(?:\d+|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?::\d+)?$"#,
        options: .caseInsensitive
    )
    private static let numericIdRegex = try! NSRegularExpression(pattern: #"^\d{1,24}$"#)
    private static let controlCharRegex = try! NSRegularExpression(pattern: #"[\u0000-\u001f\u007f]"#)
    private static let htmlTagRegex = try! NSRegularExpression(pattern: #"<[^>]*>"#)
    private static let audioPathRegex = try! NSRegularExpression(
        pattern: #"/get-mp3/|\.(mp3|flac|wav|m3u8|aac|ogg)(?:$|/)"#,
        options: .caseInsensitive
    )
    private static let unreservedFormChars = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
    private static let mediaDomains = ["yandex.net", "yandex.ru", "yandex.com", "yandexmusic.net", "yandexmusic.ru"]

    private let credentialsLoader: CredentialsLoader
    private let fetch: Fetch
    private let uptime: () -> TimeInterval
    private var cooldowns: [String: (until: TimeInterval, failure: Failure)] = [:]
    private let lock = NSLock()
    private var creds: CredCache?
    private var cache: [String: CacheEntry] = [:]
    private var cacheOrder: [String] = []
    // Catalog and credential requests use the same lock as their caches.
    // Reservation, last-waiter removal and cache publication are atomic.
    private final class Pending<Value> {
        var waiters: [UUID: CheckedContinuation<Value, Error>] = [:]
        var worker: Task<Void, Never>?
    }
    private final class Requests<Value> {
        var items: [String: Pending<Value>] = [:]
        func detach() -> () -> Void {
            let stale = items
            items = [:]
            return {
                for item in stale.values {
                    item.worker?.cancel()
                    for waiter in item.waiters.values { waiter.resume(throwing: CancellationError()) }
                }
            }
        }
    }
    private let pages = Requests<CacheEntry>()
    private let credentials = Requests<CredCache>()
    private var generation = 0
    private var cacheGeneration = 0

    init(credentialsLoader: @escaping CredentialsLoader, fetch: @escaping Fetch = NativeYandexCatalog.urlSessionFetch,
         uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.credentialsLoader = credentialsLoader
        self.fetch = fetch
        self.uptime = uptime
    }

    private func locked<T>(_ work: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try work()
    }

    /// Drops both cached pages and credentials (when account connects or disconnects).
    func clear() {
        let (cancelPages, cancelCredentials) = locked {
            generation &+= 1
            cacheGeneration &+= 1
            creds = nil
            cooldowns.removeAll()
            cache.removeAll()
            cacheOrder.removeAll()
            return (pages.detach(), credentials.detach())
        }
        cancelPages()
        cancelCredentials()
    }

    /// Drops cached catalog pages while preserving credentials.
    func invalidate() {
        let cancelPages = locked {
            cacheGeneration &+= 1
            cache.removeAll()
            cacheOrder.removeAll()
            return pages.detach()
        }
        cancelPages()
    }

    // MARK: public API

    func search(_ query: String, page: Int = 0, type: String = "all") async throws -> [String: Any] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 300,
              Self.controlCharRegex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) == nil else {
            throw Failure(statusCode: 400, message: "Введите поисковый запрос длиной до 300 символов")
        }
        guard ["all", "track", "artist", "album", "playlist"].contains(type) else {
            throw Failure(statusCode: 400, message: "Некорректный тип поиска")
        }
        guard (0...100).contains(page) else {
            throw Failure(statusCode: 400, message: "Некорректная страница каталога")
        }
        return try await cached("search:\(type):\(page):\(trimmed)") { cred in
            let apiBase = cred.apiBase
            let qs = Self.formEncode([("text", trimmed), ("type", type), ("page", String(page)), ("playlist-in-best", "true")])
            let raw = Self.object(try await self.call(cred, method: "GET", path: "/search?\(qs)"))
            var tracks = Self.list(Self.object(raw["tracks"])["results"]).compactMap { Self.track($0, apiBase: apiBase) }
            var artists = Self.list(Self.object(raw["artists"])["results"]).compactMap { Self.artist($0, apiBase: apiBase) }
            var albums = Self.sortedByLikes(Self.list(Self.object(raw["albums"])["results"]).compactMap { Self.album($0, apiBase: apiBase) })
            var playlists = Self.sortedByLikes(Self.list(Self.object(raw["playlists"])["results"]).compactMap { Self.playlist($0, apiBase: apiBase) })

            var best: [String: Any]?
            let rawBest = Self.object(raw["best"])
            let bestType = rawBest["type"] as? String ?? ""
            let bestResult = Self.object(rawBest["result"])
            if bestType == "track", let t = Self.track(bestResult, apiBase: apiBase), let tid = t["externalId"] as? String {
                best = ["type": "track", "id": tid]
                tracks.removeAll { ($0["externalId"] as? String) == tid }
                tracks.insert(t, at: 0)
            } else if bestType == "artist", let a = Self.artist(bestResult, apiBase: apiBase), let aid = a["id"] as? String {
                best = ["type": "artist", "id": aid]
                artists.removeAll { ($0["id"] as? String) == aid }
                artists.insert(a, at: 0)
            } else if bestType == "album", let al = Self.album(bestResult, apiBase: apiBase), let alid = al["id"] as? String {
                best = ["type": "album", "id": alid]
                albums.removeAll { ($0["id"] as? String) == alid }
                albums.insert(al, at: 0)
            } else if bestType == "playlist", let pl = Self.playlist(bestResult, apiBase: apiBase), let plid = pl["id"] as? String {
                best = ["type": "playlist", "id": plid]
                playlists.removeAll { ($0["id"] as? String) == plid }
                playlists.insert(pl, at: 0)
            }

            var out: [String: Any] = [
                "query": trimmed,
                "tracks": tracks,
                "artists": artists,
                "albums": albums,
                "playlists": playlists,
                "page": page,
                "hasMore": [
                    "tracks": Self.more(raw["tracks"], page: page),
                    "artists": Self.more(raw["artists"], page: page),
                    "albums": Self.more(raw["albums"], page: page),
                    "playlists": Self.more(raw["playlists"], page: page),
                ],
            ]
            if let best { out["best"] = best }
            return out
        }
    }

    func discovery(releases: Bool) async throws -> [[String: Any]] {
        let path = releases ? "/landing3/new-releases" : "/landing3/chart"
        let page = try await cached(path) { cred in
            let apiBase = cred.apiBase
            let raw = Self.object(try await self.call(cred, method: "GET", path: path))
            if releases {
                let ids = Self.list(raw["newReleases"]).compactMap(Self.numericId).prefix(16)
                guard !ids.isEmpty else { return ["items": []] }
                let albums = try await self.call(cred, method: "POST", path: "/albums",
                    formBody: ids.map { ("album-ids", $0) })
                let items = Self.list(albums).compactMap { Self.album($0, apiBase: apiBase) }
                return ["items": items.filter { $0["available"] as? Bool != false }]
            }
            let rows = Self.list(Self.object(raw["chart"])["tracks"])
            let tracks = rows.compactMap { Self.track(Self.object($0)["track"] ?? $0, apiBase: apiBase) }
            return ["items": Array(tracks.filter { $0["playable"] as? Bool != false }.prefix(16))]
        }
        return page["items"] as? [[String: Any]] ?? []
    }

    /// The Home strip only renders tracks. Search also renders artist portraits.
    /// Share the underlying likes page without delaying Home for up to eight
    /// independent artist lookups.
    func homeTracks() async throws -> [[String: Any]] {
        let page = try await homePage()
        return page["tracks"] as? [[String: Any]] ?? []
    }

    func home() async throws -> [String: Any] {
        let version = locked { cacheGeneration }
        var page = try await homePage()
        let owner = locked { creds?.id }
        let artists = page["artists"] as? [[String: Any]] ?? []
        page["artists"] = await enrichArtistPhotos(artists)
        try Task.checkCancellation()
        guard locked({ version == cacheGeneration && owner == creds?.id }) else { throw CancellationError() }
        return page
    }

    private func homePage() async throws -> [String: Any] {
        try await cached("home") { cred in
            let apiBase = cred.apiBase
            let uid: String
            if let cachedUid = cred.uid {
                uid = cachedUid
            } else {
                let statusRaw = Self.object(try await self.call(cred, method: "GET", path: "/account/status"))
                guard let parsedUid = Self.numericId(Self.object(statusRaw["account"])["uid"]) else {
                    throw Failure(statusCode: 502, message: "Не удалось загрузить медиатеку Яндекс Музыки")
                }
                uid = parsedUid
                try self.locked {
                    guard self.creds?.id == cred.id, !Task.isCancelled else { throw CancellationError() }
                    self.creds?.uid = uid
                }
            }
            let likesRaw = Self.object(try await self.call(cred, method: "GET", path: "/users/\(uid)/likes/tracks"))
            let ids = Self.list(Self.object(likesRaw["library"])["tracks"], limit: 60).compactMap { value -> String? in
                let item = Self.object(value)
                let base = Self.stringId(item["id"]) ?? ""
                let album = Self.numericId(item["albumId"])
                let full = album.map { "\(base):\($0)" } ?? base
                return Self.isYandexTrackId(full) ? full : nil
            }.prefix(20)

            let rawTracks: [Any] = ids.isEmpty ? [] : Self.list(
                try await self.call(cred, method: "POST", path: "/tracks", formBody: [("track-ids", ids.joined(separator: ","))]),
                limit: 20
            )
            let tracks = rawTracks.compactMap { Self.track($0, apiBase: apiBase) }
            var seenArtists = Set<String>()
            var artists: [[String: Any]] = []
            var seenAlbums = Set<String>()
            var albums: [[String: Any]] = []
            for raw in rawTracks {
                let obj = Self.object(raw)
                for rawArtist in Self.list(obj["artists"], limit: 20) {
                    if let parsed = Self.artist(rawArtist, apiBase: apiBase),
                       let aid = parsed["id"] as? String,
                       seenArtists.insert(aid).inserted {
                        artists.append(parsed)
                        if artists.count >= 8 { break }
                    }
                }
                for rawAlbum in Self.list(obj["albums"], limit: 10) {
                    if let parsed = Self.album(rawAlbum, apiBase: apiBase),
                       let alid = parsed["id"] as? String,
                       seenAlbums.insert(alid).inserted {
                        albums.append(parsed)
                        if albums.count >= 8 { break }
                    }
                }
            }
            return [
                "query": "",
                "tracks": tracks,
                "artists": artists,
                "albums": albums,
                "playlists": [],
                "page": 0,
                "hasMore": ["tracks": false, "artists": false, "albums": false, "playlists": false],
            ]
        }
    }

    func artistPhotos(ids: [String]) async -> [String: String] {
        var seen = Set<String>()
        let cleanIds = ids.compactMap(Self.numericId).filter { seen.insert($0).inserted }.prefix(8)
        guard !cleanIds.isEmpty else { return [:] }
        return await withTaskGroup(of: (String, String?).self) { group in
            for id in cleanIds {
                group.addTask { [weak self] in
                    guard let self else { return (id, nil) }
                    guard let page = try? await self.cached("artistBriefPhoto:\(id)", work: { cred in
                        let apiBase = cred.apiBase
                        let brief = Self.object(try await self.call(cred, method: "GET", path: "/artists/\(id)/brief-info"))
                        if let parsed = Self.artist(brief["artist"], stats: brief["stats"], apiBase: apiBase),
                           let photo = parsed["imageUrl"] as? String, !photo.isEmpty {
                            return ["imageUrl": photo]
                        }
                        return [:]
                    }) else { return (id, nil) }
                    return (id, page["imageUrl"] as? String)
                }
            }
            var out: [String: String] = [:]
            for await (id, photo) in group {
                if let photo, !photo.isEmpty { out[id] = photo }
            }
            return out
        }
    }

    private func enrichArtistPhotos(_ artists: [[String: Any]]) async -> [[String: Any]] {
        let ids = artists.compactMap { $0["id"] as? String }
        guard !ids.isEmpty else { return artists }
        let photos = await artistPhotos(ids: ids)
        guard !photos.isEmpty else { return artists }
        return artists.map { artist in
            var copy = artist
            if let id = artist["id"] as? String, let photo = photos[id] {
                copy["imageUrl"] = photo
            }
            return copy
        }
    }

    func artistTracks(_ id: String, page: Int) async throws -> (tracks: [[String: Any]], more: Bool) {
        guard let id = Self.numericId(id), (0...100).contains(page) else {
            throw Failure(statusCode: 400, message: "Некорректная страница каталога")
        }
        let result = try await cached("artist-tracks:\(id):\(page)") { cred in
            let apiBase = cred.apiBase
            let response = Self.object(try await self.call(cred, method: "GET", path: "/artists/\(id)/tracks?page=\(page)&page-size=50"))
            let tracks = Self.list(response["tracks"]).compactMap { Self.track($0, apiBase: apiBase) }
            return ["tracks": tracks, "more": page < 100 && Self.more(response, page: page)]
        }
        return (result["tracks"] as? [[String: Any]] ?? [], result["more"] as? Bool == true)
    }

    func artistPage(_ id: String, page: Int = 0) async throws -> [String: Any] {
        guard let cleanId = Self.numericId(id) else {
            throw Failure(statusCode: 400, message: "Некорректный ID каталога")
        }
        guard (0...100).contains(page) else {
            throw Failure(statusCode: 400, message: "Некорректная страница каталога")
        }
        return try await cached("artist:\(cleanId):\(page)") { cred in
            let apiBase = cred.apiBase
            let qs = Self.formEncode([("page", String(page)), ("page-size", "20"), ("sort-by", "year")])
            if page > 0 {
                let direct = Self.object(try await self.call(cred, method: "GET", path: "/artists/\(cleanId)/direct-albums?\(qs)"))
                let albums = Self.list(direct["albums"]).compactMap { Self.album($0, apiBase: apiBase) }
                return ["albums": albums, "hasMoreAlbums": Self.more(direct, page: page)]
            }
            async let briefLoad: Any = self.call(cred, method: "GET", path: "/artists/\(cleanId)/brief-info")
            async let directLoad = self.callResult(cred, method: "GET", path: "/artists/\(cleanId)/direct-albums?\(qs)")

            let brief = Self.object(try await briefLoad)
            let stats = brief["stats"]
            let rawArtist = brief["artist"]
            guard let artist = Self.artist(rawArtist, stats: stats, apiBase: apiBase) else {
                throw Failure(statusCode: 404, message: "Артист не найден")
            }
            let directResult = await directLoad
            let direct: [String: Any]?
            switch directResult {
            case .success(let value): direct = Self.object(value)
            case .failure: direct = nil
            }
            let albums = Self.list(direct?["albums"] ?? brief["albums"]).compactMap { Self.album($0, apiBase: apiBase) }
            let popRaw = brief["popularTracks"] ?? Self.object(rawArtist)["popularTracks"]
            let popularTracks = Self.list(popRaw, limit: 30).compactMap { Self.track($0, apiBase: apiBase) }
            let similarArtists = Self.list(brief["similarArtists"], limit: 12).compactMap { Self.artist($0, apiBase: apiBase) }
            let hasMoreAlbums = direct.map { Self.more($0, page: page) } ?? false
            return [
                "artist": artist,
                "popularTracks": popularTracks,
                "albums": direct == nil ? Self.sortedByLikes(albums) : albums,
                "similarArtists": similarArtists,
                "page": page,
                "hasMoreAlbums": hasMoreAlbums,
            ]
        }
    }

    func albumPage(_ id: String) async throws -> [String: Any] {
        guard let cleanId = Self.numericId(id) else {
            throw Failure(statusCode: 400, message: "Некорректный ID каталога")
        }
        return try await cached("album:\(cleanId)") { cred in
            let apiBase = cred.apiBase
            let raw = Self.object(try await self.call(cred, method: "GET", path: "/albums/\(cleanId)/with-tracks"))
            guard let album = Self.album(raw, apiBase: apiBase) else {
                throw Failure(statusCode: 404, message: "Альбом не найден")
            }
            let volumes = Self.list(raw["volumes"], limit: 30)
            var tracks: [[String: Any]] = []
            for (discIdx, vol) in volumes.enumerated() {
                for (posIdx, rawTrack) in Self.list(vol, limit: 300).enumerated() {
                    if let parsed = Self.track(rawTrack, albumContext: raw, disc: discIdx + 1, position: posIdx + 1, apiBase: apiBase) {
                        tracks.append(parsed)
                    }
                }
            }
            tracks.sort {
                let da = ($0["disc"] as? NSNumber)?.intValue ?? 1
                let db = ($1["disc"] as? NSNumber)?.intValue ?? 1
                if da != db { return da < db }
                let pa = ($0["position"] as? NSNumber)?.intValue ?? 0
                let pb = ($1["position"] as? NSNumber)?.intValue ?? 0
                return pa < pb
            }
            var out: [String: Any] = ["album": album, "tracks": tracks]
            if let desc = Self.description(raw["description"] ?? raw["shortDescription"]) {
                out["description"] = desc
            }
            return out
        }
    }

    func playlistPage(_ ownerAndKind: String) async throws -> [String: Any] {
        let parts = ownerAndKind.split(separator: ":", maxSplits: 1).map(String.init)
        guard parts.count == 2,
              let uid = Self.numericId(parts[0]),
              let kind = Self.numericId(parts[1]) else {
            throw Failure(statusCode: 400, message: "Некорректный ID плейлиста")
        }
        return try await cached("playlist:\(uid):\(kind)") { cred in
            let apiBase = cred.apiBase
            let raw = Self.object(try await self.call(cred, method: "GET", path: "/users/\(uid)/playlists/\(kind)"))
            guard var playlist = Self.playlist(raw, apiBase: apiBase) else {
                throw Failure(statusCode: 404, message: "Плейлист не найден")
            }
            let rawEntries = Self.list(raw["tracks"], limit: 300).map(Self.object)
            var tracksById: [String: [String: Any]] = [:]
            var orderedIds: [String] = []
            var missingIds: [String] = []
            for entry in rawEntries {
                let embedded = Self.object(entry["track"])
                if let parsed = Self.track(embedded, apiBase: apiBase), let tid = parsed["externalId"] as? String {
                    tracksById[tid] = parsed
                    orderedIds.append(tid)
                } else if let baseId = Self.stringId(entry["id"]) {
                    let albumId = Self.numericId(entry["albumId"])
                    let fullId = albumId.map { "\(baseId):\($0)" } ?? baseId
                    if Self.isYandexTrackId(fullId) {
                        orderedIds.append(fullId)
                        missingIds.append(fullId)
                    }
                }
            }
            for start in stride(from: 0, to: missingIds.count, by: 100) {
                let chunk = Array(missingIds[start..<min(start + 100, missingIds.count)])
                let batch = Self.list(
                    try await self.call(cred, method: "POST", path: "/tracks", formBody: [("track-ids", chunk.joined(separator: ","))]),
                    limit: 100
                )
                for rawTrack in batch {
                    if let parsed = Self.track(rawTrack, apiBase: apiBase),
                       let tid = parsed["externalId"] as? String {
                        tracksById[tid] = parsed
                        let base = String(tid.split(separator: ":").first ?? Substring(tid))
                        if tracksById[base] == nil { tracksById[base] = parsed }
                    }
                }
            }
            var seen = Set<String>()
            var tracks: [[String: Any]] = []
            for id in orderedIds {
                let base = String(id.split(separator: ":").first ?? Substring(id))
                guard let parsed = tracksById[id] ?? tracksById[base],
                      let canonical = parsed["externalId"] as? String,
                      seen.insert(canonical).inserted else { continue }
                tracks.append(parsed)
            }
            if playlist["trackCount"] == nil { playlist["trackCount"] = tracks.count }
            var out: [String: Any] = ["playlist": playlist, "tracks": tracks]
            if let desc = Self.description(raw["description"]) {
                out["description"] = desc
            }
            return out
        }
    }

    // MARK: cache & transport

    private static func friendlyNetworkError(_ error: Error) -> Error {
        if error is Failure || error is CancellationError { return error }
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain {
            switch URLError.Code(rawValue: ns.code) {
            case .cancelled:
                return CancellationError()
            case .notConnectedToInternet:
                return Failure(statusCode: 503, message: "Нет подключения к интернету", network: .offline)
            case .timedOut:
                return Failure(statusCode: 504, message: "Яндекс Музыка не ответила вовремя. Повторите запрос", network: .timeout)
            case .networkConnectionLost, .cannotConnectToHost:
                return Failure(statusCode: 503, message: "Не удалось связаться с Яндекс Музыкой. Проверьте сеть", network: .connection)
            case .cannotFindHost, .dnsLookupFailed:
                return Failure(statusCode: 503, message: "Не удалось найти сервер Яндекс Музыки. Проверьте сеть", network: .dns)
            case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
                 .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid,
                 .clientCertificateRejected, .clientCertificateRequired:
                return Failure(statusCode: 502, message: "Не удалось установить защищённое соединение с Яндекс Музыкой", network: .tls)
            case .dataLengthExceedsMaximum:
                return Failure(statusCode: 502, message: "Яндекс Музыка вернула слишком большой ответ", network: .oversized)
            default: break
            }
        }
        return Failure(statusCode: 502, message: "Не удалось загрузить каталог Яндекс Музыки. Повторите запрос")
    }

    /// A cancelled screen detaches immediately. Only cancelling the last
    /// consumer cancels the transport. No resume or cancel under the lock.
    private func shared<Value>(_ pool: Requests<Value>, _ key: String,
                               lookup: () throws -> Value?,
                               store: @escaping (Value) throws -> Void,
                               load: @escaping () async throws -> Value) async throws -> Value {
        let id = UUID()
        let result: Value = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { waiter in
                let immediate: Result<Value, Error>? = locked {
                    do {
                        try Task.checkCancellation()
                        if let hit = try lookup() { return .success(hit) }
                    } catch { return .failure(error) }
                    if let existing = pool.items[key] {
                        existing.waiters[id] = waiter
                        return nil
                    }
                    let item = Pending<Value>()
                    item.waiters[id] = waiter
                    pool.items[key] = item
                    item.worker = Task {
                        var outcome: Result<Value, Error>
                        do {
                            try Task.checkCancellation()
                            outcome = .success(try await load())
                        } catch { outcome = .failure(error) }
                        let waiters: [CheckedContinuation<Value, Error>] = self.locked {
                            // A later request can already occupy the same key.
                            guard pool.items[key] === item else { return [] }
                            pool.items.removeValue(forKey: key)
                            if case .success(let value) = outcome {
                                do { try store(value) } catch { outcome = .failure(error) }
                            }
                            return Array(item.waiters.values)
                        }
                        for waiter in waiters { waiter.resume(with: outcome) }
                    }
                    return nil
                }
                if let immediate { waiter.resume(with: immediate) }
            }
        } onCancel: {
            let (waiter, worker) = self.locked { () -> (CheckedContinuation<Value, Error>?, Task<Void, Never>?) in
                guard let item = pool.items[key], let waiter = item.waiters.removeValue(forKey: id) else { return (nil, nil) }
                guard item.waiters.isEmpty else { return (waiter, nil) }
                pool.items.removeValue(forKey: key)
                return (waiter, item.worker)
            }
            worker?.cancel()
            waiter?.resume(throwing: CancellationError())
        }
        try Task.checkCancellation()
        return result
    }

    private func cached(_ key: String, work: @escaping (CredCache) async throws -> [String: Any]) async throws -> [String: Any] {
        let (account, version) = locked { (generation, cacheGeneration) }
        let page = try await shared(pages, key, lookup: {
            guard version == cacheGeneration else { throw CancellationError() }
            if let entry = cache[key], entry.expires > Date(), entry.owner == creds?.id {
                cacheOrder.removeAll { $0 == key }
                cacheOrder.append(key)
                return entry
            }
            cache.removeValue(forKey: key)
            cacheOrder.removeAll { $0 == key }
            return nil
        }, store: { entry in
            guard entry.owner == self.creds?.id else { throw CancellationError() }
            self.cache[key] = entry
            self.cacheOrder.append(key)
            if self.cacheOrder.count > Self.cacheLimit {
                self.cache.removeValue(forKey: self.cacheOrder.removeFirst())
            }
        }, load: {
            do {
                let original = try await self.loadCredentials(account)
                func load(_ cred: CredCache) async throws -> CacheEntry {
                    try Task.checkCancellation()
                    let value = try await work(cred)
                    return CacheEntry(owner: cred.id, expires: Date().addingTimeInterval(Self.cacheTTL), value: value)
                }
                do {
                    return try await load(original)
                } catch let error as Failure where error.statusCode == 401 {
                    // A different token can mean a different account. Rebuild
                    // the read from scratch, never replay a former user's URL.
                    let fresh = try await self.loadCredentials(account, renewing: original.id)
                    guard fresh.token != original.token else { throw error }
                    return try await load(fresh)
                }
            } catch {
                try Task.checkCancellation()
                throw Self.friendlyNetworkError(error)
            }
        })
        guard locked({ version == cacheGeneration && page.owner == creds?.id }) else { throw CancellationError() }
        return page.value
    }

    private func loadCredentials(_ account: Int, renewing: UUID? = nil) async throws -> CredCache {
        let cred = try await shared(credentials, "account", lookup: {
            guard account == generation else { throw CancellationError() }
            if let c = creds, c.expires > Date(), c.id != renewing { return c }
            return nil
        }, store: { loaded in
            if self.creds?.id != loaded.id {
                self.cooldowns.removeAll()
                self.cache.removeAll()
                self.cacheOrder.removeAll()
            }
            self.creds = loaded
        }, load: {
            let loaded = try await self.credentialsLoader()
            guard !loaded.token.isEmpty else {
                throw Failure(statusCode: 409, message: "Подключите аккаунт Яндекс Музыки")
            }
            guard let base = Self.checkedApiBase(loaded.apiBase) else {
                throw Failure(statusCode: 502, message: "Некорректный адрес API Яндекса")
            }
            let current = self.locked { self.creds }
            let same = current?.token == loaded.token && current?.apiBase == base
            return CredCache(id: same ? current?.id ?? UUID() : UUID(), token: loaded.token, apiBase: base,
                             expires: Date().addingTimeInterval(Self.credentialsTTL), uid: same ? current?.uid : nil)
        })
        guard locked({ account == generation && creds?.id == cred.id }) else { throw CancellationError() }
        return cred
    }

    private func call(_ cred: CredCache, method: String, path: String, formBody: [(String, String)]? = nil) async throws -> Any {
        try Task.checkCancellation()
        guard locked({ creds?.id == cred.id }) else { throw CancellationError() }
        guard let url = URL(string: cred.apiBase + path) else {
            throw Failure(statusCode: 400, message: "Некорректный запрос каталога")
        }
        var request = URLRequest(url: url, timeoutInterval: 15)
        request.httpMethod = method
        request.setValue("OAuth \(cred.token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("YandexMusicAndroid/24023621", forHTTPHeaderField: "X-Yandex-Music-Client")
        if let formBody {
            request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            request.httpBody = Data(Self.formEncode(formBody).utf8)
        }

        let data = try await fetchPage(request, cred: cred)
        try Task.checkCancellation()
        guard locked({ creds?.id == cred.id }) else { throw CancellationError() }
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["error"] == nil,
              let result = json["result"] else {
            throw Failure(statusCode: 502, message: "Яндекс Музыка вернула некорректный ответ")
        }
        return result
    }

    static func refusal(_ status: Int, retryAfter: String? = nil) -> Failure {
        let message: String
        switch status {
        case 401: message = "Токен не принят. Подключите Яндекс Музыку заново"
        case 403: message = "Яндекс Музыка ограничила доступ к этому разделу"
        case 404: message = "Раздел Яндекс Музыки не найден"
        case 429: message = "Слишком много запросов к Яндекс Музыке. Попробуйте позже"
        case 500...599: message = "Яндекс Музыка временно недоступна. Попробуйте позже"
        default: message = "Яндекс Музыка не выполнила запрос"
        }
        let delay = status == 429 || status == 503 ? NativeHTTPRetryAfter.seconds(retryAfter) : nil
        return Failure(statusCode: (400...599).contains(status) ? status : 502, message: message,
                       retryAfterSeconds: delay ?? (status == 429 ? 12 : nil))
    }

    private func fetchPage(_ request: URLRequest, cred: CredCache) async throws -> Data {
        // Rate limits apply to this account, maintenance to this endpoint
        // family. Neither blocks cached reads or requests for another service.
        let family = request.url?.pathComponents.dropFirst().first ?? ""
        try locked {
            guard creds?.id == cred.id else { throw CancellationError() }
            let time = uptime()
            for key in ["*", family] {
                guard let hold = cooldowns[key] else { continue }
                guard time < hold.until else { cooldowns.removeValue(forKey: key); continue }
                var failure = hold.failure
                failure.retryAfterSeconds = Int(ceil(hold.until - time))
                throw failure
            }
        }
        do {
            try Task.checkCancellation()
            let (status, data) = try await fetch(request, Self.maxResponseBytes)
            guard (200..<300).contains(status) else { throw Self.refusal(status) }
            guard data.count <= Self.maxResponseBytes else { throw URLError(.dataLengthExceedsMaximum) }
            return data
        } catch let failure as Failure {
            try Task.checkCancellation()
            try locked {
                guard creds?.id == cred.id else { throw CancellationError() }
                if let delay = failure.retryAfterSeconds, delay > 0, [429, 503].contains(failure.statusCode) {
                    let key = failure.statusCode == 429 ? "*" : family
                    let until = uptime() + Double(delay)
                    if let existing = cooldowns[key], existing.until > until { return }
                    cooldowns[key] = (until, failure)
                }
            }
            throw failure
        }
    }

    private func callResult(_ cred: CredCache, method: String, path: String) async -> Result<Any, Error> {
        do { return .success(try await call(cred, method: method, path: path)) }
        catch { return .failure(error) }
    }

    // MARK: validation & DTO mapping

    static func checkedApiBase(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: trimmed), let host = url.host?.lowercased(), url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil else { return nil }
        let isLoopback = ["127.0.0.1", "::1", "[::1]", "localhost"].contains(host)
        if url.scheme == "https" { return trimmed }
        if isLoopback && url.scheme == "http" { return trimmed }
        return nil
    }

    static func isYandexTrackId(_ id: String) -> Bool {
        let range = NSRange(id.startIndex..., in: id)
        return trackIdRegex.firstMatch(in: id, range: range) != nil
    }

    private static func object(_ value: Any?) -> [String: Any] { value as? [String: Any] ?? [:] }
    private static func list(_ value: Any?, limit: Int = 50) -> [Any] {
        guard let arr = value as? [Any] else { return [] }
        return Array(arr.prefix(limit))
    }

    private static func cleanText(_ value: Any?, max: Int = 300) -> String {
        guard let s = value as? String else { return "" }
        let clean = controlCharRegex.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return String(clean.prefix(max))
    }

    private static func count(_ value: Any?) -> Int? {
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
        let d = n.doubleValue
        guard d >= 0, d == floor(d), let intVal = Int(exactly: d) else { return nil }
        return intVal
    }

    private static func stringId(_ value: Any?) -> String? {
        if let s = value as? String { return s }
        if let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite, n.doubleValue >= 0,
           let i = Int64(exactly: n.doubleValue) {
            return String(i)
        }
        return nil
    }

    private static func numericId(_ value: Any?) -> String? {
        guard let s = stringId(value) else { return nil }
        return numericIdRegex.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil ? s : nil
    }

    static func image(_ value: Any?, size: String = "400x400", apiBase: String) -> String? {
        var raw = cleanText(value, max: 2048).replacingOccurrences(of: "%%", with: size)
        guard !raw.isEmpty else { return nil }
        if raw.hasPrefix("//") { raw = "https:" + raw }
        else if !raw.lowercased().hasPrefix("http://") && !raw.lowercased().hasPrefix("https://") { raw = "https://" + raw }
        guard let url = URL(string: raw), let host = url.host?.lowercased(), url.user == nil, url.password == nil else { return nil }
        let baseURL = URL(string: apiBase)
        let baseHost = baseURL?.host?.lowercased() ?? ""
        let isTestOrigin = ["127.0.0.1", "::1", "[::1]", "localhost"].contains(baseHost)
            && url.scheme?.lowercased() == baseURL?.scheme?.lowercased()
            && host == baseHost
            && url.port == baseURL?.port
        let allowedDomain = mediaDomains.contains { host == $0 || host.hasSuffix("." + $0) }
        if !isTestOrigin {
            guard url.scheme?.lowercased() == "https", allowedDomain, url.port == nil || url.port == 443 else { return nil }
        }
        guard url.query == nil, url.fragment == nil else { return nil }
        let p = url.path
        guard audioPathRegex.firstMatch(in: p, range: NSRange(p.startIndex..., in: p)) == nil else { return nil }
        return url.absoluteString
    }

    private static func description(_ value: Any?) -> String? {
        let raw = value as? String ?? (object(value)["text"] as? String)
        let text = cleanText(raw, max: 8000)
        guard !text.isEmpty else { return nil }
        let noHtml = htmlTagRegex.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "")
            .replacingOccurrences(of: "&nbsp;", with: " ")
            .replacingOccurrences(of: "&amp;", with: "&")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let bounded = String(noHtml.prefix(4000))
        return bounded.isEmpty ? nil : bounded
    }

    private static func combinedTitle(_ value: [String: Any]) -> String {
        let base = cleanText(value["title"])
        let version = cleanText(value["version"], max: 160)
        return version.isEmpty ? base : "\(base) (\(version))"
    }

    private static func bestArtistImage(_ raw: [String: Any], size: String = "600x600", apiBase: String) -> String? {
        let covers = list(raw["allCovers"], limit: 12).map(object)
        if let customPhoto = covers.first(where: { ($0["type"] as? String) == "from-artist-photos" && ($0["custom"] as? Bool) == true }),
           let resolved = image(customPhoto["uri"], size: size, apiBase: apiBase) {
            return resolved
        }
        if let customCover = covers.first(where: { ($0["custom"] as? Bool) == true }),
           let resolved = image(customCover["uri"], size: size, apiBase: apiBase) {
            return resolved
        }
        if let artistPhoto = covers.first(where: { ($0["type"] as? String) == "from-artist-photos" }),
           let resolved = image(artistPhoto["uri"], size: size, apiBase: apiBase) {
            return resolved
        }
        let mainCover = object(raw["cover"])
        if ((mainCover["type"] as? String) == "from-artist-photos" || (mainCover["custom"] as? Bool) == true),
           let resolved = image(mainCover["uri"], size: size, apiBase: apiBase) {
            return resolved
        }
        if let og = image(raw["ogImage"] ?? raw["opImage"], size: size, apiBase: apiBase) {
            return og
        }
        if let fallbackCover = image(mainCover["uri"], size: size, apiBase: apiBase) {
            return fallbackCover
        }
        for entry in covers {
            if let resolved = image(entry["uri"], size: size, apiBase: apiBase) { return resolved }
        }
        return nil
    }

    private static func sortedByLikes(_ items: [[String: Any]]) -> [[String: Any]] {
        items.enumerated().sorted { lhs, rhs in
            let lLikes = (lhs.element["likesCount"] as? NSNumber)?.intValue ?? 0
            let rLikes = (rhs.element["likesCount"] as? NSNumber)?.intValue ?? 0
            if lLikes != rLikes { return lLikes > rLikes }
            return lhs.offset < rhs.offset
        }.map(\.element)
    }

    private static func artistRef(_ value: Any?, apiBase: String) -> [String: Any]? {
        let raw = object(value)
        guard let id = numericId(raw["id"]) else { return nil }
        let name = cleanText(raw["name"], max: 200)
        guard !name.isEmpty else { return nil }
        var out: [String: Any] = ["id": id, "name": name]
        if let img = bestArtistImage(raw, size: "600x600", apiBase: apiBase) {
            out["imageUrl"] = img
        }
        return out
    }

    private static func artist(_ value: Any?, stats: Any? = nil, apiBase: String) -> [String: Any]? {
        let raw = object(value)
        guard var out = artistRef(raw, apiBase: apiBase) else { return nil }
        out["genres"] = list(raw["genres"], limit: 12).map { cleanText($0, max: 60) }.filter { !$0.isEmpty }
        if let desc = description(raw["description"] ?? raw["handMadeDescription"]) {
            out["description"] = desc
        }
        let counts = object(raw["counts"])
        if !counts.isEmpty {
            out["counts"] = [
                "tracks": count(counts["tracks"]) ?? 0,
                "albums": count(counts["directAlbums"] ?? counts["albums"]) ?? 0,
            ]
        }
        let statistics = object(stats ?? raw["stats"])
        if let listeners = count(statistics["lastMonthListeners"] ?? raw["listeners"]) {
            out["listeners"] = listeners
        }
        return out
    }

    private static func album(_ value: Any?, apiBase: String) -> [String: Any]? {
        let raw = object(value)
        guard raw["error"] == nil, let id = numericId(raw["id"]) else { return nil }
        let title = combinedTitle(raw)
        guard !title.isEmpty else { return nil }
        let artists = list(raw["artists"], limit: 20).compactMap { artistRef($0, apiBase: apiBase) }
        let type = cleanText(raw["type"], max: 40)
        let available = (raw["available"] as? Bool != false) || (raw["availableForPremiumUsers"] as? Bool == true)
        var out: [String: Any] = [
            "id": id,
            "title": title,
            "artists": artists,
            "type": type.isEmpty ? "album" : type,
            "available": available,
        ]
        if let img = image(raw["coverUri"] ?? raw["ogImage"], size: "600x600", apiBase: apiBase) { out["imageUrl"] = img }
        if let year = count(raw["year"] ?? raw["originalReleaseYear"]) { out["year"] = year }
        if let trackCount = count(raw["trackCount"]) { out["trackCount"] = trackCount }
        if let likesCount = count(raw["likesCount"]) { out["likesCount"] = likesCount }
        return out
    }

    private static func playlist(_ value: Any?, apiBase: String) -> [String: Any]? {
        let raw = object(value)
        guard raw["error"] == nil,
              let kind = numericId(raw["kind"]),
              let ownerUid = numericId(object(raw["owner"])["uid"] ?? raw["uid"]) else { return nil }
        let title = cleanText(raw["title"])
        guard !title.isEmpty else { return nil }
        let owner = object(raw["owner"])
        let ownerName = cleanText(owner["name"] ?? owner["login"], max: 120)
        let coverObj = object(raw["cover"])
        let firstItemUri = list(coverObj["itemsUri"], limit: 1).first
        let coverCandidate = coverObj["uri"] ?? firstItemUri ?? raw["ogImage"] ?? raw["coverUri"]
        var out: [String: Any] = [
            "id": "\(ownerUid):\(kind)",
            "uid": ownerUid,
            "kind": kind,
            "title": title,
        ]
        if !ownerName.isEmpty { out["ownerName"] = ownerName }
        if let img = image(coverCandidate, size: "600x600", apiBase: apiBase) { out["imageUrl"] = img }
        if let trackCount = count(raw["trackCount"]) { out["trackCount"] = trackCount }
        if let likesCount = count(raw["likesCount"]) { out["likesCount"] = likesCount }
        return out
    }

    private static func track(_ value: Any?, albumContext: [String: Any]? = nil, disc: Int? = nil, position: Int? = nil, apiBase: String) -> [String: Any]? {
        let raw = object(value)
        guard raw["error"] == nil, let rawId = stringId(raw["id"]), isYandexTrackId(rawId) else { return nil }
        let title = combinedTitle(raw)
        guard !title.isEmpty else { return nil }
        let sourceAlbums = list(raw["albums"]).map(object)
        let sourceAlbum: [String: Any]?
        if let albumContext {
            let targetAlbumId = numericId(albumContext["id"])
            sourceAlbum = sourceAlbums.first { numericId($0["id"]) == targetAlbumId }
        } else {
            sourceAlbum = sourceAlbums.first
        }
        let selected = albumContext ?? sourceAlbum ?? [:]
        let albumId = numericId(selected["id"])
        let baseId = String(rawId.split(separator: ":").first ?? Substring(rawId))
        let externalId = albumId.map { "\(baseId):\($0)" } ?? rawId
        let artists = list(raw["artists"], limit: 20).compactMap { artistRef($0, apiBase: apiBase) }
        let durationMs = (raw["durationMs"] as? NSNumber)?.doubleValue ?? 0
        let duration = durationMs.isFinite ? max(0, durationMs / 1000.0) : 0
        let playable = (raw["available"] as? Bool != false) || (raw["availableForPremiumUsers"] as? Bool == true)
        let explicit = (raw["contentWarning"] as? String == "explicit") || (raw["explicit"] as? Bool == true)

        var out: [String: Any] = [
            "id": externalId,
            "externalId": externalId,
            "provider": "yandex",
            "source": "yandex",
            "title": title,
            "artist": artists.compactMap { $0["name"] as? String }.joined(separator: ", "),
            "album": combinedTitle(selected),
            "duration": duration,
            "pageUrl": "https://music.yandex.ru/track/\(baseId)",
            "playable": playable,
            "artists": artists,
            "explicit": explicit,
        ]
        if let cover = image(raw["coverUri"] ?? selected["coverUri"] ?? raw["ogImage"] ?? selected["ogImage"], size: "600x600", apiBase: apiBase) { out["coverUrl"] = cover }
        if let albumId { out["albumId"] = albumId }

        let trackPos = object(raw["trackPosition"] ?? sourceAlbum?["trackPosition"] ?? selected["trackPosition"])
        if let trackNumber = count(trackPos["index"]) ?? position { out["position"] = trackNumber }
        if let discNumber = count(trackPos["volume"]) ?? disc { out["disc"] = discNumber }
        return out
    }

    private static func more(_ sectionValue: Any?, page: Int) -> Bool {
        let section = object(sectionValue)
        let pager = object(section["pager"])
        guard let total = count(section["total"] ?? pager["total"]),
              let perPage = count(section["perPage"] ?? pager["perPage"]),
              (0..<100).contains(page), total > 0, perPage > 0 else { return false }
        // Avoid multiplying untrusted metadata. The last legal page is 100.
        return page < (total - 1) / perPage
    }

    private static func formEncode(_ pairs: [(String, String)]) -> String {
        func esc(_ s: String) -> String {
            (s.addingPercentEncoding(withAllowedCharacters: unreservedFormChars) ?? s)
                .replacingOccurrences(of: "%20", with: "+")
        }
        return pairs.map { "\(esc($0.0))=\(esc($0.1))" }.joined(separator: "&")
    }

    private static let transport = NativeBoundedHTTP(refusal: NativeYandexCatalog.refusal)
    private static let sharedSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.httpMaximumConnectionsPerHost = 4
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 22
        return URLSession(configuration: configuration, delegate: transport, delegateQueue: nil)
    }()

    private static func urlSessionFetch(_ request: URLRequest, _ limit: Int) async throws -> (Int, Data) {
        try await transport.fetch(sharedSession.dataTask(with: request), limit: limit)
    }
}
