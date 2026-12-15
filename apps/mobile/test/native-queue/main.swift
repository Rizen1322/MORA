enum MoraPlaybackJournal { static func record(_ key: String, _ values: [String: Any]) {} }
import Foundation

// Standalone fixtures for NativeQueueController. No account, audio device or WebView.
final class NativePreparationTicket {
    var cancelled = false
    func cancel() { cancelled = true }
}
enum NativeMediaHTTP {
    enum Failure {
        static func isConnectionLoss(_ error: Error) -> Bool { (error as? URLError)?.code == .timedOut }
    }
}
enum NativePlaybackHooks { static func install(_ host: NativeMixHost) {} }
enum NativeMediaLoader { static func sharedFile(_ path: String, root: URL) -> URL? { nil } }
final class NativeDownloadManager {
    static let shared = NativeDownloadManager()
    struct Job { enum State { case done }; let state: State, trackId: String }
    let jobs: [Job] = []
    let keepLikes = 0
    func localFile(_ id: String) -> URL? { nil }
    func applySettings(_ raw: [String: Any]) {}
    func syncSmartCache(waveTrackIds: [String], likedTrackIds: [String]) async {}
}
final class NativeShellStore {
    static let shared: NativeShellStore? = NativeShellStore()
    static func isCancelled(_ error: Error) -> Bool { error is CancellationError }
    struct Snapshot { let remoteIndex: [String: String] }
    struct Catalog {
        var yandex: Catalog? { nil }
        func search(_ artist: String, page: Int, type: String) async throws -> [String: Any] { [:] }
    }
    let catalog = Catalog()
    let librarySnapshot: Snapshot? = nil
    var offline = false
    var waveSource: NativeWaveSource?
    struct UI { let wave = NativeWave() }
    let ui = UI()
    var byId: [String: NativeTrack] = [:]
    var library: [NativeTrack] { Array(byId.values) }
    var liked: [NativeTrack] { [] }
    func reaction(_ id: String) -> Int { 0 }
    func primeYandex(_ items: [[String: Any]], tapped: Bool, probe: Bool) {}
    func show(_ text: String) {}
}
final class NativeMixHost {
    func skipPrepared(from current: String, to next: String, completion: Reply) {
        precondition(snapshot["entryId"] as? String == current)
        snapshot = ["entryId": next, "active": true, "playing": true, "index": 1]
        completion(.success(snapshot))
    }
    typealias Reply = (Result<[String: Any], Error>) -> Void
    static let shared = NativeMixHost()
    var active = true
    var canRemoteNext: (@MainActor (String) -> Bool)?
    var onRemoteNext: (@MainActor () async -> Bool)?
    var onRemoteRetry: (@MainActor () async -> Void)?
    var snapshot: [String: Any] = ["playing": true]
    var starts: [String] = []
    var lastStartPosition: Double?
    var timedOut = false
    func begin(_ reply: Reply) { reply(.success(["id": "test"])) }
    func stop(_ reply: Reply) { reply(.success([:])) }
    func command(_ action: String, time: Double? = nil, source: String, completion: Reply) { completion(.success([:])) }
    func settings(_ value: [String: Any], completion: Reply) { completion(.success([:])) }
    func sourceFromDownload(id: String, file: URL, completion: Reply) { completion(.success([:])) }
    func prepareStart(id: String, item: [String: Any], config: [String: Any], networkTimeout: Double, completion: Reply) {
        if let source = item["source"] as? [String: Any], source["kind"] as? String == "yandex" {
            precondition(item["trackId"] as? String == "ya101")
            if !timedOut {
                timedOut = true
                completion(.failure(URLError(.timedOut)))
                return
            }
            precondition(source["substitutes"] == nil && source["quality"] as? String == "high" && networkTimeout > 10)
        }
        lastStartPosition = config["position"] as? Double
        starts.append(item["trackId"] as! String)
        completion(.success(["index": 0]))
    }
    var recordingRevisions: [Int] = []
    func prepareQueue(id: String, manifest: [String: Any], validity: NativePreparationTicket, completion: Reply) {
        recordingRevisions.append(manifest["recordingRevision"] as! Int)
        completion(.success([:]))
    }
}
@MainActor enum NativeServerApp {
    static let root = URL(fileURLWithPath: "/")
    static var fail = false
    static var seed: String?
    static var failStart = false
    static var delayed = false
    static var allowRadio = false
    static var mix: [String: Any] = ["enabled": true, "style": "tight", "fallbackSeconds": 9, "crossfadeEnabled": false]
    static var rejectMix = false
    static func request(_ method: String, _ path: String, body: [String: Any]? = nil, timeout: Double = 30) async throws -> [String: Any] {
        if path == "/api/settings" {
            if method == "PUT" {
                if rejectMix { throw URLError(.timedOut) }
                mix.merge(body!["automix"] as! [String: Any]) { _, new in new }
            }
            return ["automix": mix]
        }
        if path == "/api/providers/yandex/wave" {
            if delayed { try await Task.sleep(nanoseconds: 120_000_000) }
            if fail { throw URLError(.timedOut) }
            seed = body?["seed"] as? String
            return ["sessionId": "fixture", "items": (101...104).map { ["yandexId": "\($0):10", "trackId": "ya\($0)"] }]
        }
        if path == "/api/mobile/native-sources" {
            try await Task.sleep(nanoseconds: 20_000_000)
            if failStart { throw URLError(.timedOut) }
            var items = body!["entries"] as! [[String: Any]]
            if !NativeMixHost.shared.timedOut && !items.isEmpty {
                items[0]["source"] = ["kind": "yandex", "quality": "lossless", "substitutes": ["fixture"]]
            }
            return ["items": items]
        }
        if allowRadio && path.hasPrefix("/api/search/ytmusic") { return ["items": [["externalId": "video"]]] }
        if allowRadio && path == "/api/public/radio/video" { return ["items": [["libraryTrackId": "youtube"]]] }
        precondition(!path.contains("youtube") && !path.contains("ytmusic"))
        return [:]
    }
}

