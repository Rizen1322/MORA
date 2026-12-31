import Foundation

// Self-check for NativeYandexCatalog.swift: search, home, artistPage pagination, albumPage disc sort,
// image sanitization, 401 credential refresh, clear() invalidation and strict input validation.

func fail(_ message: String) -> Never { fatalError("FAIL: " + message) }
func check(_ condition: Bool, _ message: String) { if !condition { fail(message) } }
func jsonData(_ value: Any) -> Data { try! JSONSerialization.data(withJSONObject: value) }

// MARK: image & id validation

check(NativeYandexCatalog.isYandexTrackId("12345") && NativeYandexCatalog.isYandexTrackId("12345:678"), "yandex track ids")
check(!NativeYandexCatalog.isYandexTrackId("../etc"), "invalid track id rejected")
check(NativeYandexCatalog.image("avatars.yandex.net/get-music/%%", apiBase: "https://api.music.yandex.net") == "https://avatars.yandex.net/get-music/400x400", "image normalized to 400x400")
check(NativeYandexCatalog.image("https://evil.example/a.jpg", apiBase: "https://api.music.yandex.net") == nil, "non-yandex cover domain rejected")
check(NativeYandexCatalog.image("https://avatars.yandex.net/get-mp3/a.mp3", apiBase: "https://api.music.yandex.net") == nil, "audio path rejected as cover")
check(NativeYandexCatalog.image("https://avatars.yandex.net/a.jpg?token=1", apiBase: "https://api.music.yandex.net") == nil, "query string rejected on cover")

// Redirects are enabled only by the separate, credential-free artwork delegate.
do {
    let catalog = NativeBoundedHTTP { _, _ in URLError(.badServerResponse) }
    let images = NativeBoundedHTTP(publicArtwork: true) { _, _ in URLError(.badServerResponse) }
    let original = URLRequest(url: URL(string: "https://source.invalid/picture")!)
    let destination = URLRequest(url: URL(string: "https://cdn.invalid/picture")!)
    check(catalog.redirect(from: original, to: destination) == nil, "catalog cannot redirect")
    check(images.redirect(from: original, to: destination) != nil, "public CDN image")
    check(images.redirect(from: nil, to: destination) == nil, "unknown source cannot redirect")
    for url in ["http://cdn.invalid/picture", "https://user@cdn.invalid/picture"] {
        check(images.redirect(from: original, to: URLRequest(url: URL(string: url)!)) == nil, "insecure image redirect")
    }
    for header in ["Authorization", "Proxy-Authorization", "Cookie"] {
        var secret = original
        secret.setValue("fixture", forHTTPHeaderField: header)
        check(images.redirect(from: secret, to: destination) == nil, "credentialed request cannot redirect")
        check(images.redirect(from: original, to: secret) == nil, "credentialed destination rejected")
    }
}

// MARK: catalog fixture flows

var tokenVersion = 1
final class CatalogCallLog {
    typealias Call = (method: String, path: String, auth: String)
    private let lock = NSLock()
    private var values: [Call] = []
    var count: Int { lock.withLock { values.count } }
    var last: Call? { lock.withLock { values.last } }
    func append(_ call: Call) { lock.withLock { values.append(call) } }
}
let calls = CatalogCallLog()

