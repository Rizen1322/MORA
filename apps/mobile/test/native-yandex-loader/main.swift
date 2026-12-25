import Foundation

// Compile with NativeMediaLoader.swift. Only the HTTP transport and platform services are fixtures.
enum NativeServerApp {
    static func request(_ method: String, _ path: String, timeout: Double) async throws -> [String: Any] {
        precondition(method == "GET" && path == "/api/mobile/yandex-credentials")
        return ["token": "fixture"]
    }
}
enum NativeStationFiles {
    static func localURL(_ name: String) throws -> URL { fatalError() }
}
enum NativePreparationFiles { static let attributes: [FileAttributeKey: Any] = [:] }
final class NativePreparationTicket {
    var cancelled = false
    func cancel() { cancelled = true }
}
final class NativeMediaHTTP {
    enum Failure: Error { case cancelled, http(Int), transport(Int), network, tooLarge }
    struct Prefix {}
    func prefix(_ url: URL, ticket: NativePreparationTicket) async throws -> Prefix? { Prefix() }
    var reused = false
    var stale = false
    var missing = false
    var requests = 0
    var lastTimeout = 0.0
    var stallNext: AsyncStream<Void>.Continuation?

    func data(_ url: URL, headers: [String: String] = [:], limit: Int = 0, ticket: NativePreparationTicket,
              timeout: Double = 0) async throws -> Data {
        precondition(url.path == "/tracks/103:10/download-info")
        precondition(headers["Authorization"] == "OAuth fixture")
        requests += 1
        lastTimeout = timeout
        if let started = stallNext {
            stallNext = nil
            started.yield(())
            try await Task.sleep(nanoseconds: 3_000_000_000)
        }
        let formats: [[String: Any]] = [("mp3", 128), ("mp3", 320), ("flac", 900)].map { codec, rate in
            ["codec": codec, "bitrateInKbps": rate, "direct": true, "preview": false,
             "downloadInfoUrl": "https://edge.storage.yandex.net/\(rate)"]
        }
        return try JSONSerialization.data(withJSONObject: ["result": formats])
    }

    func download(_ url: URL, to file: URL, headers: [String: String], limit: Int = 0, ticket: NativePreparationTicket,
                  sink: ((Data) -> Void)? = nil, prefix: Prefix? = nil) async throws {
        if prefix != nil { reused = true; if stale { throw Failure.http(403) } }
        precondition(headers.isEmpty)
        if missing && url.host == "raw.githubusercontent.com" { throw Failure.http(404) }
        try Data(url.lastPathComponent.utf8).write(to: file)
    }
}

Task {
    do {
        let http = NativeMediaHTTP()
        let loader = NativeMediaLoader(http: http)
        let dir = FileManager.default.temporaryDirectory
        let file = dir.appendingPathComponent(UUID().uuidString)
        let mirror = "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/103"
        func check(_ substitutes: [String], _ quality: String, _ expected: String, sink: ((Data) -> Void)? = nil) async throws {
            defer { try? FileManager.default.removeItem(at: file) }
            let source: [String: Any] = ["kind": "yandex", "externalId": "103:10", "substitutes": substitutes, "quality": quality]
            let media = try await loader.load(source, to: file, folder: dir, ticket: NativePreparationTicket(), sink: sink)
            let value = try String(contentsOf: media, encoding: .utf8)
            precondition(value == expected)
        }
        precondition(NativeMediaLoader.substituteURLs(["externalId": "104:10", "substitutes": [mirror]]).isEmpty)
        try await check([mirror], "high", "103")
        precondition(http.requests == 0)
        let second = mirror.replacingOccurrences(of: "Hazzz895/FckCensorData", with: "fcensor-data/FkCensorData_02")
        try await check([second], "high", "103")
        precondition(http.requests == 0)
        for retired in ["Iakovyt/Yandex-Music-UnCensored-Data", "fcensor-data/FkCensorData_002"] {
            try await check([mirror.replacingOccurrences(of: "Hazzz895/FckCensorData", with: retired)], "high", "320")
        }
        http.missing = true
        do {
            try await check([mirror], "high", "320")
            preconditionFailure("The host must be told to switch to progressive playback")
        } catch NativeMediaHTTP.Failure.http(404) {}
        precondition(http.requests == 2)
        try await check([], "high", "320")
        try await check([], "economy", "128")
        try await check([], "lossless", "900")
        precondition(http.requests == 5 && http.lastTimeout == 12)
        UserDefaults.standard.set("high", forKey: "mora.yandex.quality")
        await loader.warmYandex("103:10", ticket: NativePreparationTicket())
        await loader.warmYandex("103:10", ticket: NativePreparationTicket())
        try await check([], "economy", "128")
        precondition(!http.reused && http.requests == 7)
        try await check([], "high", "320")
        precondition(http.reused && http.requests == 7)
        http.stale = true
        await loader.warmYandex("103:10", ticket: NativePreparationTicket())
        try await check([], "high", "320")
        precondition(http.requests == 9)
        // A prefetch started on a stalled connection must not hold up an explicit tap.
        http.stale = false
        let (started, signal) = AsyncStream<Void>.makeStream()
        http.stallNext = signal
        let warm = Task { await loader.warmYandex("103:10", ticket: NativePreparationTicket()) }
        for await _ in started { break }
        let tap = ProcessInfo.processInfo.systemUptime
        try await check([], "high", "320", sink: { _ in })
        precondition(ProcessInfo.processInfo.systemUptime - tap < 2 && http.requests == 11 && http.lastTimeout == 3)
        await warm.value
        print("Native loader: mirror, quality selection, prefix reuse and stalled prefetch passed")
        exit(0)
    } catch { fatalError(error.localizedDescription) }
}
dispatchMain()