Task { @MainActor in
    do {
        let queue = NativeQueueController.shared
        try await queue.setMode("automix")
        precondition(!queue.automixEnabled && NativeServerApp.mix["crossfadeEnabled"] as? Bool == true)
        precondition(NativeServerApp.mix["fallbackSeconds"] as? Int == 9)
        NativeServerApp.rejectMix = true
        do {
            try await queue.setMode("automix")
            preconditionFailure("An unsuccessful write changed the queue mode")
        } catch { precondition(!queue.automixEnabled) }
        NativeServerApp.rejectMix = false
        try await queue.setMode("automix")
        precondition(queue.automixEnabled && NativeServerApp.mix["style"] as? String == "tight")
        print("Native queue: AutoMix, ordinary crossfade, saved duration and failed PUT passed")
        try await queue.startWave(source: "yandex", offline: false)
        precondition(NativeMixHost.shared.timedOut)
        precondition(NativeMixHost.shared.canRemoteNext?(queue.currentEntry!.entryId) == true)
        precondition(NativeMixHost.shared.canRemoteNext?("stale-entry") == false)
        let prior = queue.currentEntry?.entryId
        let stationContext = queue.context
        let host = NativeMixHost.shared
        func waitForRecordingRevision(_ expected: Int) async throws {
            for _ in 0..<100 {
                if host.recordingRevisions.last == expected { return }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            preconditionFailure("Missing updated recording manifest")
        }
        try await waitForRecordingRevision(0)
        queue.refreshUpcomingRecordings()
        try await waitForRecordingRevision(1)
        try await queue.reloadRecording(for: "ya102", playing: true)
        try await waitForRecordingRevision(2)
        precondition(queue.currentEntry?.entryId == prior && host.starts == ["ya101"])
        print("Native queue: refresh replacements and changed recording without restarting playback")
        NativeServerApp.failStart = true
        do {
            try await queue.play(trackIds: ["album"], at: 0, context: .init(type: "album", id: "1", label: "Album"))
            preconditionFailure("Expected failed album start")
        } catch {
            precondition(queue.currentEntry?.entryId == prior && queue.context == stationContext && queue.handlesNext)
        }
        NativeServerApp.failStart = false
        NativeServerApp.fail = true
        async let first: Void = queue.command("nexttrack")
        async let second: Void = queue.command("nexttrack")
        _ = try await (first, second)
        precondition(NativeMixHost.shared.starts == ["ya101", "ya102", "ya103"])
        precondition(queue.entries.count == 4 && queue.currentEntry?.yandexId == "103:10")
        NativeServerApp.fail = false
        NativeServerApp.failStart = true
        do {
            try await queue.startTrackWave("ya103", title: "Test")
            fatalError("Expected failed start")
        } catch { precondition(queue.currentEntry?.trackId == "ya103" && queue.entries.count == 4) }
        NativeMixHost.shared.snapshot = ["playing": true, "entryId": queue.currentEntry!.entryId]
        try await queue.command("nexttrack")
        precondition(queue.currentEntry?.yandexId == "104:10" && NativeMixHost.shared.starts.count == 3)
        NativeServerApp.failStart = false
        try await queue.startTrackWave("ya104", title: "Test")
        precondition(NativeServerApp.seed == "track:104")
        let interruptedEntry = queue.currentEntry!.entryId
        host.snapshot = ["active": true, "failed": true, "entryId": interruptedEntry, "position": 67.25]
        try await queue.command("play")
        precondition(host.lastStartPosition == 67.25 && queue.currentEntry?.entryId == interruptedEntry)
        host.snapshot = ["active": true, "playing": true]
        print("Native queue: resume interrupted stream at the last playback position")
        let store = NativeShellStore.shared!
        store.offline = true
        for provider in ["youtube", "yandex"] {
            store.byId[provider] = NativeTrack(["id": provider, "title": "Test", "provider": provider, "offline": true])
        }
        try await queue.startWave(source: "yandex", offline: true, offlineOnly: true)
        precondition(queue.entries.map(\.trackId) == ["yandex"])
        store.offline = false
        NativeServerApp.delayed = true
        let pending = Task { @MainActor in try await queue.startWave(source: "yandex", offline: false) }
        try await Task.sleep(nanoseconds: 15_000_000)
        NativeServerApp.allowRadio = true
        try await queue.startWave(source: "online", offline: false)
        try await pending.value
        precondition(queue.currentEntry?.trackId == "youtube" && queue.waveSource == "online")
        print("Native queue: double skip, timeout, rollback, seed, offline identity and late station response passed")
        exit(0)
    } catch { fatalError(error.localizedDescription) }
}
dispatchMain()