let catalog = NativeYandexCatalog(
    credentialsLoader: {
        ("tok-\(tokenVersion)", "https://api.music.yandex.net")
    },
    fetch: { request, _ in
        let url = request.url!
        let path = url.path + (url.query.map { "?\($0)" } ?? "")
        let auth = request.value(forHTTPHeaderField: "Authorization") ?? ""
        calls.append((request.httpMethod ?? "GET", path, auth))

        if path == "/landing3/new-releases" { return (200, jsonData(["result": ["newReleases": [41, 42]]])) }
        if path == "/albums" {
            check(request.httpMethod == "POST" && String(data: request.httpBody!, encoding: .utf8) == "album-ids=41&album-ids=42", "batch album request")
            return (200, jsonData(["result": [["id": 41, "title": "New"], ["id": 42, "title": "Hidden", "available": false]]]))
        }
        if path == "/landing3/chart" {
            let chart = [["track": ["id": 101, "title": "Top"]], ["track": ["id": 102, "title": "Blocked", "available": false]]]
            return (200, jsonData(["result": ["chart": ["tracks": chart]]]))
        }
        if path.hasPrefix("/search") {
            if auth == "OAuth tok-1" && url.absoluteString.contains("text=rotate") {
                tokenVersion = 2
                return (401, Data())
            }
            let result: [String: Any] = [
                "tracks": [
                    "total": 25, "perPage": 20,
                    "results": [
                        ["id": 100, "title": "Main Song", "durationMs": 180000, "albums": [["id": 500, "title": "LP", "year": 2024]], "artists": [["id": 42, "name": "Artist"]]],
                    ],
                ],
                "artists": ["results": [["id": 42, "name": "Artist", "genres": ["pop"], "cover": ["uri": "avatars.mds.yandex.net/get-music/%%"]]]],
                "albums": ["results": [["id": 500, "title": "LP", "year": 2024, "artists": [["id": 42, "name": "Artist"]]]]],
                "best": ["type": "track", "result": ["id": 101, "title": "Best Song", "version": "Live", "durationMs": 200000, "albums": [["id": 500, "title": "LP"]], "artists": [["id": 42, "name": "Artist"]]]],
            ]
            return (200, jsonData(["result": result]))
        }
        if path == "/account/status" {
            return (200, jsonData(["result": ["account": ["uid": 777]]]))
        }
        if path == "/users/777/likes/tracks" {
            return (200, jsonData(["result": ["library": ["tracks": [["id": "200", "albumId": "600"]]]]]))
        }
        if path == "/tracks" {
            return (200, jsonData(["result": [["id": 200, "title": "Liked Song", "durationMs": 150000, "albums": [["id": 600, "title": "Liked LP"]], "artists": [["id": 42, "name": "Artist"]]]]]))
        }
        if path == "/artists/42/brief-info" {
            return (200, jsonData(["result": [
                "artist": ["id": 42, "name": "Artist", "genres": ["rock"], "description": ["text": "<p>Bio &amp; notes</p>"]],
                "popularTracks": [["id": 100, "title": "Hit", "durationMs": 180000, "albums": [["id": 500, "title": "LP"]], "artists": [["id": 42, "name": "Artist"]]]],
                "similarArtists": [["id": 99, "name": "Similar"]],
            ]]))
        }
        if path.hasPrefix("/artists/42/direct-albums") {
            let p = path.contains("page=1") ? 1 : 0
            return (200, jsonData(["result": [
                "total": 25, "perPage": 20,
                "albums": [["id": p == 0 ? 500 : 501, "title": p == 0 ? "Album 1" : "Album 2", "year": 2020 + p]],
            ]]))
        }
        if path == "/albums/500/with-tracks" {
            return (200, jsonData(["result": [
                "id": 500, "title": "Deluxe LP", "year": 2024, "artists": [["id": 42, "name": "Artist"]],
                "description": "<b>Official</b> release",
                "volumes": [
                    [
                        ["id": 2, "title": "Second", "durationMs": 120000, "trackPosition": ["volume": 1, "index": 2], "artists": [["id": 42, "name": "Artist"]]],
                        ["id": 1, "title": "First", "durationMs": 100000, "trackPosition": ["volume": 1, "index": 1], "artists": [["id": 42, "name": "Artist"]]],
                    ],
                    [
                        ["id": 3, "title": "Disc 2", "durationMs": 140000, "trackPosition": ["volume": 2, "index": 1], "artists": [["id": 42, "name": "Artist"]]],
                    ],
                ],
            ]]))
        }
        return (404, Data())
    }
)

// Search & best promotion + pagination flag
let searchRes = try await catalog.search("hello", page: 0, type: "all")
let searchTracks = searchRes["tracks"] as? [[String: Any]] ?? []
check(searchTracks.count == 2 && searchTracks.first?["title"] as? String == "Best Song (Live)", "best promoted with version suffix")
check(((searchRes["hasMore"] as? [String: Bool])?["tracks"]) == true, "pager hasMore")

// Search hits cache on second call
let countBeforeCache = calls.count
_ = try await catalog.search("hello", page: 0, type: "all")
check(calls.count == countBeforeCache, "search cached for 120s")

// 401 refreshes credentials and retries once
let rotated = try await catalog.search("rotate", page: 0, type: "all")
check((rotated["tracks"] as? [[String: Any]])?.count == 2, "401 refreshed credentials and retried")
check(calls.last?.auth == "OAuth tok-2", "retried with refreshed token")

// Home
let releases = try await catalog.discovery(releases: true)
let charts = try await catalog.discovery(releases: false)
check(releases.count == 1 && releases.first?["id"] as? String == "41", "only available releases")
check(charts.count == 1 && charts.first?["externalId"] as? String == "101", "only playable chart entries")

let homeRes = try await catalog.home()
check((homeRes["tracks"] as? [[String: Any]])?.first?["externalId"] as? String == "200:600", "home loads liked tracks")
check((homeRes["artists"] as? [[String: Any]])?.first?["id"] as? String == "42", "home extracts artist shelf")

// Artist page + HTML strip + page 1
let artist0 = try await catalog.artistPage("42", page: 0)
check((artist0["artist"] as? [String: Any])?["description"] as? String == "Bio & notes", "HTML tags stripped in description")
check(artist0["hasMoreAlbums"] as? Bool == true, "artist page 0 hasMoreAlbums")
let artist1 = try await catalog.artistPage("42", page: 1)
check((artist1["albums"] as? [[String: Any]])?.first?["title"] as? String == "Album 2" && artist1["hasMoreAlbums"] as? Bool == false, "artist page 1 pagination")

// Album page multi-disc sort
let album = try await catalog.albumPage("500")
let albumTracks = album["tracks"] as? [[String: Any]] ?? []
check(albumTracks.compactMap { $0["title"] as? String } == ["First", "Second", "Disc 2"], "album sorted by disc and track index")
check(album["description"] as? String == "Official release", "album description cleaned")

// clear() drops cache and credentials
let callsBeforeClear = calls.count
catalog.clear()
_ = try await catalog.albumPage("500")
check(calls.count > callsBeforeClear, "clear() evicted cached album")

// Validation rejections
do { _ = try await catalog.search("   "); fail("blank search accepted") } catch {}
do { _ = try await catalog.artistPage("abc"); fail("non-numeric artist accepted") } catch {}
do { _ = try await catalog.albumPage("abc"); fail("non-numeric album accepted") } catch {}


// A held transport deliberately delivers data after cancellation, like a
// callback already queued by URLSession. No requests leave this process.
actor HeldSearch {
    private var replies = [CheckedContinuation<Void, Never>]()
    private(set) var started = 0
    private(set) var loads = 0
    private(set) var cancelled = 0
    private(set) var stopped = 0

    func credentials() -> (String, String) {
        loads += 1
        return ("test-\(loads)", "https://catalog.invalid")
    }
    func fetch() async throws -> (Int, Data) {
        started += 1
        let version = started
        await withTaskCancellationHandler {
            await withCheckedContinuation { replies.append($0) }
        } onCancel: {
            Task { await self.transportCancelled() }
        }
        let tracks: [String: Any] = ["results": [["id": version, "title": "Synthetic"]]]
        return (200, jsonData(["result": ["tracks": tracks]]))
    }
    func transportCancelled() { stopped += 1 }
    func markCancelled() { cancelled += 1 }
    func releaseFirst() { replies.removeFirst().resume() }
    enum Metric { case started, cancelled, stopped }
    func waitFor(_ key: Metric, _ count: Int, _ reason: String) async {
        for _ in 0..<1000 {
            let value = key == .started ? started : (key == .cancelled ? cancelled : stopped)
            if value >= count { return }
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        fail(reason)
    }
}

func runSharedSearch(_ catalog: NativeYandexCatalog, _ stub: HeldSearch) async -> String {
    do {
        let value = try await catalog.search("held")
        return (value["tracks"] as? [[String: Any]])?.first?["id"] as? String ?? "missing"
    } catch is CancellationError {
        await stub.markCancelled()
        return "cancelled"
    } catch {
        return "unexpected"
    }
}

func verifySearchSharing() async {
    let stub = HeldSearch()
    let client = NativeYandexCatalog(credentialsLoader: { await stub.credentials() }, fetch: { _, _ in try await stub.fetch() })
    let survivor = Task { await runSharedSearch(client, stub) }
    await stub.waitFor(.started, 1, "initial fetch")
    let peers = (0..<64).map { _ in Task { await runSharedSearch(client, stub) } }
    try? await Task.sleep(nanoseconds: 10_000_000)
    peers[0].cancel()
    await stub.waitFor(.cancelled, 1, "cancelled waiter must not wait for the shared response")
    check(await stub.stopped == 0, "other waiters keep transport alive")
    await stub.releaseFirst()
    check(await survivor.value == "1", "survivor gets held search")
    for (index, result) in peers.enumerated() {
        check(await result.value == (index == 0 ? "cancelled" : "1"), "deduplicated peer \(index)")
    }
    check(await stub.started == 1, "shared transport")
    check(await stub.loads == 1, "shared credentials")

    // Last waiter, cache invalidation and account reset must *all* detach
    // the old worker even when it ignores cancellation and completes late.
    for mode in 0...2 {
        client.invalidate()
        let stale = Task { await runSharedSearch(client, stub) }
        let old = 2 + mode * 2
        await stub.waitFor(.started, old, "stale search began")
        switch mode {
        case 0: stale.cancel()
        case 1: client.invalidate()
        default: client.clear()
        }
        await stub.waitFor(.cancelled, 2 + mode, "cancel stale waiter \(mode)")
        await stub.waitFor(.stopped, 1 + mode, "cancel orphaned fetch \(mode)")
        let active = Task { await runSharedSearch(client, stub) }
        await stub.waitFor(.started, old + 1, "replacement search began")
        await stub.releaseFirst()
        await stub.releaseFirst()
        check(await stale.value == "cancelled", "no delivery after invalidation")
        check(await active.value == String(old + 1), "replacement result")
        check(await runSharedSearch(client, stub) == String(old + 1), "old completion cannot overwrite cache")
        check(await stub.started == old + 1, "warm search was cached")
        check(await stub.loads == (mode == 2 ? 2 : 1), "only clear drops credentials")
    }
}
await verifySearchSharing()

func verifyCredentialSharing() async {
    let stub = HeldSearch()
    let calls = CatalogCallLog()
    let client = NativeYandexCatalog(credentialsLoader: {
        let key = await stub.credentials()
        _ = try await stub.fetch()
        return key
    }, fetch: { request, _ in
        let auth = request.value(forHTTPHeaderField: "Authorization") ?? ""
        calls.append(("GET", "/search", auth))
        return (200, jsonData(["result": ["tracks": ["results": [["id": 1, "title": "Synthetic"]]]]]))
    })
    let old = Task { await runSharedSearch(client, stub) }
    await stub.waitFor(.started, 1, "previous credentials began")
    client.clear()
    await stub.waitFor(.stopped, 1, "previous credential request cancelled")
    let searches = (0..<20).map { i in Task { try await client.search("new \(i)") } }
    await stub.waitFor(.started, 2, "replacement credentials began")
    await stub.releaseFirst()
    await stub.releaseFirst()
    check(await old.value == "cancelled", "signed out during credential load")
    for search in searches {
        do { _ = try await search.value } catch { fail("new credential request failed") }
    }
    check(await stub.loads == 2, "distinct searches share a credential handoff")
    check(calls.count == 20 && calls.last?.auth == "OAuth test-2", "only replacement account queries dispatched")
    check(await runSharedSearch(client, stub) == "1" && calls.last?.auth == "OAuth test-2", "late credential ignored")
}
await verifyCredentialSharing()

func verifyHomeTracks() async throws {
    let calls = CatalogCallLog()
    let client = NativeYandexCatalog(credentialsLoader: { ("local", "https://catalog.invalid") }, fetch: { request, _ in
        let path = request.url!.path
        calls.append(("GET", path, ""))
        let data: Any
        switch path {
        case "/account/status": data = ["account": ["uid": 7]]
        case "/users/7/likes/tracks": data = ["library": ["tracks": (1...14).map { ["id": $0] }]]
        case "/tracks":
            let tracks: [[String: Any]] = (1...14).map { i in
                ["id": i, "title": "Track \(i)", "artists": [["id": i, "name": "Synthetic artist"]]]
            }
            data = tracks
        default:
            let id = Int(path.split(separator: "/")[1])!
            check((1...8).contains(id), "photos follow shelf order")
            data = ["artist": ["id": id, "name": "Synthetic artist", "cover": ["uri": "avatars.yandex.net/get-music/%%"]]]
        }
        return (200, jsonData(["result": data]))
    })
    let items = try await client.homeTracks()
    check(items.count == 14 && calls.count == 3, "Home strip loads only account, likes and metadata")
    _ = try await client.homeTracks()
    check(calls.count == 3, "warm feed avoids refetch")
    let full = try await client.home()
    let artists = full["artists"] as! [[String: Any]]
    check(artists.prefix(8).allSatisfy { $0["imageUrl"] != nil }, "search still gets artist portraits")
    check(calls.count == 11, "search shares Home metadata and fetches at most eight portraits")
    _ = try await client.home()
    _ = try await client.homeTracks()
    check(calls.count == 11, "warm Home and search share the same data")
}
try await verifyHomeTracks()

func verifyHTTPStatus() async {
    for status in [401, 403, 404, 429, 500, 503] {
        let requests = CatalogCallLog()
        let keys = CatalogCallLog()
        let client = NativeYandexCatalog(credentialsLoader: {
            keys.append(("GET", "credentials", ""))
            return ("unchanged", "https://catalog.invalid")
        }, fetch: { _, _ in
            requests.append(("GET", "/search", ""))
            return (status, Data("private body".utf8))
        })
        do {
            _ = try await client.search("fixture")
            fail("failed search was cached as successful")
        } catch let refusal as NativeYandexCatalog.Failure {
            check(refusal.statusCode == status, "wrong HTTP status \(status)")
            check(!refusal.message.contains("private"), "provider body escaped")
            check(requests.count == 1, "unchanged credential must not replay HTTP \(status)")
            check(keys.count == (status == 401 ? 2 : 1), "only 401 rechecks credentials")
        } catch { fail("unexpected HTTP error \(error)") }
    }
}
await verifyHTTPStatus()

// A token refresh in the middle of /account/status -> /users/{uid}/likes
// must rebuild the whole page. Never send the former uid with the new key.
actor RotatingCatalog {
    var version = 1
    private(set) var forbiddenReplays = 0
    func credentials() -> (String, String) { ("fake-\(version)", "https://catalog.invalid") }
    func fetch(_ request: URLRequest) -> (Int, Data) {
        let second = request.value(forHTTPHeaderField: "Authorization") == "OAuth fake-2"
        let data: Any
        switch request.url!.path {
        case "/account/status": data = ["account": ["uid": second ? 222 : 111]]
        case "/users/111/likes/tracks":
            version = 2
            if second { forbiddenReplays += 1 }
            return (401, Data())
        case "/users/222/likes/tracks": data = ["library": ["tracks": [["id": 91]]]]
        case "/tracks": data = [["id": 91, "title": "Second"]]
        case "/search": data = ["tracks": ["results": [["id": second ? 92 : 89, "title": "Synthetic"]]]]
        default: return (404, Data())
        }
        return (200, jsonData(["result": data]))
    }
}
func verifyRotatingCatalog() async throws {
    let remote = RotatingCatalog()
    let client = NativeYandexCatalog(credentialsLoader: { await remote.credentials() }, fetch: { request, _ in await remote.fetch(request) })
    let first = try await client.search("account")
    check((first["tracks"] as? [[String: Any]])?.first?["id"] as? String == "89", "old account")
    let likes = try await client.homeTracks()
    check(await remote.forbiddenReplays == 0, "old UID never sent with replacement token")
    check(likes.first?["id"] as? String == "91", "status and likes refreshed together")
    let fresh = try await client.search("account")
    check((fresh["tracks"] as? [[String: Any]])?.first?["id"] as? String == "92", "former account cache retired")
}
try await verifyRotatingCatalog()

final class CatalogClock {
    private let lock = NSLock()
    private var current = 100.0
    func read() -> Double { lock.withLock { current } }
    func advance(_ seconds: Double) { lock.withLock { current += seconds } }
}

func verifyCooldowns() async throws {
    let date = Date(timeIntervalSince1970: 784111775)
    let delay = NativeHTTPRetryAfter.seconds
    check(delay("Sun, 06 Nov 1994 08:49:37 GMT", date.addingTimeInterval(-0.2)) == 3, "round up partial seconds")
    check(delay("Sun, 06 Nov 1994 08:49:37 GMT", date) == 2, "HTTP date")
    check(delay("Sun, 06 Nov 1994 08:49:34 GMT", date) == 0, "past date")
    check(delay(" 17 ", date) == 17 && delay("0", date) == 0, "delta seconds")
    for invalid in ["+12", "1.2", "-30", "bad value", String(repeating: "9", count: 129)] {
        check(delay(invalid, date) == nil, "invalid Retry-After ignored")
    }
    let clock = CatalogClock()
    let calls = CatalogCallLog()
    let client = NativeYandexCatalog(credentialsLoader: { ("local", "https://catalog.invalid") },
        fetch: { request, _ in
            calls.append(("GET", request.url!.path, ""))
            let query = request.url!.query ?? ""
            if query.contains("text=limit") { throw NativeYandexCatalog.refusal(429, retryAfter: "4") }
            if query.contains("text=busy") { throw NativeYandexCatalog.refusal(503, retryAfter: "2") }
            if request.url!.path == "/account/status" {
                return (200, jsonData(["result": ["account": ["uid": 1]]]))
            }
            return (200, jsonData(["result": [:] as [String: Any]]))
        }, uptime: { clock.read() })
    func expect(_ name: String, _ code: Int, _ delay: Int) async {
        do { _ = try await client.search(name); fail("cooldown not applied") }
        catch let failure as NativeYandexCatalog.Failure {
            check(failure.statusCode == code && failure.retryAfterSeconds == delay, "cooldown \(name)")
        } catch { fail("unexpected cooldown error") }
    }
    _ = try await client.search("cached")
    await expect("limit", 429, 4)
    clock.advance(1.25)
    await expect("next", 429, 3)
    _ = try await client.search("cached")
    check(calls.count == 2, "cached search remains available during 429")
    client.invalidate()
    await expect("next", 429, 3)
    clock.advance(2.75)
    _ = try await client.search("next")
    check(calls.count == 3, "expiry allows exactly one fresh request")
    await expect("busy", 503, 2)
    await expect("other", 503, 2)
    _ = try await client.homeTracks()
    check(calls.count == 6, "503 for search does not block likes")
    client.clear()
    _ = try await client.search("other")
    check(calls.count == 7, "replacement account does not inherit cooldown")
}
try await verifyCooldowns()

func verifyTransportErrors() async {
    let cases: [(URLError.Code, NativeYandexCatalog.Failure.Network)] = [
        (.notConnectedToInternet, .offline), (.networkConnectionLost, .connection),
        (.cannotFindHost, .dns), (.dnsLookupFailed, .dns), (.timedOut, .timeout),
        (.secureConnectionFailed, .tls), (.serverCertificateUntrusted, .tls),
        (.dataLengthExceedsMaximum, .oversized)
    ]
    for (code, category) in cases {
        let client = NativeYandexCatalog(credentialsLoader: { ("local", "https://catalog.invalid") },
            fetch: { _, _ in throw URLError(code, userInfo: [NSLocalizedDescriptionKey: "private-url"]) })
        do { _ = try await client.search("test"); fail("transport failure ignored") }
        catch let failure as NativeYandexCatalog.Failure {
            check(failure.network == category && !failure.message.contains("private-url"), "sanitized \(category)")
        } catch { fail("unexpected transport failure") }
    }
    for url in ["https://test.invalid?key=bad", "https://a:b@test.invalid", "https://test.invalid/#id", "http://test.invalid"] {
        check(NativeYandexCatalog.checkedApiBase(url) == nil, "unsafe credential destination")
    }
}
await verifyTransportErrors()

print("Native Yandex catalog: search, home, artist/album pagination, HTML stripping, image security and 401 refresh passed")

// Provider pager metadata is not a bound on a local Int multiplication.
// A final valid catalog cursor must not show a broken "more" action.
do {
    let pager = NativeYandexCatalog(credentialsLoader: { ("stub", "https://catalog.invalid") }, fetch: { request, _ in
        let perPage = request.url!.query!.contains("text=large") ? (1 << 62) : 2
        return (200, jsonData(["result": ["tracks": ["total": 203, "perPage": perPage]]]))
    })
    for (query, page, expected) in [("large", 1, false), ("ok", 0, true), ("ok", 99, true), ("ok", 100, false)] {
        let result = try await pager.search(query, page: page, type: "track")
        check((result["hasMore"] as? [String: Bool])?["tracks"] == expected, "pager bounds on \(page)")
    }
}
print("Native Yandex pager arithmetic passed")
