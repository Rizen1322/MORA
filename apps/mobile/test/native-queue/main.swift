import Foundation

@MainActor enum MoraPlaybackJournal {
    static var fallbacks: [[String: Any]] = [], recoveries: [[String: Any]] = []
    static func record(_ key: String, _ values: [String: Any]) {
        if key == "native.wave.fallback" || key == "native.wave.recovery" {
            precondition(Set(values.keys).isSubset(of: ["id", "reason", "ready", "remaining", "mediaProgress"]))
            if key == "native.wave.fallback" { fallbacks.append(values) }
            else { recoveries.append(values) }
        }
    }
}

#if MORA_LOOPBACK
enum LoopbackAudio {
    static func fetch(stall: Bool, slowPreparation: Bool, to file: URL, ticket: NativePreparationTicket) async throws {
        guard let port = ProcessInfo.processInfo.environment["MORA_FIXTURE_PORT"].flatMap(UInt16.init),
              let base = URL(string: "http://127.0.0.1:\(port)/") else { throw URLError(.badURL) }
        let http = NativeMediaHTTP(allowLoopback: true)
        defer { http.invalidate() }
        let metadata = try await http.data(base.appendingPathComponent("metadata"), ticket: ticket)
        precondition(metadata == Data("ready".utf8) && !ticket.mediaProgress && !ticket.requestedMedia)
        let deadline = ticket.startDeadline(0.30)
        defer { deadline.cancel() }
        do {
            try await http.download(base.appendingPathComponent(stall ? "stall" : "audio"), to: file, ticket: ticket)
            ticket.finishedMedia()
            if slowPreparation { try await Task.sleep(nanoseconds: 380_000_000) }
            if let error = ticket.deadlineFailure { throw error }
            precondition(ticket.requestedMedia && ticket.mediaProgress && !ticket.cancelled)
            let data = try Data(contentsOf: file)
            precondition(data.starts(with: "RIFF".utf8))
        } catch {
            if let timeout = ticket.deadlineFailure as? NativePreparationTimeout { throw timeout }
            if ticket.deadlineFailure != nil { throw NativeMediaStall(mediaProgress: ticket.mediaProgress) }
            throw error
        }
    }
}
#endif

// Standalone fixtures for NativeQueueController. No account, audio device or WebView.
enum NativePreparationFiles { static let attributes: [FileAttributeKey: Any] = [:] }
enum NativePlaybackHooks { static func install(_ host: NativeMixHost) {} }
struct NativeMediaLoader {
    let http: NativeMediaHTTP
    static func sharedFile(_ path: String, root: URL) -> URL? {
        path == "/data/fixture.wav" ? root.appendingPathComponent("fixture.wav") : nil
    }
    func load(_ source: [String: Any], to url: URL, folder: URL, ticket: NativePreparationTicket) async throws -> URL {
        guard source["kind"] as? String == "fixture" else { throw URLError(.unsupportedURL) }
        if source["fail"] as? Bool == true { throw URLError(.networkConnectionLost) }
        #if MORA_LOOPBACK
        if source["mediaFixture"] != nil {
            try await LoopbackAudio.fetch(stall: false, slowPreparation: false, to: url, ticket: ticket)
            return url
        }
        #endif
        try NativeProbeWave.make(track: 1, seconds: 0.1).write(to: url)
        return url
    }
}
enum NativePCMDecoder {
    // Exercise staging and cancellation with a real synthetic WAV, without AVFoundation.
    static func decode(_ file: URL, to: URL, sampleRate: Int, cancelled: () -> Bool) throws -> Int {
        let data = try Data(contentsOf: file)
        guard !cancelled(), data.count > 44, data.starts(with: "RIFF".utf8) else { throw URLError(.cannotDecodeContentData) }
        return (data.count - 44) / 2
    }
}
@MainActor final class NativeDownloadManager {
    static let shared = NativeDownloadManager()
    var jobs: [NativeDownloadJob] = []
    let keepLikes = 0
    var probes = 0
    var unreadable: Set<String> = []
    func localFile(_ id: String) -> URL? {
        probes += 1
        guard !unreadable.contains(id), jobs.contains(where: { $0.trackId == id && $0.state == .done }) else { return nil }
        return NativeServerApp.root.appendingPathComponent(id == "saved-a" ? "other.wav" : "fixture.wav")
    }
    func install(_ ids: [String]) {
        jobs = ids.map { id in
            var job = NativeDownloadJob(trackId: id, title: id, artist: "Test", album: "", duration: 24, expectedBytes: 100)
            job.finish(.success(100))
            return job
        }
    }
    var applied: [Int] = [], smartTargets: [[String]] = []
    var keepWave = 0, settingsRevision = 0
    var settingsLoadedAt: TimeInterval?
    func applySettings(_ raw: [String: Any]) {
        settingsRevision &+= 1
        if let count = (raw["keepWave"] as? NSNumber)?.intValue {
            keepWave = count
            settingsLoadedAt = ProcessInfo.processInfo.systemUptime
        }
        applied.append((raw["keepWave"] as? NSNumber)?.intValue ?? -1)
    }
    func syncSmartCache(waveTrackIds: [String], likedTrackIds: [String]) async {
        smartTargets.append(waveTrackIds)
    }
}
final class NativeShellStore {
    static let shared: NativeShellStore? = NativeShellStore()
    static func isCancelled(_ error: Error) -> Bool { error is CancellationError }
    struct Snapshot { let remoteIndex: [String: String], offlinePaths: [String: String] }
    struct Catalog {
        @MainActor static var resolver: (() async throws -> [String: Any])?
        @MainActor var yandex: Catalog? { Self.resolver == nil ? nil : self }
        @MainActor func search(_ artist: String, page: Int, type: String) async throws -> [String: Any] {
            try await Self.resolver?() ?? [:]
        }
    }
    let catalog = Catalog()
    var librarySnapshot: Snapshot?
    var offline = false
    var waveSource: NativeWaveSource?
    struct UI { let wave = NativeWave() }
    let ui = UI()
    var byId: [String: NativeTrack] = [:]
    var library: [NativeTrack] { Array(byId.values) }
    var liked: [NativeTrack] { [] }
    var reactions: [String: Int] = [:]
    func reaction(_ id: String) -> Int { reactions[id] ?? 0 }
    func react(id: String, value: Int, queueEntry: NativeQueueController.Entry?) {
        precondition(queueEntry?.trackId == id)
        reactions[id] = value
    }
    var primed: [String] = []
    func primeYandex(_ items: [[String: Any]], tapped: Bool, probe: Bool) {
        if tapped && !probe { primed += items.compactMap { $0["externalId"] as? String } }
    }
    func show(_ text: String) {}
}
final class NativeMixHost {
    #if !MORA_BASELINE
    var playClock = NativePlayClock()
    func playReceipt(for id: String, serial: UInt64? = nil) -> NativePlayClock.Receipt? {
        playClock.receipt(for: id, serial: serial)
    }
    var holdStart: String?
    var resumeStart: (() -> Void)?
    var advanceBeforeSkipFailure: String?
    #endif
    func cancelWaitingSkip() {}
    func skipPrepared(from current: String, to next: String, validity: NativePreparationTicket? = nil, completion: Reply) {
        precondition(snapshot["entryId"] as? String == current)
        #if !MORA_BASELINE
        if let advanced = advanceBeforeSkipFailure {
            advanceBeforeSkipFailure = nil
            snapshot["entryId"] = advanced
            snapshot["index"] = 1
            snapshot["count"] = 2
            snapshot["nextEntryId"] = nil
            completion(.failure(NativePreparationTimeout(mediaProgress: false)))
            return
        }
        #endif
        if emulateHost {
            guard let at = prepared.firstIndex(of: next) else { completion(.success([:])); return }
            snapshot["previousEntryId"] = at == 0 ? current : prepared[at - 1]
            prepared.removeFirst(at + 1)
            let index = (snapshot["index"] as? Int ?? 0) + at + 1
            snapshot["entryId"] = next
            snapshot["manualAdvance"] = true
            selections.append(next)
            snapshot["index"] = index
            snapshot["count"] = index + 1 + prepared.count
            snapshot["nextEntryId"] = prepared.first
        } else {
            snapshot = ["entryId": next, "active": true, "playing": true, "index": 1]
        }
        completion(.success(snapshot))
    }
    typealias Reply = (Result<[String: Any], Error>) -> Void
    static let shared = NativeMixHost()
    var active = true
    var canRemoteNext: (@MainActor (String) -> Bool)?
    var onRemoteNext: (@MainActor () async -> Bool)?
    var canRemotePrevious: (@MainActor (String) -> Bool?)?
    var onRemotePrevious: (@MainActor () async -> Bool)?
    var onRemoteRetry: (@MainActor () async -> Void)?
    var snapshot: [String: Any] = ["playing": true]
    var starts: [String] = []
    var selections: [String] = []
    var emulateHost = false
    var prepared: [String] = []
    var queueManifests: [[String: Any]] = []
    var control = 0
    var lastStartPosition: Double?
    var timedOut = false
    func begin(_ reply: Reply) { reply(.success(["id": "test"])) }
    func stop(_ reply: Reply) { reply(.success([:])) }
    var rejectSeek = false, seeks = [Double]()
    func command(_ action: String, time: Double? = nil, source: String, expectedEntry: String? = nil,
                 validity: NativePreparationTicket? = nil, completion: Reply) {
        if action == "seekto" {
            guard !rejectSeek, let time, time.isFinite,
                  expectedEntry == nil || snapshot["entryId"] as? String == expectedEntry else {
                completion(.failure(URLError(.cancelled)))
                return
            }
            seeks.append(time)
            snapshot["position"] = min(time, 17.0)
        }
        if emulateHost, let current = snapshot["entryId"] as? String {
            if action == "nexttrack", let next = prepared.first {
                skipPrepared(from: current, to: next, completion: completion)
                return
            }
            if action == "previoustrack" {
                // The renderer retains exactly one predecessor, including after a cold start.
                if (snapshot["position"] as? Double ?? 0) <= 3 {
                    guard let prior = snapshot.removeValue(forKey: "previousEntryId") as? String else {
                        completion(.failure(URLError(.fileDoesNotExist)))
                        return
                    }
                    prepared.insert(current, at: 0)
                    snapshot["entryId"] = prior
                    selections.append(prior)
                    snapshot["index"] = (snapshot["index"] as! Int) - 1
                    snapshot["nextEntryId"] = current
                }
                snapshot["position"] = 0.0
            }
        }
        if action == "pause" || action == "play" {
            control += 1
            snapshot["controlRevision"] = control
            snapshot["playing"] = action == "play"
            snapshot["canContinueWave"] = action == "play"
        }
        completion(.success(snapshot))
    }
    func settings(_ value: [String: Any], completion: Reply) { completion(.success([:])) }
    var measureLocalPCM = false
    var firstPCM: Double?
    var expectedAudio: Data?
    private var attachedFile: URL?
    var attachedRecording: String? { attachedFile?.lastPathComponent }
    // The test decoder accepts only the PCM16 mono probe written below. Drive the
    // shipping stereo renderer to its first non-silent block, without an audio device.
    private func renderProbe() throws {
        guard let file = attachedFile else { throw URLError(.cannotOpenFile) }
        let wav = try Data(contentsOf: file)
        guard wav.starts(with: "RIFF".utf8), wav.count >= 48 else { throw URLError(.cannotDecodeContentData) }
        if let expectedAudio { precondition(wav == expectedAudio, "A different saved recording was attached") }
        let frames = (wav.count - 44) / 2 * 48000 / NativeProbeWave.sampleRate
        var pcm = [Float](repeating: 0, count: frames * 2)
        for frame in 0..<frames {
            let at = 44 + 2 * (frame * NativeProbeWave.sampleRate / 48000)
            let value = Int16(bitPattern: UInt16(wav[at]) | (UInt16(wav[at + 1]) << 8))
            pcm[2 * frame] = Float(value) / 32768
            pcm[2 * frame + 1] = pcm[2 * frame]
        }
        let folder = file.deletingLastPathComponent()
        try pcm.withUnsafeBytes { Data($0) }.write(to: folder.appendingPathComponent("12.f32le"))
        let item: [String: Any] = ["file": 12, "totalFrames": frames, "gainDb": 0.0]
        let renderer = try NativeQueueRenderer(folder: folder, config: ["sampleRate": 48000.0, "tracks": [item]])
        let block = try renderer.render()
        guard block.left.withUnsafeBytes({ $0.bindMemory(to: Float.self).contains { abs($0) > 0.0001 } }) else { throw URLError(.cannotDecodeContentData) }
        firstPCM = ProcessInfo.processInfo.systemUptime
    }
    func sourceFromDownload(id: String, file: URL, completion: Reply) {
        precondition(FileManager.default.isReadableFile(atPath: file.path))
        attachedFile = file
        completion(.success(["key": 12]))
    }
    func prepareStart(id: String, item: [String: Any], config: [String: Any], networkTimeout: Double,
                      validity: NativePreparationTicket? = nil, completion: @escaping Reply) {
        guard validity?.cancelled != true else { completion(.failure(CancellationError())); return }
        #if !MORA_BASELINE
        if let holdStart, item["trackId"] as? String == holdStart {
            self.holdStart = nil
            // Recheck validity at commit, just as NativeMixHost.begin does after decoding.
            resumeStart = { [unowned self] in
                self.resumeStart = nil
                self.prepareStart(id: id, item: item, config: config, networkTimeout: networkTimeout,
                                  validity: validity, completion: completion)
            }
            return
        }
        #endif
        #if MORA_LOOPBACK
        if let source = item["source"] as? [String: Any], let mode = source["mediaFixture"] as? String {
            Task { @MainActor in
                let url = NativeServerApp.root.appendingPathComponent(UUID().uuidString)
                do {
                    try await LoopbackAudio.fetch(stall: mode == "stall", slowPreparation: mode == "delayed",
                                                  to: url, ticket: NativePreparationTicket())
                    var local = item
                    local["source"] = ["kind": "local", "file": 1] as [String: Any]
                    self.prepareStart(id: id, item: local, config: config, networkTimeout: networkTimeout, validity: validity, completion: completion)
                } catch { completion(.failure(error)) }
            }
            return
        }
        #endif
        if let source = item["source"] as? [String: Any], source["kind"] as? String == "yandex" {
            precondition(item["trackId"] as? String == "ya101")
            if !timedOut {
                timedOut = true
                completion(.failure(URLError(.timedOut)))
                return
            }
            precondition(source["substitutes"] == nil && source["quality"] as? String == "high" && networkTimeout > 10)
        }
        if measureLocalPCM, (item["source"] as? [String: Any])?["kind"] as? String == "local" {
            do { try renderProbe() } catch { completion(.failure(error)); return }
        }
        lastStartPosition = config["position"] as? Double
        starts.append(item["trackId"] as! String)
        if emulateHost {
            #if !MORA_BASELINE
            playClock.select(0, tracks: [item], sampleRate: 48000, restart: true)
            #endif
            selections.append(item["entryId"] as! String)
            active = true
            prepared = []
            let previous = snapshot["entryId"] as? String
            let playing = config["paused"] as? Bool != true
            snapshot = ["entryId": item["entryId"]!, "playing": playing, "active": true, "count": 1,
                        "canContinueWave": playing, "index": 0, "position": lastStartPosition ?? 0, "controlRevision": control]
            if trackHistory, let previous {
                snapshot["previousEntryId"] = previous
                snapshot["index"] = 1
                snapshot["count"] = 2
                completion(.success(snapshot))
                return
            }
        }
        completion(.success(["index": 0]))
    }
    var trackHistory = false
    var recordingRevisions: [Int] = []
    func prepareQueue(id: String, manifest: [String: Any], validity: NativePreparationTicket, completion: Reply) {
        precondition(!validity.cancelled)
        if emulateHost {
            prepared = (manifest["items"] as? [[String: Any]] ?? []).compactMap { $0["entryId"] as? String }
            snapshot["count"] = (snapshot["index"] as? Int ?? 0) + 1 + prepared.count
            snapshot["nextEntryId"] = prepared.first
        }
        queueManifests.append(manifest)
        recordingRevisions.append(manifest["recordingRevision"] as! Int)
        completion(.success([:]))
    }
}
enum NativeServer {
    struct RequestFailure: LocalizedError {
        var message = "provider unavailable"
        var status: Int? = nil
        var timedOut = false
        var providerCode: String? = nil
        var retryAfterSeconds: Int? = nil
        var errorDescription: String? { message }
    }
}
@MainActor enum NativeServerApp {
    static let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    static var fixture: ((String, [String: Any]) async throws -> [String: Any]?)?
    static var fail = false
    static var seed: String?
    static var failStart = false
    static var delayed = false
    static var allowRadio = false
    static var mix: [String: Any] = ["enabled": true, "style": "tight", "fallbackSeconds": 9, "crossfadeEnabled": false]
    static var rejectMix = false
    static func request(_ method: String, _ path: String, body: [String: Any]? = nil, timeout: Double = 30) async throws -> [String: Any] {
        if let fixture, let result = try await fixture(path, body ?? [:]) { return result }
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
            for i in items.indices { items[i]["source"] = ["kind": "fixture"] }
            if !NativeMixHost.shared.timedOut && !items.isEmpty {
                items[0]["source"] = ["kind": "yandex", "quality": "lossless", "substitutes": ["fixture"]]
            }
            if body?["offlineOnly"] as? Bool == true {
                for i in items.indices { items[i]["source"] = ["kind": "upload", "serverPath": "/data/fixture.wav"] }
            }
            return ["items": items]
        }
        if allowRadio && path.hasPrefix("/api/search/ytmusic") { return ["items": [["externalId": "video"]]] }
        if allowRadio && path == "/api/public/radio/video" { return ["items": [["libraryTrackId": "youtube"]]] }
        precondition(!path.contains("youtube") && !path.contains("ytmusic"))
        return [:]
    }
}

#if !MORA_BASELINE
@MainActor private func checkStationOwnership(_ scenario: String, _ queue: NativeQueueController) async throws -> Bool {
    let host = NativeMixHost.shared, provider = NativeServerApp.fixture!
    var feedback = 0, firstRequest = false, preview: [String: Any]?
    var liked = [String]()
    var endings = [String](), elapsed = [Int](), completed: [[String: Any]] = []
    let album = NativeQueueController.Context(type: "album", id: "original", label: "Fixture")
    NativeServerApp.fixture = { path, body in
        switch path {
        case "/api/providers/yandex/wave":
            if body["warmOnly"] as? Bool == true { preview = body }
            firstRequest = true
            if scenario == "account-pending" { try? await Task.sleep(nanoseconds: 80_000_000) }
            let items = (1...4).map { ["trackId": "item-\($0)", "yandexId": "\($0):1"] }
            return ["sessionId": "former", "batchId": "previous", "items": items]
        case "/api/providers/yandex/feedback":
            feedback += 1
            if let event = body["event"] as? [String: Any], let type = event["type"] as? String,
               type == "skip" || type == "trackFinished" {
                endings.append(type)
                elapsed.append(event["totalPlayedSeconds"] as? Int ?? -1)
            }
            if let event = body["event"] as? [String: Any], event["type"] as? String == "like",
               let id = event["trackId"] as? String { liked.append(id) }
            return [:]
        case "/api/plays": return ["id": 42]
        case "/api/plays/42":
            completed.append(body)
            return [:]
        case "/api/mobile/native-sources":
            if let rows = body["entries"] as? [[String: Any]], rows.first?["trackId"] as? String == "unavailable" {
                host.resumeStart?()
                return ["items": []]
            }
        default: break
        }
        return try await provider(path, body)
    }
    func wait(_ predicate: () -> Bool) async throws -> Bool {
        for _ in 0..<200 {
            if predicate() { return true }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        return predicate()
    }
    if scenario.hasPrefix("feedback-") {
        try await queue.startWave(source: "yandex", offline: false)
        guard try await wait({ host.prepared.count == 3 && feedback >= 2 }),
              let current = queue.currentEntry, let target = host.prepared.first else { return false }
        let manual = scenario != "feedback-natural" && scenario != "feedback-promote"
        switch scenario {
        case "feedback-clock", "feedback-long", "feedback-replay":
            let rows = [["entryId": current.entryId], ["entryId": target]]
            func mark(_ frame: Int64, _ seconds: Double, index: Int = 0) -> NativeMixMark {
                NativeMixMark(frame: frame, index: index, position: seconds)
            }
            func present(_ from: Int64, _ to: Int64, _ marks: [NativeMixMark]) {
                host.playClock.advance(from: from, to: to, marks: marks,
                    at: marks.lastIndex(where: { $0.frame <= to })!, tracks: rows, sampleRate: 48000)
            }
            // Half a second of output, a one-second decoder stall, more queued but not presented.
            let first = [mark(0, 0), mark(24000, 0.75), mark(72000, 0.75), mark(96000, 1.5)]
            present(0, 12000, first)
            present(12000, 12000, first)
            present(12000, 72000, first)
            try await queue.command("seekto", seekTime: 11)
            host.playClock.select(0, tracks: rows, sampleRate: 48000)
            let end: Int64 = scenario == "feedback-long" ? 1_476_000 : 36_000
            present(0, end, [mark(0, 11), mark(end, 11 + Double(end) / 48000)])
            if scenario == "feedback-replay" {
                // The next play reused an entry ID before the finish callback.
                host.playClock.select(0, tracks: rows, sampleRate: 48000, restart: true)
                present(0, 48000, [mark(0, 0), mark(48000, 1)])
            }
            host.playClock.select(1, tracks: rows, sampleRate: 48000)
            try await queue.command("nexttrack")
        case "feedback-promote":
            let marks = [
                NativeMixMark(frame: 0, index: 0, position: 37),
                NativeMixMark(frame: 48000, index: 0, position: 38),
                NativeMixMark(frame: 48000, index: 1, position: 2),
                NativeMixMark(frame: 96000, index: 1, position: 3),
            ]
            host.playClock.advance(from: 0, to: 60000, marks: marks, at: 2,
                tracks: [["entryId": current.entryId], ["entryId": target]], sampleRate: 48000)
            guard host.playReceipt(for: target)?.frames == 12000 else { return false }
            host.snapshot["index"] = 1
            host.snapshot["entryId"] = target
            host.snapshot["manualAdvance"] = nil
            queue.syncFromHost(host.snapshot)
        case "feedback-idle":
            try await queue.command("pause")
            try await Task.sleep(nanoseconds: 405_000_000)
            try await queue.command("play")
            try await queue.command("nexttrack")
        case "feedback-natural":
            host.snapshot["index"] = 1
            host.snapshot["entryId"] = target
            host.snapshot["manualAdvance"] = nil
            queue.syncFromHost(host.snapshot)
        case "feedback-publish":
            // A native publication can reach the MainActor before the command reply.
            host.skipPrepared(from: current.entryId, to: target) { _ in }
            queue.syncFromHost(host.snapshot)
        default:
            try await queue.command("nexttrack")
        }
        queue.syncFromHost(host.snapshot)
        guard try await wait({ !endings.isEmpty && !completed.isEmpty }) else { return false }
        let logged = completed.first?["endReason"] as? String
        let played = completed.first?["playedMs"] as? Int
        print("events=\(endings) logged=\(logged ?? "-") ms=\(played ?? -1) seconds=\(elapsed)")
        let expectedMs = ["feedback-clock": 1250, "feedback-long": 31250,
                          "feedback-replay": 1250, "feedback-promote": 1000][scenario] ?? 0
        guard played == expectedMs, elapsed == [expectedMs / 1000] else { return false }
        return endings == [manual ? "skip":"trackFinished"] && completed.count == 1 &&
            logged == (manual ? "skip":"transition") && queue.currentEntry?.entryId == target
    }
    if scenario == "bulk-feedback" {
        try await queue.startWave(source: "yandex", offline: false)
        guard try await wait({ host.prepared.count == 3 && feedback >= 2 }) else { return false }
        queue.sendYandexLikeFeedback(["item-1", "item-3", "missing", "item-3", "item-1"])
        guard try await wait({ liked.count == 2 }) else { return false }
        let before = feedback
        queue.sendYandexLikeFeedback(["item-2"])
        queue.yandexAccountChanged(linked: true)
        queue.sendYandexLikeFeedback(["item-4"])
        try await Task.sleep(nanoseconds: 35_000_000)
        return liked.sorted() == ["1:1","3:1"] && feedback == before && host.starts == ["item-1"]
    }
    if scenario == "account-relink" || scenario == "account-disconnect" {
        try await queue.startWave(source: "yandex", offline: false)
        guard try await wait({ host.prepared.count == 3 && feedback >= 2 }),
              let current = queue.currentEntry else { return false }
        let ids = queue.entries.map(\.entryId), initialFeedback = feedback
        let linked = scenario == "account-relink"
        host.snapshot["position"] = 19.5
        queue.sendYandexReactionFeedback(trackId: current.trackId, value: 1)
        queue.yandexAccountChanged(linked: linked)
        queue.sendYandexReactionFeedback(trackId: current.trackId, value: -1, entry: current)
        try await Task.sleep(nanoseconds: 20_000_000)
        let defaults = UserDefaults.standard
        let forgotten = ["Session", "Batch", "Queue"].allSatisfy { defaults.object(forKey: "mora.yandexWave\($0).v1") == nil }
        let stable = host.starts == ["item-1"] && queue.entries.map(\.entryId) == ids &&
            host.snapshot["position"] as? Double == 19.5 && host.snapshot["playing"] as? Bool == true &&
            host.prepared.count == 3 && queue.currentEntry?.entryId == current.entryId
        print("priorCursorRemoved=\(forgotten) playbackStable=\(stable) lateFeedback=\(feedback-initialFeedback)")
        guard stable, feedback == initialFeedback, forgotten, (queue.waveSource == "yandex") == linked else { return false }
        try await queue.play(trackIds: ["album-a"], at: 0, context: album)
        if linked { _ = await queue.previewYandexStart() }
        try await Task.sleep(nanoseconds: 20_000_000)
        guard feedback == initialFeedback else { return false }
        return !linked || (preview?["fresh"] as? Bool == true && preview?["session"] == nil &&
                          preview?["batchId"] == nil && (preview?["queue"] as? [String])?.isEmpty == true)
    }
    try await queue.play(trackIds: ["album-a", "album-b"], at: 0, context: album)
    let initial = queue.entries
    if scenario == "history-failure" || scenario == "history-insert" {
        let reject = scenario == "history-failure"
        do {
            try await queue.playRecentTrack(reject ? "unavailable" : "recent")
            if reject { return false }
        } catch { if !reject { return false } }
        print("audible=\(host.starts) selected=\(queue.currentEntry?.trackId ?? "nil")")
        return reject ? queue.entries == initial && queue.index == 0 && host.starts == ["album-a"] :
            queue.entries.map(\.trackId) == ["album-a", "recent", "album-b"] && queue.index == 1 && host.starts == ["album-a", "recent"]
    }
    if scenario == "account-unrelated" {
        host.holdStart = "album-c"
        let local = Task { @MainActor in try await queue.play(trackIds: ["album-c"], at: 0, context: album) }
        guard try await wait({ host.resumeStart != nil }) else { return false }
        queue.yandexAccountChanged(linked: true)
        host.resumeStart?()
        try await local.value
        return host.starts == ["album-a", "album-c"] && queue.currentEntry?.trackId == "album-c"
    }
    if scenario == "station-overlap" { host.holdStart = "item-1" }
    let pending = Task { @MainActor in try await queue.startWave(source: "yandex", offline: false) }
    if scenario == "account-pending" {
        guard try await wait({ firstRequest }) else { return false }
        queue.yandexAccountChanged(linked: true)
    } else {
        guard try await wait({ host.resumeStart != nil }) else { return false }
        do { try await queue.play(trackIds: ["unavailable"], at: 0, context: album); return false }
        catch { guard (error as NSError).code == 5 else { return false } }
    }
    try await pending.value
    print("audible=\(host.starts) station=\(queue.waveSource ?? "none") loading=\(queue.waveLoading)")
    return !queue.waveLoading && !queue.isWave && queue.entries == initial && queue.index == 0 &&
        queue.context == album && host.starts == ["album-a"] && feedback == 0
}

@MainActor private func checkCatalogSelection(_ scenario: String, _ q: NativeQueueController) async throws -> Bool {
    let host = NativeMixHost.shared, provider = NativeServerApp.fixture!
    let context = NativeQueueController.Context(type: "search", id: "source", label: "Test")
    let radio = NativeQueueController.Context(type: "online-radio", id: "video", label: "Radio")
    var held: CheckedContinuation<Void,Never>?
    var cancelled = false, refreshes = 0, refills = 0
    var lookedUp: [String] = []
    NativeServerApp.fixture = { path, body in
        if path == "/api/wave/next" || path.hasPrefix("/api/public/radio/") || path.hasPrefix("/api/search/ytmusic") {
            refills += 1
            return ["picks": [["id": "wrong-source"]], "items": []]
        }
        return try await provider(path, body)
    }
    @MainActor func play(_ ids: [String], replacing: NativeQueueController.Entry? = nil) async throws {
        try await q.playCatalogQueue(ids.map { ["id": $0] }, defaultProvider: "yandex",
                                     context: scenario == "catalog-radio" ? radio : context, replacing: replacing,
                                     refresh: { refreshes += 1 }) { row, source, first in
            guard let id = row["id"] as? String, source == "yandex", first == (id == ids.first) else { throw URLError(.badURL) }
            lookedUp.append(id)
            if id == "slow" {
                // Deliberately ignore cancellation and return a usable ID late.
                await withCheckedContinuation { held = $0 }
                cancelled = Task.isCancelled
            }
            if id == "missing" { throw URLError(.fileDoesNotExist) }
            return id
        }
    }
    func wait(_ condition: () -> Bool) async throws -> Bool {
        for _ in 0..<200 where !condition() { try await Task.sleep(nanoseconds: 5_000_000) }
        return condition()
    }
    try await q.play(trackIds: ["playing"], at: 0, context: context)
    let original = q.currentEntry
    let ordered = scenario == "catalog-order" || scenario == "catalog-radio"
    let tail = scenario.hasPrefix("catalog-tail")
    let retune = scenario == "catalog-retune"
    let ids = ordered ? ["head", "slow", "b", "missing", "c", "d", "e", "f"] : tail ? ["shared", "slow", "third"] : ["slow"]
    let pending = Task { @MainActor in try await play(ids, replacing: retune ? original : nil) }
    guard try await wait({ held != nil }), let held else { return false }
    var expected = ["playing"]
    switch scenario {
    case "catalog-download":
        expected = ["saved-b", "saved-a"]
        try await q.play(trackIds: expected, at: 0, context: .init(type: "library", id: "downloads", label: "Offline"))
    case "catalog-link", "catalog-tail-linked":
        if tail { expected = ["shared"] }
        q.yandexAccountChanged(linked: true)
    case "catalog-pause", "catalog-retune":
        try await q.command("pause")
        if retune { expected = ["slow"] }
    case "catalog-tail":
        expected = ["shared", "replacement"]
        try await q.play(trackIds: expected, at: 0, context: context)
    case "catalog-cancel":
        pending.cancel()
    case "catalog-newer":
        expected = ["new"]
        try await play(expected)
    default:
        expected = ids.filter { $0 != "missing" }
        guard q.entries.map(\.trackId) == ["head"], refreshes == 0, refills == 0 else { held.resume(); return false }
    }
    held.resume()
    try await pending.value
    guard try await wait({ ordered ? q.entries.count == expected.count : (retune || cancelled) }) else { return false }
    try await Task.sleep(nanoseconds: 10_000_000)
    print("cancelled=\(cancelled) lookups=\(lookedUp) batches=\(refreshes) refills=\(refills)")
    if ordered {
        guard refreshes == 3, refills == 0, lookedUp == ids, (q.waveSource == "online") == (scenario == "catalog-radio") else { return false }
    } else if !retune {
        guard cancelled, refreshes == 0, !lookedUp.contains("third"), !host.starts.contains("slow") else { return false }
    }
    return q.entries.map(\.trackId) == expected && host.starts.last == expected.first &&
        host.snapshot["playing"] as? Bool == (!retune && scenario != "catalog-pause")
}

@MainActor private func checkArtistSelection(_ scenario: String, _ q: NativeQueueController) async throws -> Bool {
    let host = NativeMixHost.shared, transport = NativeServerApp.fixture!
    let album = NativeQueueController.Context(type: "album", id: "original", label: "Album")
    var feedback: [String] = []
    var resolverCalls = 0, legacyCalls = 0, waves = 0
    var held: CheckedContinuation<Void,Never>?
    var lastSeed: String?
    NativeShellStore.Catalog.resolver = {
        resolverCalls += 1
        if scenario == "artist-lookup-401" { throw NativeServer.RequestFailure(status: 401) }
        if scenario == "artist-lookup-429" { throw NativeServer.RequestFailure(status: 429) }
        if scenario == "artist-lookup-empty" { return ["artists": []] }
        if scenario == "artist-superseded" { await withCheckedContinuation { held = $0 } }
        return ["artists": [["id": "42"]]]
    }
    NativeServerApp.fixture = { path, body in
        if path.hasPrefix("/api/catalog/yandex/search") {
            legacyCalls += 1
            return ["artists": [["id": "99"]]]
        }
        switch path {
        case "/api/providers/yandex/wave":
            waves += 1
            lastSeed = body["seed"] as? String
            if scenario == "artist-auth" { throw NativeServer.RequestFailure(status: 401) }
            if scenario == "artist-rate" { throw NativeServer.RequestFailure(status: 429, retryAfterSeconds: 40) }
            if scenario == "artist-service" { throw NativeServer.RequestFailure(status: 503) }
            if scenario == "artist-network" { throw URLError(.networkConnectionLost) }
            if scenario == "artist-empty" { return ["items": []] }
            let rows = (1...4).map { ["trackId": "artist-\($0)", "yandexId": "\($0):4"] }
            return ["sessionId": "artist-session", "batchId": "artist-batch", "items": rows]
        case "/api/providers/yandex/feedback":
            if let event = body["event"] as? [String: Any], let type = event["type"] as? String { feedback.append(type) }
            return [:]
        case "/api/mobile/native-sources":
            let rows = body["entries"] as? [[String:Any]]
            if scenario == "artist-prepare", rows?.first?["trackId"] as? String == "artist-1" {
                throw NativeServer.RequestFailure(status: 403)
            }
        default: break
        }
        return try await transport(path, body)
    }
    func wait(_ condition: () -> Bool) async throws -> Bool {
        for _ in 0..<200 where !condition() { try await Task.sleep(nanoseconds: 5_000_000) }
        return condition()
    }
    try await q.play(trackIds: ["old"], at: 0, context: album)
    let before = q.currentEntry, defaults = UserDefaults.standard
    let cursor = "mora.yandexWaveQueue.v1"
    let pending = scenario == "artist-success" || scenario == "artist-interrupt"
    if pending { host.holdStart = "artist-1" }
    let play = Task { @MainActor in try await q.startArtistRadio(artist: "Fixture", source: "yandex", tracks: []) }
    var premature = false
    if pending {
        guard try await wait({ host.resumeStart != nil }) else { return false }
        premature = !feedback.isEmpty || defaults.stringArray(forKey: cursor) != nil
        if scenario == "artist-interrupt" { try await q.play(trackIds: ["new"], at: 0, context: album) }
        host.resumeStart?()
    }
    if scenario == "artist-superseded" {
        guard try await wait({ held != nil }) else { return false }
        try await q.play(trackIds: ["new"], at: 0, context: album)
        held?.resume()
    }
    var failed = false, status: Int?
    do { try await play.value } catch {
        failed = true
        status = (error as? NativeServer.RequestFailure)?.status
    }
    try await Task.sleep(nanoseconds: 30_000_000)
    print("native=\(resolverCalls) legacy=\(legacyCalls) waves=\(waves) early=\(premature) feedback=\(feedback) status=\(status ?? 0) starts=\(host.starts)")
    guard resolverCalls == 1, legacyCalls == 0, !premature, !q.waveLoading else { return false }
    if scenario == "artist-success" {
        return !failed && waves == 1 && lastSeed == "artist:42" && host.starts == ["old", "artist-1"] &&
            q.waveBasis?.seed == lastSeed && defaults.stringArray(forKey: cursor)?.first == "1:4" &&
            feedback.filter { $0 == "radioStarted" }.count == 1
    }
    if scenario == "artist-network" {
        return !failed && waves == 1 && q.waveSource == "yandex" && q.currentEntry?.trackId.hasPrefix("saved-") == true
    }
    guard feedback.isEmpty, defaults.stringArray(forKey: cursor) == nil, q.context == album else { return false }
    if scenario == "artist-interrupt" || scenario == "artist-superseded" {
        return !failed && host.starts == ["old", "new"] && waves == (pending ? 1 : 0)
    }
    let expected = ["artist-auth": 401, "artist-rate": 429, "artist-service": 503, "artist-prepare": 403,
                    "artist-lookup-401": 401, "artist-lookup-429": 429]
    return failed && status == expected[scenario] && waves == (scenario.hasPrefix("artist-lookup-") ? 0 : 1) &&
        q.currentEntry == before && host.starts == ["old"] && host.snapshot["playing"] as? Bool == true
}

@MainActor private func checkTrackRadio(_ scenario: String, _ q: NativeQueueController) async throws -> Bool {
    let host = NativeMixHost.shared, store = NativeShellStore.shared!, transport = NativeServerApp.fixture!
    var seeds: [String] = [], feedback: [String] = []
    var lookups = 0, unrelated = 0
    NativeServerApp.fixture = { path, body in
        if path.hasPrefix("/api/catalog/yandex/search") {
            lookups += 1
            return ["artists": [["id": "45"]]]
        }
        if path.hasPrefix("/api/search/") || path.hasPrefix("/api/public/") || path == "/api/wave/next" { unrelated += 1 }
        if path == "/api/providers/yandex/wave" {
            let seed = body["seed"] as? String ?? "none"
            seeds.append(seed)
            let rows = (1...4).map { ["trackId": "\(seeds.count)-\($0)", "yandexId": "\($0):4"] }
            if scenario == "track-foreign-session" && seeds.count > 1 { return ["items": rows] }
            return ["sessionId": "first", "items": rows]
        }
        if path == "/api/providers/yandex/feedback", let event = body["event"] as? [String: Any],
           let type = event["type"] as? String, ["radioStarted","trackStarted"].contains(type) {
            feedback.append(type)
            return [:]
        }
        return try await transport(path, body)
    }
    if scenario == "track-foreign-session" {
        try await q.startWave(source: "yandex", offline: false)
        for _ in 0..<200 where feedback.count < 2 { try await Task.sleep(nanoseconds: 5_000_000) }
        guard feedback.count == 2 else { return false }
        feedback.removeAll()
    }
    store.offline = scenario == "track-offline"
    var refused = false
    do {
        if scenario == "artist-legacy" { try await q.startArtistRadio(artist: "Example", source: "yandex", tracks: []) }
        else { try await q.startYandexTrackWave(scenario == "track-malformed" ? "123:1/2" : "123:9", title: "Test") }
    } catch { refused = true }
    try await Task.sleep(nanoseconds: 30_000_000)
    print("lookups=\(lookups) unrelated=\(unrelated) waves=\(seeds.count) starts=\(host.starts) feedback=\(feedback)")
    guard unrelated == 0, lookups == (scenario == "artist-legacy" ? 1 : 0) else { return false }
    if scenario == "track-offline" || scenario == "track-malformed" {
        return refused && seeds.isEmpty && host.starts.isEmpty && feedback.isEmpty
    }
    guard !refused, q.waveSource == "yandex", q.waveBasis?.seed == seeds.last else { return false }
    if scenario == "track-foreign-session" {
        return host.starts == ["1-1", "2-1"] && feedback.isEmpty && q.entries.allSatisfy { $0.yandexSessionId == nil }
    }
    return seeds == [scenario == "artist-legacy" ? "artist:45" : "track:123"] &&
        host.starts == ["1-1"] && feedback.count == 2 && Set(feedback) == ["radioStarted","trackStarted"]
}

@MainActor private func checkSmartPrefetch(_ scenario: String, _ q: NativeQueueController) async throws -> Bool {
    let store = NativeShellStore.shared!, manager = NativeDownloadManager.shared, transport = NativeServerApp.fixture!
    let album = NativeQueueController.Context(type: "album", id: "old", label: "Test")
    var held: CheckedContinuation<Void,Never>?
    var settings = 0, waves = 0, cancelled = false
    let failed = scenario == "smart-failed" || scenario == "smart-empty"
    NativeServerApp.fixture = { path, body in
        if path == "/api/settings" {
            settings += 1
            let number = settings
            if number == 1 {
                if scenario == "smart-failed" { throw URLError(.timedOut) }
                if scenario == "smart-empty" { return [:] }
                if scenario != "smart-rehit" {
                    await withCheckedContinuation { held = $0 }
                    cancelled = Task.isCancelled
                }
            }
            return ["downloads": ["keepWave": number == 1 && scenario != "smart-rehit" ? 7 : 2]]
        }
        if path == "/api/providers/yandex/wave" {
            waves += 1
            let ids = scenario == "smart-joined" ? (waves == 1 ? ["a"] : ["b","c","d"]) : ["a","b","c","d"]
            return ["items": ids.map { ["trackId": $0] }]
        }
        return try await transport(path, body)
    }
    func wait(_ condition: () -> Bool) async throws -> Bool {
        for _ in 0..<200 where !condition() { try await Task.sleep(nanoseconds: 5_000_000) }
        return condition()
    }
    if scenario == "smart-joined" || scenario == "smart-update" { try await q.startWave(source: "yandex", offline: false) }
    else { try await q.play(trackIds: ["before"], at: 0, context: album) }
    guard try await wait({ settings > 0 }) else { return false }
    if !failed && scenario != "smart-rehit" { guard try await wait({ held != nil }) else { return false } }
    switch scenario {
    case "smart-joined": guard try await wait({ q.entries.count == 4 }) else { held?.resume(); return false }
    case "smart-update": manager.applySettings(["keepWave": 1])
    case "smart-offline":
        store.offline = true
        q.handleNetworkChange(offline: true)
    default:
        if failed || scenario == "smart-rehit" { try await Task.sleep(nanoseconds: 20_000_000) }
        try await q.startWave(source: "yandex", offline: false)
        if scenario == "smart-replace" { _ = try await wait({ manager.applied.contains(2) }) }
    }
    held?.resume()
    try await Task.sleep(nanoseconds: 55_000_000)
    print("settings=\(settings) waves=\(waves) applied=\(manager.applied) cancelled=\(cancelled) targets=\(manager.smartTargets)")
    let selections = manager.smartTargets.filter { !$0.isEmpty }
    switch scenario {
    case "smart-joined": return settings == 1 && manager.applied == [7] && selections == [["b","c","d"]]
    case "smart-update": return settings == 1 && manager.applied == [1] && selections == [["b"]]
    case "smart-offline": return manager.applied.isEmpty && manager.smartTargets.isEmpty
    case "smart-rehit": return settings == 1 && manager.applied == [2] && selections == [["b","c"]]
    default:
        return settings == 2 && manager.applied == [2] && selections == [["b","c"]] &&
            (scenario != "smart-replace" || cancelled)
    }
}

@MainActor private func checkRecordingSelection(_ scenario: String, _ queue: NativeQueueController) async throws -> Bool {
    let manager = NativeDownloadManager.shared, host = NativeMixHost.shared, store = NativeShellStore.shared!
    let provider = NativeServerApp.fixture!
    let identity = "saved-a", asset = "saved-b"
    let context = NativeQueueController.Context(type: "liked", id: "liked", label: "Test")
    let online = scenario == "bound-direct"
    let ready = ["bound-current", "bound-manifest"].contains(scenario)
    let orphan = scenario == "bound-orphan"
    let original = orphan || scenario == "bound-same"
    let changed = scenario == "bound-changed"
    manager.install(ready ? [identity, asset] : [identity])
    var info = ["id": identity, "provider": "yandex"]
    if !original && !changed { info["binding"] = asset }
    store.byId[identity] = orphan ? nil : NativeTrack(info)
    var offered = [String]()
    NativeServerApp.fixture = { path, body in
        guard path == "/api/mobile/native-sources", let rows = body["entries"] as? [[String: Any]],
              var row = rows.first, row["trackId"] as? String == identity else { return try await provider(path, body) }
        offered = body["nativeFiles"] as? [String] ?? []
        if scenario == "bound-foreign" {
            row["recordingId"] = "wrong"
            row["source"] = ["kind": "fixture"]
        } else if changed {
            store.byId[identity] = NativeTrack(["id": identity, "binding": asset])
            row["source"] = ["kind": "upload", "trackId": identity]
        } else if scenario == "bound-old" {
            row["source"] = ["kind": "upload", "trackId": identity]
        } else if ready && offered.contains(asset) && scenario == "bound-manifest" {
            row["source"] = ["kind": "upload", "trackId": asset]
        } else if online && body["offlineOnly"] as? Bool == false {
            row["source"] = ["kind": "fixture"]
        } else if scenario == "bound-current" || orphan {
            throw URLError(.timedOut)
        } else {
            return ["items": []]
        }
        return ["items": [row]]
    }
    host.measureLocalPCM = true
    var failed = false
    do {
        if scenario == "bound-wave" { try await queue.startWave(source: "yandex", offline: true) }
        else { try await queue.play(trackIds: [identity], at: 0, context: context) }
    } catch { failed = true }
    print("offered=\(offered) starts=\(host.starts) file=\(host.attachedRecording ?? "-")")
    if ready || original {
        return !failed && host.starts == [identity] && host.firstPCM != nil &&
            host.attachedRecording == (ready ? "fixture.wav" : "other.wav") && offered == [ready ? asset : identity]
    }
    if online { return !failed && host.starts == [identity] && host.firstPCM == nil && offered.isEmpty }
    return host.starts.isEmpty && host.firstPCM == nil && queue.currentEntry == nil
}

@MainActor private func checkLocalCatalog(_ scenario: String, _ queue: NativeQueueController) async throws -> Bool {
    let provider = NativeServerApp.fixture!
    let manager = NativeDownloadManager.shared, store = NativeShellStore.shared!, host = NativeMixHost.shared
    let context = NativeQueueController.Context(type: scenario == "local-album" ? "album" : "search", id: nil, label: "Test")
    try await queue.play(trackIds: ["start"], at: 0, context: context)
    let anchor = queue.currentEntry
    let id = "saved-b", key = "123", index = ["local-index", "local-mismatch", "local-pinned"].contains(scenario)
    let damaged = scenario == "local-damaged", retune = scenario == "local-retune"
    let remote = retune || ["local-remote", "local-expired", "local-binding"].contains(scenario)
    var requested = 0, delayedManifest = 0
    var item = ["provider": "yandex", "externalId": key]
    if scenario != "local-index" { item["libraryTrackId"] = scenario == "local-mismatch" ? "saved-a" : id }
    if index { store.librarySnapshot = .init(remoteIndex: ["yandex:" + key: id],
                                              offlinePaths: scenario == "local-pinned" ? [id: "/data/fixture.wav"] : [:]) }
    if scenario == "local-binding" { store.byId[id] = NativeTrack(["id": id, "provider": "yandex", "binding": "other"]) }
    if scenario == "local-orphan" { store.byId[id] = nil; store.offline = true }
    if scenario == "local-remote" || scenario == "local-pinned" { manager.install([]) }
    if scenario == "local-expired" { manager.unreadable.insert(id) }
    if damaged { try Data("invalid".utf8).write(to: NativeServerApp.root.appendingPathComponent("fixture.wav")) }
    NativeServerApp.fixture = { path, body in
        if path == "/api/mobile/native-sources", let rows = body["entries"] as? [[String: Any]],
           rows.first?["trackId"] as? String == id, host.firstPCM == nil {
            delayedManifest += 1
            try await Task.sleep(nanoseconds: 220_000_000)
        }
        return try await provider(path, body)
    }
    var failed = false
    host.measureLocalPCM = true
    do {
        try await queue.playCatalogQueue([item], defaultProvider: "yandex", context: context, replacing: retune ? anchor : nil) { _, _, _ in
            requested += 1
            return "prepared-online"
        }
    } catch { failed = true }
    print("preparations=\(requested) blocked=\(delayedManifest) pcm=\(host.firstPCM != nil) starts=\(host.starts)")
    if remote { return !failed && requested == 1 && host.starts == ["start", "prepared-online"] && host.firstPCM == nil }
    guard requested == 0, delayedManifest == 0 else { return false }
    if damaged { return failed && host.firstPCM == nil && queue.currentEntry == anchor }
    return !failed && host.firstPCM != nil && host.attachedRecording == "fixture.wav" &&
        host.starts == ["start", id] && queue.currentEntry?.trackId == id && queue.context == context
}

@MainActor private func checkScopedSeek(_ scenario: String, _ queue: NativeQueueController) async throws -> Bool {
    let host = NativeMixHost.shared, provider = NativeServerApp.fixture!
    var positions = [Double]()
    NativeServerApp.fixture = { path, body in
        if path == "/api/queue", let position = body["position"] as? Double { positions.append(position) }
        return try await provider(path, body)
    }
    let context = NativeQueueController.Context(type: "library", id: nil, label: "Test")
    try await queue.play(trackIds: ["same", "same"], at: 0, context: context)
    try await Task.sleep(nanoseconds: 35_000_000)
    positions.removeAll()
    let entry = queue.entries[0].entryId, other = queue.entries[1].entryId
    let active = !scenario.hasPrefix("seek-restored")
    let stale = scenario.hasSuffix("stale")
    host.active = active
    if scenario == "seek-advanced" { host.snapshot["entryId"] = other }
    host.rejectSeek = scenario == "seek-rejected"
    let seconds = scenario == "seek-invalid" ? Double.infinity : 41.0
    var rejected = false
    do {
        try await queue.command(scenario == "seek-alias" ? "seek" : "seekto",
                                seekTime: seconds, expectedEntry: stale ? other : entry)
    } catch { rejected = true }
    try await Task.sleep(nanoseconds: 30_000_000)
    print("rejected=\(rejected) stored=\(positions) commands=\(host.seeks)")
    guard queue.currentEntry?.entryId == entry else { return false }
    if stale || scenario == "seek-advanced" || scenario == "seek-invalid" || host.rejectSeek {
        return rejected && positions.isEmpty && host.seeks.isEmpty
    }
    if !active { return !rejected && positions == [41] && host.seeks.isEmpty }
    // The host clamped the requested time to decoded PCM.
    return !rejected && positions == [17] && host.seeks == [41]
}

@MainActor private func checkAPIFailure(_ scenario: String, _ queue: NativeQueueController) async throws -> Bool {
    let host = NativeMixHost.shared, store = NativeShellStore.shared!
    let refill = scenario.hasPrefix("api-refill")
    let status = ["api-auth": 401, "api-denied": 403, "api-limited": 429, "api-service": 503,
                  "api-refill": 429, "api-refill-auth": 401][scenario]
    let expected = NativeServer.RequestFailure(message: "fixture-\(status ?? 0)", status: status,
        providerCode: status == 429 ? "rate_limit" : (status == 401 ? "auth" : "service"), retryAfterSeconds: status == 429 ? 60 : nil)
    let provider = NativeServerApp.fixture!
    var calls = 0
    if refill {
        try await queue.startWave(source: "yandex", offline: false)
        for _ in 0..<100 where host.prepared.count != 3 { try await Task.sleep(nanoseconds: 10_000_000) }
        guard host.prepared.count == 3 else { return false }
    } else {
        try await queue.play(trackIds: ["playing"], at: 0, context: .init(type: "album", id: "test", label: "Playing"))
    }
    let anchor = queue.currentEntry, priorContext = queue.context
    NativeServerApp.fixture = { path, body in
        if path == "/api/providers/yandex/wave" {
            calls += 1
            if status == nil { return ["items": []] }
            throw expected
        }
        return try await provider(path, body)
    }
    if refill {
        for entry in queue.entries.dropFirst() { try await queue.editQueue(action: "remove", entryId: entry.entryId) }
    }
    var errors = 0
    for _ in 0..<(refill ? 3 : 1) {
        do {
            if refill { try await queue.command("nexttrack") }
            else { try await queue.startWave(source: "yandex", offline: false) }
        } catch let error as NativeServer.RequestFailure {
            if status == error.status && error.message == expected.message { errors += 1 }
        } catch where status == nil && (error as NSError).code == 1 { errors += 1 }
    }
    print("API calls=\(calls) errors=\(errors) starts=\(host.starts) retained=\(queue.currentEntry == anchor)")
    guard calls == 1, errors == (refill ? 3 : 1), queue.currentEntry == anchor, queue.context == priorContext,
          host.starts.count == 1, MoraPlaybackJournal.fallbacks.isEmpty else { return false }
    guard refill else { return queue.waveSource == nil }
    // An actual path loss still authorizes the saved queue during API backoff.
    store.offline = true
    queue.handleNetworkChange(offline: true)
    for _ in 0..<100 where queue.entries.count == 1 { try await Task.sleep(nanoseconds: 10_000_000) }
    return queue.currentEntry == anchor && queue.entries.count > 1 && queue.entries[1].trackId.hasPrefix("saved-")
}
#endif

// Isolate each case in a fresh process. The real queue, download list, timers and
// source handoff run here. The host, embedded server and providers are fakes.
@MainActor func runScenario(_ scenario: String, _ queue: NativeQueueController) async throws -> Bool {
    let store = NativeShellStore.shared!, host = NativeMixHost.shared
    let downloads = NativeDownloadManager.shared
    let context = NativeQueueController.Context(type: "library", id: "downloads", label: "Загрузки")
    let ids = ["saved-a", "saved-b"]
    let orphan = scenario == "edge" || scenario == "restore"
    var waves = 0, remoteLookups = 0, cancelled = false, beganManifest = false
    var failRefill = false, delayRefill = false, manifestTimeouts = 0
    host.emulateHost = true
    if !["empty", "no-next", "artist", "station-failure"].contains(scenario) { downloads.install(ids) }
    if scenario == "restore" { downloads.install(["removed"] + ids); downloads.unreadable = ["removed"] }
    if !orphan && !["empty", "downloads", "no-next", "artist", "station-failure"].contains(scenario) {
        for id in ids {
            store.byId[id] = NativeTrack(["id": id, "title": id, "provider": "yandex", "offline": true])
        }
    }
    func wait(_ condition: () -> Bool, seconds: Double = 1) async throws {
        let until = ProcessInfo.processInfo.systemUptime + seconds
        while !condition() && ProcessInfo.processInfo.systemUptime < until {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }
    NativeServerApp.fixture = { path, body in
        if (path == "/api/queue" || path == "/api/queue?native=1"), body.isEmpty {
            return ["items": ["removed"].map { ["entryId": $0, "trackId": $0] } +
                        ids.map { ["entryId": "q-" + $0, "trackId": $0] },
                    "index": 2, "position": 11.25, "context": ["type": "library", "id": "downloads", "label": "Загрузки"]]
        }
        if scenario == "artist" && path.hasPrefix("/api/search/") { return ["items": []] }
        if path == "/api/wave/next" {
            waves += 1
            if scenario == "station-failure" { throw URLError(.networkConnectionLost) }
            if waves > 1 { throw URLError(.networkConnectionLost) }
            return ["picks": [["id": "only"]]]
        }
        if path == "/api/providers/yandex/wave" {
            waves += 1
            if scenario == "filtered-recovery" {
                if waves == 1 { return ["sessionId": "fixture", "batchId": "cursor", "items": []] }
                guard body["batchId"] as? String == "cursor" else { throw URLError(.badServerResponse) }
            }
            if ["wifi-next", "wifi-empty", "no-next"].contains(scenario) {
                if waves == 1 { return ["items": (1...4).map { ["trackId": "remote-\($0)"] }] }
                if scenario != "wifi-empty" { throw URLError(.networkConnectionLost) }
                if waves == 2 { return ["sessionId": "fixture", "batchId": "cursor-2", "items": [["trackId": "remote-1"]]] }
                if waves == 3 && body["batchId"] as? String != "cursor-2" { throw URLError(.badServerResponse) }
                return ["items": [["trackId": "remote-2"], ["trackId": "remote-3"]]]
            }
            if ["wifi-burst", "wifi-concurrent", "stale-refill", "moving-refill", "media-next", "skip-cold", "skip-pause"].contains(scenario) {
                let first = waves == 1 ? 1 : (waves - 1) * 3 + 2
                if delayRefill || waves > 1 { try await Task.sleep(nanoseconds: 50_000_000) }
                let size = first == 1 ? 4 : 3
                return ["items": (first..<(first + size)).map { ["trackId": "remote-\($0)"] }]
            }
            if scenario == "edge" && waves == 1 {
                do { try await Task.sleep(nanoseconds: 40_000_000_000) }
                catch { cancelled = true; throw error }
            }
            if scenario == "pause" || scenario == "stale" { try await Task.sleep(nanoseconds: 80_000_000) }
            return ["items": (1...4).map { ["trackId": "remote-\($0)"] }]
        }
        guard path == "/api/mobile/native-sources" else { return nil }
        let rows = body["entries"] as! [[String: Any]]
        let previous = body["previousId"] as! String
        let native = body["nativeFiles"] as! [String]
        if scenario == "skip-liked", delayRefill, rows.count > 1 { try await Task.sleep(nanoseconds: 240_000_000) }
        if scenario.hasPrefix("skip-"), rows.count == 1, rows[0]["trackId"] as? String == "remote-2" {
            beganManifest = true
            try await Task.sleep(nanoseconds: 240_000_000)
        }
        if rows.contains(where: { ids.contains($0["trackId"] as! String) }) && body["offlineOnly"] as? Bool != true {
            remoteLookups += 1
        }
        if failRefill && rows.count > 1 && rows.contains(where: { ($0["trackId"] as? String)?.hasPrefix("remote-") == true }) {
            beganManifest = true
            // The embedded service has already retried its own read before returning this error.
            try await Task.sleep(nanoseconds: scenario == "wifi-prepared" ? 4_000_000_000 : 90_000_000)
            manifestTimeouts += 1
            if scenario == "mixed-lost" { throw URLError(.networkConnectionLost) }
            if scenario == "mixed-failure" { throw NativeServer.RequestFailure(timedOut: false) }
            throw URLError(.timedOut)
        }
        // Mirrors the embedded API contract, which is independently exercised in Vitest.
        if orphan && ids.contains(previous) && !native.contains(previous) { throw URLError(.resourceUnavailable) }
        if (scenario == "pause-manifest" && rows.first?["trackId"] as? String == "remote-1") ||
           (scenario == "pause-own" && rows.first?["trackId"] as? String == "only") {
            beganManifest = true
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        let items: [[String: Any]] = rows.compactMap { row in
            var item = row
            let id = row["trackId"] as! String
            if scenario == "missing-first", id == "remote-1" { return nil }
            if scenario == "wrong-row" {
                item["trackId"] = "other"
                item["source"] = ["kind": "fixture"]
                return item
            }
            if ids.contains(id) && store.byId[id] == nil { return nil }
            item["duration"] = 24.0
            item["mixingAllowed"] = true
            if native.contains(id) {
                item["source"] = ["kind": "upload", "trackId": id]
            } else {
                var source: [String: Any] = ["kind": "fixture", "fail": scenario == "drop"]
                if scenario == "prime-wave", id != "remote-1" {
                    source = ["kind": "yandex", "externalId": String(id.suffix(1))]
                    if id == "remote-4" { source["substitutes"] = ["fixture"] }
                }
                if scenario == "media-next" { source["mediaFixture"] = "delayed" }
                if ["media-skip", "pause-stall", "change-stall"].contains(scenario) { source["mediaFixture"] = id == "remote-1" ? "ready" : "stall" }
                if scenario == "media-stall" { source["mediaFixture"] = waves == 1 ? "stall" : "ready" }
                item["source"] = source
            }
            return item
        }
        return ["items": items, "previous": ["trackId": previous, "mixingAllowed": !(orphan && ids.contains(previous)), "duration": 24.0]]
    }

    switch scenario {
    #if !MORA_BASELINE
    case "feedback-clock", "feedback-long", "feedback-replay", "feedback-promote", "feedback-idle", "feedback-next", "feedback-publish", "feedback-natural", "bulk-feedback", "account-relink", "account-disconnect", "account-pending", "account-unrelated", "station-overlap", "history-failure", "history-insert":
        return try await checkStationOwnership(scenario, queue)
    case "catalog-download", "catalog-pause", "catalog-newer", "catalog-link", "catalog-tail", "catalog-tail-linked", "catalog-order", "catalog-radio", "catalog-cancel", "catalog-retune":
        return try await checkCatalogSelection(scenario, queue)
    case "artist-auth", "artist-rate", "artist-service", "artist-empty", "artist-network", "artist-prepare", "artist-success", "artist-interrupt", "artist-lookup-401", "artist-lookup-429", "artist-lookup-empty", "artist-superseded":
        return try await checkArtistSelection(scenario, queue)
    case "track-source", "track-offline", "track-malformed", "track-foreign-session", "artist-legacy":
        return try await checkTrackRadio(scenario, queue)
    case "smart-replace", "smart-failed", "smart-empty", "smart-update", "smart-joined", "smart-offline", "smart-rehit":
        return try await checkSmartPrefetch(scenario, queue)
    case "bound-foreign", "bound-old", "bound-unavailable", "bound-current", "bound-manifest", "bound-direct", "bound-changed", "bound-wave", "bound-orphan", "bound-same":
        return try await checkRecordingSelection(scenario, queue)
    case "local-search", "local-album", "local-orphan", "local-remote", "local-expired", "local-binding", "local-index", "local-mismatch", "local-retune", "local-damaged", "local-pinned":
        return try await checkLocalCatalog(scenario, queue)
    case "seek-target", "seek-alias", "seek-stale", "seek-advanced", "seek-restored", "seek-restored-stale", "seek-rejected", "seek-invalid":
        return try await checkScopedSeek(scenario, queue)
    case "api-auth", "api-denied", "api-limited", "api-service", "api-empty", "api-refill", "api-refill-auth":
        return try await checkAPIFailure(scenario, queue)
    case "empty-restore":
        host.active = false
        var reads = 0
        NativeServerApp.fixture = { path, _ in
            reads += 1
            // Embedded server returns JSON null to legacy callers, {} for native.
            guard path == "/api/queue?native=1" else { throw URLError(.cannotParseResponse) }
            return [:]
        }
        await queue.restoreSavedQueueIfNeeded()
        await queue.restoreSavedQueueIfNeeded()
        print("empty queue reads=\(reads)")
        return reads == 1 && queue.entries.isEmpty && host.starts.isEmpty
    case "large-save", "large-shuffle":
        let list = (0..<6_010).map { "item-\($0)" }, provider = NativeServerApp.fixture!
        var saved: [String: Any] = [:]
        NativeServerApp.fixture = { path, body in
            if path == "/api/queue", !body.isEmpty { saved = body; return [:] }
            return try await provider(path, body)
        }
        let selection = NativeQueueController.Context(type: "album", id: nil, label: "Large")
        let shuffled = scenario == "large-shuffle"
        if shuffled { try await queue.setMode("shuffle") }
        try await queue.play(trackIds: list, at: 5_020, context: selection, startPosition: 27)
        if shuffled {
            let jump = queue.entries[5_020]
            try await queue.editQueue(action: "jump", entryId: jump.entryId)
            host.snapshot["position"] = 27.5
            queue.saveCurrentPosition()
        }
        let expectedPosition = shuffled ? 27.5 : 27
        try await wait { saved["position"] as? Double == expectedPosition }
        guard let items = saved["items"] as? [[String: Any]], items.count == 5_000,
              let at = saved["index"] as? Int, items.indices.contains(at), items.indices.contains(at+1),
              items[at]["entryId"] as? String == queue.currentEntry?.entryId,
              items[at+1]["entryId"] as? String == queue.entries[5_021].entryId,
              saved["position"] as? Double == expectedPosition else { return false }
        if shuffled {
            let ids = Dictionary(uniqueKeysWithValues: queue.entries.map { ($0.trackId, $0.entryId) })
            let visible = Set(items.compactMap { $0["trackId"] as? String })
            let expectedOrder = list.filter { visible.contains($0) }.compactMap { ids[$0] }
            guard saved["unshuffledEntryIds"] as? [String] == expectedOrder else { return false }
        }
        return true
    case "mixed-prepared", "mixed-retry", "mixed-lost", "mixed-failure":
        try await queue.startWave(source: "yandex", offline: false)
        try await wait { host.prepared.count == 3 }
        guard host.prepared.count == 3 else { return false }
        let first = queue.entries[1], before = host.queueManifests.count
        downloads.install(ids + [queue.entries[2].trackId])
        let retry = scenario == "mixed-retry"
        if retry {
            host.prepared = []
            host.snapshot["count"] = 1
            host.snapshot["nextEntryId"] = nil
        }
        var singles = 0
        let provider = NativeServerApp.fixture!
        NativeServerApp.fixture = { path, body in
            if path == "/api/mobile/native-sources", let rows = body["entries"] as? [[String: Any]],
               rows.count == 1, rows.first?["entryId"] as? String == first.entryId { singles += 1 }
            return try await provider(path, body)
        }
        failRefill = true
        queue.refreshUpcomingTransitions()
        try await wait { manifestTimeouts > 0 && (!retry || host.queueManifests.count > before) }
        failRefill = false
        print("mixed failure=\(manifestTimeouts) singles=\(singles) retained=\(host.prepared.first == first.entryId)")
        guard manifestTimeouts == 1, singles == (retry ? 1 : 0), host.prepared.first == first.entryId,
              host.queueManifests.count == before + (retry ? 1 : 0) else { return false }
        // Advance the host's actual prepared head, without resolving a fresh manual Next.
        host.command("nexttrack", source: "fixture") { _ in }
        queue.syncFromHost(host.snapshot)
        return queue.currentEntry == first && MoraPlaybackJournal.fallbacks.isEmpty
    case "selection-rollback", "selection-remove", "selection-dislike", "selection-move", "selection-append":
        try await queue.startWave(source: "yandex", offline: false)
        try await wait { host.prepared.count == 3 }
        guard host.prepared.count == 3 else { return false }
        let initial = queue.entries, oldContext = queue.context, provider = NativeServerApp.fixture!
        let target = initial[1], anchor = initial[0]
        host.snapshot["position"] = 43.0
        host.holdStart = target.trackId
        if scenario == "selection-rollback" {
            var persisted: [[String: Any]] = []
            NativeServerApp.fixture = { path, body in
                if path == "/api/queue", !body.isEmpty { persisted.append(body); return [:] }
                if path == "/api/mobile/native-sources", let rows = body["entries"] as? [[String: Any]],
                   rows.count == 1, rows[0]["trackId"] as? String == "remote-3" {
                    host.resumeStart?()
                    return ["items": []]
                }
                return try await provider(path, body)
            }
            let album = NativeQueueController.Context(type: "album", id: "test", label: "Test")
            let older = Task { @MainActor in try await queue.play(trackIds: [target.trackId], at: 0, context: album) }
            try await wait { host.resumeStart != nil }
            guard host.resumeStart != nil else { return false }
            // Backgrounding during a decode must never persist the new song at the old position.
            queue.saveCurrentPosition()
            try await wait { persisted.contains { ($0["position"] as? Double) == 43 } }
            do { try await queue.play(trackIds: ["remote-3"], at: 0, context: album); return false }
            catch { guard (error as NSError).code == 5 else { return false } }
            try await older.value
            let writes = persisted.filter { ($0["position"] as? Double) == 43 }
            let saved = !writes.isEmpty && writes.allSatisfy {
                let items = $0["items"] as? [[String: Any]]
                return items?.first?["entryId"] as? String == anchor.entryId &&
                    ($0["context"] as? [String: Any])?["type"] as? String == oldContext.type
            }
            print("audible=\(host.starts) displayed=\(queue.currentEntry?.trackId ?? "nil") savedAnchor=\(saved)")
            return saved && host.starts == [anchor.trackId] && queue.currentEntry == anchor &&
                queue.entries == initial && queue.context == oldContext && queue.waveSource == "yandex"
        }
        let jump = Task { @MainActor in try await queue.editQueue(action: "jump", entryId: target.entryId) }
        try await wait { host.resumeStart != nil }
        guard let resume = host.resumeStart else { return false }
        switch scenario {
        case "selection-append": try await queue.enqueue(trackIds: ["additional"], next: false)
        case "selection-move": try await queue.editQueue(action: "move", entryId: target.entryId, after: initial[2].entryId)
        default: try await queue.editQueue(action: scenario == "selection-remove" ? "remove" : "dislike", entryId: target.entryId)
        }
        resume()
        try await jump.value
        print("audible=\(host.starts) displayed=\(queue.currentEntry?.trackId ?? "nil")")
        if scenario == "selection-move" || scenario == "selection-append" {
            return host.starts == [anchor.trackId, target.trackId] && queue.currentEntry == target
        }
        return host.starts == [anchor.trackId] && queue.currentEntry == anchor && !queue.entries.contains(target) &&
            (scenario != "selection-dislike" || store.reaction(target.trackId) == -1)
    case "selection-owner":
        try await queue.startWave(source: "yandex", offline: false)
        try await wait { host.prepared.count == 3 }
        guard host.prepared.count == 3 else { return false }
        let initial = queue.entries, provider = NativeServerApp.fixture!
        var reject = true
        NativeServerApp.fixture = { path, body in
            if path == "/api/mobile/native-sources", let rows = body["entries"] as? [[String: Any]],
               rows.count == 1, rows.first?["trackId"] as? String == "remote-3" {
                // B finishes decoding after C was tapped but before C reaches prepareStart.
                host.resumeStart?()
                if reject { return ["items": []] }
            }
            return try await provider(path, body)
        }
        host.holdStart = "remote-2"
        let older = Task { @MainActor in try await queue.editQueue(action: "jump", entryId: initial[1].entryId) }
        try await wait { host.resumeStart != nil }
        guard host.resumeStart != nil else { return false }
        do { try await queue.editQueue(action: "jump", entryId: initial[2].entryId); return false }
        catch { guard (error as NSError).code == 5 else { return false } }
        try await older.value
        guard queue.currentEntry == initial[0], queue.entries == initial, host.starts == ["remote-1"],
              host.snapshot["entryId"] as? String == initial[0].entryId else { return false }
        reject = false
        let album = NativeQueueController.Context(type: "album", id: "test", label: "Test")
        host.holdStart = "remote-2"
        let replaced = Task { @MainActor in try await queue.play(trackIds: ["remote-2"], at: 0, context: album) }
        try await wait { host.resumeStart != nil }
        guard host.resumeStart != nil else { return false }
        try await queue.play(trackIds: ["remote-3"], at: 0, context: album)
        try await replaced.value
        print("explicit selections=\(host.starts)")
        return host.starts == ["remote-1", "remote-3"] && queue.currentEntry?.trackId == "remote-3" &&
               host.snapshot["entryId"] as? String == queue.currentEntry?.entryId
    case "stale-skip":
        try await queue.startWave(source: "yandex", offline: false)
        try await wait { host.prepared.count == 3 }
        guard host.prepared.count == 3 else { return false }
        let initial = queue.entries
        // The renderer advanced before the old skip timeout reached the main actor.
        host.advanceBeforeSkipFailure = initial[1].entryId
        try await queue.command("nexttrack")
        queue.syncFromHost(host.snapshot)
        guard queue.currentEntry == initial[1], host.starts == ["remote-1"],
              MoraPlaybackJournal.fallbacks.isEmpty else { return false }
        // Let the first host move finish installing its new window before forcing a cold skip.
        try await wait { host.prepared.first == initial[2].entryId }
        guard host.prepared.first == initial[2].entryId else { return false }
        let provider = NativeServerApp.fixture!
        var advanced = false
        host.prepared = []
        host.snapshot["count"] = 2
        host.snapshot["nextEntryId"] = nil
        NativeServerApp.fixture = { path, body in
            if path == "/api/mobile/native-sources", let rows = body["entries"] as? [[String: Any]],
               rows.count == 1, rows.first?["entryId"] as? String == initial[2].entryId {
                // The prepared target has already begun while its cold manifest was pending.
                advanced = true
                host.snapshot["entryId"] = initial[2].entryId
                host.snapshot["index"] = 2
                host.snapshot["count"] = 3
                host.snapshot["position"] = 0.75
            }
            return try await provider(path, body)
        }
        try await queue.command("nexttrack")
        queue.syncFromHost(host.snapshot)
        print("stale skip advanced=\(advanced) starts=\(host.starts)")
        return advanced && queue.currentEntry == initial[2] && host.starts == ["remote-1"] &&
               host.snapshot["position"] as? Double == 0.75 && MoraPlaybackJournal.fallbacks.isEmpty
    #endif
    default: return try await checkTransport()
    }

    // Keep each Swift async state machine small. All groups share the same server fixture.
    @MainActor func checkTransport() async throws -> Bool {
        switch scenario {
        case "dislike":
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { host.prepared.count == 3 }
            let current = queue.currentEntry, removed = queue.entries[1]
            try await queue.editQueue(action: "dislike", entryId: removed.entryId)
            guard store.reaction(removed.trackId) == -1, queue.currentEntry == current,
                  !queue.entries.contains(removed) else { return false }
            try await wait { host.prepared.first == queue.entries[1].entryId }
            return host.prepared.first == queue.entries[1].entryId && host.starts.count == 1
        case "skip-cold", "skip-pause", "skip-reverse", "skip-replace":
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { host.prepared.count == 3 }
            host.prepared = []
            host.snapshot["nextEntryId"] = nil
            host.snapshot["count"] = 1
            var taps = [Task { @MainActor in await host.onRemoteNext?() }]
            try await wait { beganManifest }
            guard beganManifest else { return false }
            for _ in 1..<9 {
                taps.append(Task { @MainActor in await host.onRemoteNext?() })
                try await Task.sleep(nanoseconds: 12_000_000)
            }
            if scenario == "skip-pause" { host.command("pause", source: "remote") { _ in } }
            if scenario == "skip-reverse" {
                for _ in 0..<9 { taps.append(Task { @MainActor in await host.onRemotePrevious?() }) }
            }
            if scenario == "skip-replace" { try await queue.play(trackIds: ids, at: 1, context: context) }
            for tap in taps { guard await tap.value == true else { return false } }
            print("taps=\(taps.count) index=\(queue.index) selections=\(host.selections.count - 1)")
            if scenario == "skip-reverse" { return queue.index == 0 && host.selections.count == 1 }
            if scenario == "skip-replace" { return queue.currentEntry?.trackId == ids[1] && host.selections.count == 2 }
            if scenario == "skip-pause" {
                return queue.index == 0 && host.selections.count == 1 && host.snapshot["playing"] as? Bool == false
            }
            return queue.index == 9 && host.selections == [queue.entries[0].entryId, queue.entries[9].entryId]
        case "skip-liked":
            store.offline = true
            host.trackHistory = true
            try await queue.play(trackIds: ids + ids + ids, at: 0, context: .init(type: "liked", id: nil, label: "Любимое"))
            try await wait { host.prepared.count == 5 }
            let taps = (0..<5).map { _ in Task { @MainActor in try await queue.command("nexttrack") } }
            for tap in taps { try await tap.value }
            queue.syncFromHost(host.snapshot)
            print("taps=5 index=\(queue.index) selections=\(host.selections.count - 1)")
            guard queue.index == 5, host.selections == [queue.entries[0].entryId, queue.entries[5].entryId] else { return false }
            // A queue edit can reach the player before its new preparation window.
            try await queue.play(trackIds: ids + ids, at: 0, context: context)
            try await wait { host.prepared.count == 3 }
            let removed = queue.entries[1].entryId
            let wanted = queue.entries[2].entryId
            delayRefill = true
            try await queue.editQueue(action: "remove", entryId: removed)
            try await queue.command("nexttrack")
            delayRefill = false
            guard queue.currentEntry?.entryId == wanted, host.selections.last == wanted else { return false }
            try await queue.setMode("repeat")
            try await queue.play(trackIds: ["missing", ids[0], "online-only", ids[1]] + ids, at: 4, context: context)
            let before = host.selections.count
            let remote = (0..<2).map { _ in Task { @MainActor in await host.onRemoteNext?() } }
            for tap in remote { guard await tap.value == true else { return false } }
            return queue.index == 1 && host.selections.count == before + 1 && host.selections.last == queue.entries[1].entryId
        case "previous":
            store.offline = true
            host.trackHistory = true
            let liked = NativeQueueController.Context(type: "liked", id: nil, label: "Любимое")
            try await queue.play(trackIds: ids + ids + ids, at: 0, context: liked)
            func next() async throws {
                let target = queue.entries[queue.index + 1]
                try await wait { host.prepared.first == target.entryId }
                try await queue.command("nexttrack")
                queue.syncFromHost(host.snapshot)
                precondition(queue.currentEntry == target)
            }
            for _ in 0..<4 { try await next() }
            guard queue.index == 4 else { return false }
            host.snapshot["position"] = 7.0
            try await queue.command("previoustrack")
            guard queue.index == 4, host.snapshot["position"] as? Double == 0 else { return false }
            try await queue.command("previoustrack")
            queue.syncFromHost(host.snapshot)
            guard queue.index == 3, host.starts.count == 1 else { return false }
            try await queue.command("previoustrack")
            queue.syncFromHost(host.snapshot)
            guard queue.index == 2, host.canRemotePrevious?(queue.currentEntry!.entryId) == true,
                  host.canRemotePrevious?("stale") == nil else { return false }
            let before = host.selections.count
            let back = (0..<2).map { _ in Task { @MainActor in await host.onRemotePrevious?() } }
            for task in back { guard await task.value == true else { return false } }
            guard queue.index == 0, host.selections.count == before + 1, host.canRemotePrevious?(queue.currentEntry!.entryId) == false,
                  host.snapshot["entryId"] as? String == queue.currentEntry?.entryId else { return false }
            try await next()
            guard queue.index == 1 else { return false }
            try await queue.setMode("shuffle")
            let shuffled = queue.entries
            for _ in 0..<4 { try await next() }
            try await queue.command("pause")
            for i in (0..<4).reversed() {
                try await queue.command("previoustrack")
                guard queue.currentEntry == shuffled[i], host.snapshot["playing"] as? Bool == false else { return false }
            }
            try await queue.setMode("repeat")
            try await queue.command("previoustrack")
            guard queue.currentEntry == shuffled.last && queue.entries == shuffled else { return false }
            try await queue.setMode("shuffle")
            try await queue.play(trackIds: [ids[0], "online-only", ids[1]], at: 2, context: context)
            try await queue.command("previoustrack")
            return queue.index == 0 && queue.currentEntry?.trackId == ids[0] && remoteLookups == 0
        default: return try await checkLibraryTap()
        }
    }

    @MainActor func checkLibraryTap() async throws -> Bool {
        switch scenario {
        case "tap-liked", "tap-downloads", "tap-pinned", "tap-missing", "tap-corrupt", "tap-remote":
            // NativeTrackListView passes the displayed order and index to play(), including after filtering.
            let selected = 37
            var shown = (0..<108).map { "row-\($0)" }
            let target = scenario == "tap-remote" ? "ordinary" : ids[1]
            shown[selected] = target
            #if !MORA_BASELINE
            if scenario == "tap-remote" {
                store.byId[target] = NativeTrack(["id": target, "provider": "yandex"])
                store.librarySnapshot = .init(remoteIndex: ["yandex:103:10": target], offlinePaths: [:])
            }
            #endif
            if scenario == "tap-missing" || scenario == "tap-pinned" { downloads.unreadable.insert(target) }
            if scenario == "tap-pinned" { store.librarySnapshot = .init(remoteIndex: [:], offlinePaths: [target: "/data/fixture.wav"]) }
            if scenario == "tap-corrupt" {
                try Data("bad audio".utf8).write(to: NativeServerApp.root.appendingPathComponent("fixture.wav"))
            }
            let previousProvider = NativeServerApp.fixture!
            var lookup = 0, slowTail = false, previousReturned = false
            NativeServerApp.fixture = { path, body in
                guard path == "/api/mobile/native-sources", let rows = body["entries"] as? [[String: Any]],
                      let first = rows.first?["trackId"] as? String else { return try await previousProvider(path, body) }
                if first == "remote-2" {
                    beganManifest = true
                    // Simulate an already-sent response, even if its task was cancelled.
                    await withCheckedContinuation { done in
                        DispatchQueue.global().asyncAfter(deadline: .now() + 0.15) { done.resume() }
                    }
                    previousReturned = true
                } else if first == target {
                    lookup += 1
                    #if !MORA_BASELINE
                    if scenario == "tap-remote", store.primed != ["103:10"] { throw URLError(.badServerResponse) }
                    #endif
                    if scenario == "tap-missing" { return ["items": []] }
                    if scenario != "tap-remote" {
                        // Simulate the native server's serialized callback arriving late.
                        try await Task.sleep(nanoseconds: 5_000_000_000)
                        if scenario == "tap-pinned" {
                            var local = rows[0]
                            local["source"] = ["kind": "upload", "serverPath": "/data/fixture.wav"]
                            return ["items": [local]]
                        }
                    }
                } else if first.hasPrefix("row-") {
                    slowTail = true
                    try await Task.sleep(nanoseconds: 12_000_000_000)
                }
                return try await previousProvider(path, body)
            }
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { beganManifest }
            guard beganManifest, host.snapshot["playing"] as? Bool == true, host.starts == ["remote-1"] else { return false }
            let previous = queue.currentEntry
            let isDownloads = scenario == "tap-downloads"
            let selection = isDownloads ? context : NativeQueueController.Context(type: "liked", id: nil, label: "Любимое")
            let order = isDownloads ? ids : shown
            let index = isDownloads ? 1 : selected
            host.measureLocalPCM = true
            host.expectedAudio = NativeProbeWave.make(track: 0, seconds: 0.1)
            let tap = ProcessInfo.processInfo.systemUptime
            var rejected = false
            do { try await queue.play(trackIds: order, at: index, context: selection) }
            catch { rejected = true }
            try await wait { previousReturned && (isDownloads || rejected || slowTail) }
            let pcmMs = host.firstPCM.map { Int((($0 - tap) * 1000).rounded()) } ?? -1
            print("tap=\(scenario) pcmMs=\(pcmMs) lookups=\(lookup) slowTail=\(slowTail) rejected=\(rejected) oldReturned=\(previousReturned)")
            guard previousReturned, MoraPlaybackJournal.fallbacks.isEmpty else { return false }
            if scenario == "tap-missing" || scenario == "tap-corrupt" {
                return rejected && host.firstPCM == nil && host.starts == ["remote-1"] && queue.waveSource == "yandex" &&
                       queue.currentEntry == previous && host.snapshot["playing"] as? Bool == true
            }
            guard !rejected, (isDownloads || slowTail), host.starts == ["remote-1", target],
                  queue.entries.map(\.trackId) == order, queue.index == index, queue.context.type == selection.type,
                  queue.waveSource == nil, host.snapshot["entryId"] as? String == queue.currentEntry?.entryId,
                  host.snapshot["playing"] as? Bool == true else { return false }
            if scenario == "tap-remote" { return lookup == 1 && host.firstPCM == nil }
            return lookup == 0 && (0..<500).contains(pcmMs)
        default: return try await checkRestoration()
        }
    }

    @MainActor func checkRestoration() async throws -> Bool {
        switch scenario {
        #if !MORA_BASELINE
        case "retune-online":
            let provider = NativeServerApp.fixture!
            store.byId["first"] = NativeTrack(["id": "first", "title": "Seed", "reaction": 1])
            store.byId["known"] = NativeTrack(["id": "known", "title": "Known", "playCount": 2])
            var tunedSearch = false
            NativeServerApp.fixture = { path, body in
                if path == "/api/settings" { return ["wave": ["mood": "calm", "diversity": "familiar"]] }
                if path.hasPrefix("/api/search/ytmusic") {
                    if path.contains("chill") { tunedSearch = true }
                    return ["items": [["externalId": "seed"]]]
                }
                if path == "/api/public/radio/seed" {
                    return ["items": ["first", "other", "known"].map { ["libraryTrackId": $0] }]
                }
                return try await provider(path, body)
            }
            try await queue.startWave(source: "online", offline: false)
            queue.retuneWave(source: "online", basis: nil)
            try await wait { host.starts.count == 2 }
            return tunedSearch && host.starts == ["first", "known"]
        case "retune", "retune-paused", "retune-pause", "retune-own", "retune-late", "retune-failed", "retune-newer", "retune-offline", "retune-old-job":
            let own = scenario == "retune-own" || scenario == "retune-offline"
            let source = own ? "own" : "yandex"
            store.offline = scenario == "retune-offline"
            let provider = NativeServerApp.fixture!
            var returned = false
            NativeServerApp.fixture = { path, body in
                if path == (own ? "/api/wave/next" : "/api/providers/yandex/wave") {
                    waves += 1
                    if store.offline {
                        guard body["offline"] as? Bool == true else { throw URLError(.notConnectedToInternet) }
                        return ["picks": ids.map { ["id": $0] }]
                    }
                    // The new top result can be in the old, unplayed tail. Never select the audible song again.
                    let picks = waves == 1 ? ["first", "second", "old", "old2"] :
                        ["first", waves == 2 ? "second" : "newer", "new", "new2"]
                    if scenario == "retune-old-job", waves == 2 { try await Task.sleep(nanoseconds: 80_000_000) }
                    if own { return ["picks": picks.map { ["id": $0] }] }
                    guard body["fresh"] as? Bool == true, body["session"] == nil,
                          body["seed"] as? String == "track:101" else { throw URLError(.badServerResponse) }
                    return ["sessionId": "station-\(waves)", "items": picks.map { ["trackId": $0] }]
                }
                if path == "/api/mobile/native-sources", let rows = body["entries"] as? [[String: Any]],
                   rows.count == 1, rows.first?["trackId"] as? String == "second" {
                    beganManifest = true
                    if scenario == "retune-failed" { return ["items": []] }
                    if ["retune-late", "retune-newer", "retune-pause"].contains(scenario) {
                        await withCheckedContinuation { done in DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) { done.resume() } }
                        returned = true
                    }
                }
                return try await provider(path, body)
            }
            try await queue.startWave(source: source, offline: store.offline, trackSeed: own ? nil : "track:101", trackTitle: own ? nil : "Test")
            try await wait { !host.prepared.isEmpty }
            let before = queue.entries, original = queue.currentEntry
            if scenario == "retune-paused" { try await queue.command("pause") }
            queue.retuneWave(source: source, basis: queue.waveBasis)
            if scenario == "retune-old-job" {
                try await wait { waves == 2 }
                host.prepared = []
                host.snapshot["count"] = 1
                host.snapshot["nextEntryId"] = nil
                host.snapshot["preparation"] = ["jobId": "old", "state": "failed", "running": false, "reason": "connection"] as [String: Any]
                queue.syncFromHost(host.snapshot)
            }
            if scenario == "retune-offline" {
                try await wait { host.starts.count == 2 }
                return waves == 1 && queue.currentEntry?.trackId != original?.trackId && remoteLookups == 0
            }
            try await wait { beganManifest }
            guard beganManifest else { return false }
            if scenario == "retune-pause" { try await queue.command("pause") }
            if scenario == "retune-failed" { return queue.entries == before && queue.currentEntry == original && host.starts == ["first"] }
            if scenario == "retune-late" {
                try await queue.play(trackIds: ids, at: 1, context: context)
                try await wait { returned }
                return returned && queue.waveSource == nil && host.starts == ["first", ids[1]]
            }
            if scenario == "retune-newer" {
                queue.retuneWave(source: source, basis: queue.waveBasis)
                try await wait { returned }
            }
            let target = scenario == "retune-newer" ? "newer" : "second"
            try await wait { queue.currentEntry?.trackId == target }
            return host.starts == ["first", target] && queue.entries.first == original && queue.index == 1 &&
                   queue.entries.dropFirst(2).prefix(2).map(\.trackId) == ["new", "new2"] &&
                   host.snapshot["entryId"] as? String == queue.currentEntry?.entryId &&
                   host.snapshot["playing"] as? Bool == !scenario.hasPrefix("retune-pause")
        #endif
        case "downloads":
            var list = NativeDownloadsState()
            try list.receiveNative(["jobs": ids.map { ["id": $0, "title": $0, "trackId": $0, "state": "done", "duration": 24.0] }])
            let tracks = list.downloaded(in: [], byId: [:]) { downloads.localFile($0) != nil }
            guard tracks.count == 2, tracks.allSatisfy(\.ok) else { return false }
            downloads.probes = 0
            for i in [0, 1] {
                store.offline = i == 0
                let count = host.queueManifests.count
                try await queue.play(trackIds: tracks.map(\.id), at: i, context: context)
                try await wait { host.queueManifests.count > count }
                guard queue.currentEntry?.trackId == ids[i], host.snapshot["entryId"] as? String == queue.currentEntry?.entryId else { return false }
            }
            print("selected=\(host.starts) remoteLookups=\(remoteLookups) fileProbes=\(downloads.probes)")
            return host.starts == ids && remoteLookups == 0
        case "restore":
            store.offline = true
            host.active = false
            await queue.restoreSavedQueueIfNeeded()
            let position = queue.restoredPosition
            print("restored=\(queue.entries.count) position=\(position)")
            guard queue.entries.map(\.trackId) == ids, queue.currentEntry?.trackId == ids[1],
                  position == 11.25, host.starts.isEmpty else { return false }
            try await queue.command("play")
            return host.starts == [ids[1]] && host.lastStartPosition == 11.25 && remoteLookups == 0
        case "empty":
            try await queue.startWave(source: "own", offline: false)
            for _ in 0..<20 {
                queue.syncFromHost(host.snapshot)
                try await Task.sleep(nanoseconds: 15_000_000)
            }
            print("ticks=20 ownRequests=\(waves) starts=\(host.starts)")
            return waves <= 2 && waves > 0 && host.starts == ["only"]
        default: return try await checkMediaStalls()
        }
    }

    @MainActor func checkMediaStalls() async throws -> Bool {
        switch scenario {
        #if MORA_LOOPBACK
        case "media-stall":
            let cancelled = NativePreparationTicket()
            cancelled.cancel()
            cancelled.expireStart()
            precondition(cancelled.deadlineFailure == nil)
            let local = NativePreparationTicket()
            local.receivedMedia()
            local.finishedMedia()
            local.expireStart()
            precondition((local.deadlineFailure as? NativePreparationTimeout)?.mediaProgress == true)
            host.measureLocalPCM = true
            let began = ProcessInfo.processInfo.systemUptime
            try await queue.startWave(source: "yandex", offline: false)
            guard !store.offline, let anchor = queue.currentEntry, ids.contains(anchor.trackId), host.firstPCM != nil,
                  host.snapshot["playing"] as? Bool == true, host.starts == [anchor.trackId],
                  MoraPlaybackJournal.fallbacks.count == 1, let attempt = MoraPlaybackJournal.fallbacks.first,
                  attempt["reason"] as? String == "media_stall", attempt["mediaProgress"] as? Bool == false,
                  let id = attempt["id"] as? String, id.count == 12 else { return false }
            let elapsed = Int(1000 * (ProcessInfo.processInfo.systemUptime - began))
            // The path never changed. Exercise the normal 12-second cooldown.
            try await wait({ queue.entries.dropFirst().first?.trackId == "remote-1" }, seconds: 15)
            guard queue.currentEntry == anchor, host.starts.count == 1, let next = queue.entries.dropFirst().first,
                  next.trackId == "remote-1", queue.context.label.contains("офлайн"),
                  MoraPlaybackJournal.recoveries.isEmpty else { return false }
            host.snapshot["entryId"] = next.entryId
            host.snapshot["index"] = 1
            queue.syncFromHost(host.snapshot)
            print("metadata=ok audioBytes=0 fallbackMs=\(elapsed) pathChanged=false staged=true")
            return queue.currentEntry == next && !queue.context.label.contains("офлайн") &&
                   MoraPlaybackJournal.recoveries.count == 1 && MoraPlaybackJournal.recoveries.first?["id"] as? String == id
        #endif
        case "starved", "starved-ready", "starved-path", "starved-paused", "starved-resumed", "starved-replay", "interrupted-stream", "stuck-boundary":
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { host.prepared.count == 3 }
            guard let anchor = queue.currentEntry, host.prepared.count == 3 else { return false }
            if scenario != "starved-ready" {
                host.prepared = []
                host.snapshot["nextEntryId"] = nil
                host.snapshot["count"] = 1
            }
            if scenario == "starved-path" {
                store.offline = true
                queue.handleNetworkChange(offline: true)
                try await wait { !host.prepared.isEmpty }
            }
            host.snapshot["position"] = 24.0
            if scenario == "stuck-boundary" {
                host.snapshot["ended"] = true
                host.snapshot["playing"] = false
                host.snapshot["waitingForPreparation"] = true
            } else if scenario == "interrupted-stream" {
                host.snapshot["playing"] = false
                host.snapshot["canContinueWave"] = false
                host.snapshot["failed"] = true
                host.snapshot["streamInterrupted"] = true
            } else {
                host.snapshot["streamStarved"] = true
            }
            let began = ProcessInfo.processInfo.systemUptime
            queue.syncFromHost(host.snapshot)
            if scenario == "starved-replay" {
                try await queue.command("pause")
                try await queue.command("play")
                // Both controls can arrive before the next host tick.
                for _ in 0..<90 where queue.currentEntry == anchor {
                    try await Task.sleep(nanoseconds: 100_000_000)
                    queue.syncFromHost(host.snapshot)
                }
                return queue.currentEntry.map { ids.contains($0.trackId) } == true && MoraPlaybackJournal.fallbacks.count == 1
            }
            for _ in 0..<4 {
                try await Task.sleep(nanoseconds: 80_000_000)
                if queue.currentEntry == anchor { queue.syncFromHost(host.snapshot) }
            }
            if scenario == "starved-paused" || scenario == "starved-resumed" {
                if scenario == "starved-paused" { try await queue.command("pause") }
                else { host.snapshot["streamStarved"] = false }
                queue.syncFromHost(host.snapshot)
                try await Task.sleep(nanoseconds: 4_300_000_000)
                return queue.currentEntry == anchor && host.starts.count == 1 && MoraPlaybackJournal.fallbacks.isEmpty
            }
            try await wait({ queue.currentEntry != anchor }, seconds: 5)
            let elapsed = Int(1000 * (ProcessInfo.processInfo.systemUptime - began))
            print("stalled=\(scenario) elapsedMs=\(elapsed) next=\(queue.currentEntry?.trackId ?? "-")")
            guard host.snapshot["playing"] as? Bool == true,
                  queue.currentEntry?.entryId == host.snapshot["entryId"] as? String else { return false }
            if scenario == "starved-ready" {
                return queue.currentEntry?.trackId == "remote-2" && host.starts.count == 1 && MoraPlaybackJournal.fallbacks.isEmpty
            }
            return ids.contains(queue.currentEntry?.trackId ?? "") && remoteLookups == 0 &&
                   MoraPlaybackJournal.fallbacks.count == 1 && queue.context.label.contains("офлайн")
        case "cancelled-job", "stale-job", "path-loss", "prepare-timeout", "prepare-progress", "empty-window":
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { host.prepared.count == 3 }
            guard let anchor = queue.currentEntry, host.prepared.count == 3 else { return false }
            let original = queue.entries
            let sent = host.queueManifests.count
            host.prepared = []
            host.snapshot["nextEntryId"] = nil
            host.snapshot["count"] = 1
            let reason: String
            switch scenario {
            case "path-loss":
                store.offline = true
                queue.handleNetworkChange(offline: true)
                reason = "path"
            case "empty-window":
                let previousProvider = NativeServerApp.fixture!
                NativeServerApp.fixture = { path, body in
                    if path == "/api/mobile/native-sources", body["offlineOnly"] as? Bool == false { return ["items": []] }
                    return try await previousProvider(path, body)
                }
                queue.refreshUpcomingTransitions()
                reason = "empty_window"
            default:
                let failure: [String: Any] = ["jobId": "late", "running": false, "failedCount": 1,
                    "state": scenario == "cancelled-job" ? "cancelled" : "failed",
                    "mediaProgress": scenario == "prepare-progress", "reason": "preparation_timeout"]
                var event = host.snapshot
                event["preparation"] = failure
                host.snapshot["preparation"] = scenario == "stale-job" ? ["jobId": "new"] : failure
                queue.syncFromHost(event)
                reason = "preparation_timeout"
            }
            if ["cancelled-job", "stale-job", "prepare-progress"].contains(scenario) {
                try await Task.sleep(nanoseconds: 120_000_000)
                let retried = host.queueManifests.count > sent
                return queue.entries == original && queue.currentEntry == anchor && MoraPlaybackJournal.fallbacks.isEmpty &&
                       (scenario == "prepare-progress" ? retried && host.prepared.count == 3 : !retried)
            }
            try await wait { host.prepared.first != nil && queue.entries.dropFirst().first.map { ids.contains($0.trackId) } == true }
            guard queue.currentEntry == anchor, MoraPlaybackJournal.fallbacks.isEmpty, !host.prepared.isEmpty else { return false }
            try await queue.command("nexttrack")
            queue.syncFromHost(host.snapshot)
            guard let selection = queue.currentEntry, ids.contains(selection.trackId), MoraPlaybackJournal.fallbacks.count == 1,
                  let receipt = MoraPlaybackJournal.fallbacks.first else { return false }
            print("confirmed=\(receipt["reason"] ?? "missing") oldPlaying=false ready=\(receipt["ready"] ?? -1)")
            return receipt["reason"] as? String == reason && (receipt["remaining"] as? Int ?? -1) >= 0
        default: return try await checkWaveNetwork()
        }
    }

    @MainActor func checkWaveNetwork() async throws -> Bool {
        switch scenario {
        #if MORA_LOOPBACK
        case "media-skip", "pause-stall", "change-stall":
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { host.prepared.count == 3 }
            guard host.starts == ["remote-1"] else { return false }
            host.prepared = []
            host.snapshot["nextEntryId"] = nil
            host.snapshot["count"] = 1
            host.measureLocalPCM = true
            if scenario != "media-skip" {
                let previous = queue.currentEntry
                let pending = Task { @MainActor in try await queue.command("nexttrack") }
                try await Task.sleep(nanoseconds: 120_000_000)
                if scenario == "pause-stall" { try await queue.command("pause") }
                else { try await queue.play(trackIds: ids, at: 1, context: .init(type: "liked", id: nil, label: "Любимое")) }
                try await pending.value
                guard MoraPlaybackJournal.fallbacks.isEmpty else { return false }
                if scenario == "pause-stall" {
                    return queue.currentEntry == previous && host.snapshot["playing"] as? Bool == false && host.starts == ["remote-1"]
                }
                return queue.waveSource == nil && queue.currentEntry?.trackId == ids[1] && host.starts == ["remote-1", ids[1]] &&
                       host.firstPCM != nil
            }
            do { try await queue.command("nexttrack") }
            catch { print("Next failed before selecting a download"); return false }
            guard let selected = queue.currentEntry else { return false }
            return !store.offline && queue.waveSource == "yandex" && ids.contains(selected.trackId) &&
                   host.firstPCM != nil && host.snapshot["entryId"] as? String == selected.entryId &&
                   MoraPlaybackJournal.fallbacks.count == 1 && MoraPlaybackJournal.fallbacks.first?["reason"] as? String == "media_stall"
        #endif
        case "stale-host":
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { host.prepared.count == 3 }
            let obsolete = host.snapshot
            try await queue.command("nexttrack")
            let current = queue.currentEntry
            guard current?.trackId == "remote-2" else { return false }
            // The mini player dispatched this poll before the skip, but its main-actor task arrives later.
            queue.syncFromHost(obsolete)
            print("afterLatePoll=\(queue.currentEntry?.trackId ?? "-")")
            return queue.currentEntry == current && host.snapshot["entryId"] as? String == current?.entryId
        case "station-failure", "artist":
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { host.prepared.count == 3 }
            let old = queue.currentEntry, oldContext = queue.context
            var failed = false
            do {
                if scenario == "artist" { try await queue.startArtistRadio(artist: "Fixture", source: "online", tracks: []) }
                else { try await queue.startWave(source: "own", offline: false) }
            } catch { failed = true }
            print("failed=\(failed) source=\(queue.waveSource ?? "-") retained=\(queue.currentEntry == old) requests=\(waves)")
            return failed && queue.currentEntry == old && queue.context == oldContext && queue.waveSource == "yandex" &&
                   queue.handlesNext && host.starts == ["remote-1"] && (scenario != "artist" || waves == 1)
        case "wifi-next", "wifi-empty", "no-next":
            // No path change, user requests Next while the last visible song is still playing.
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { host.prepared.count == 3 }
            // Remove the other rows in the UI so this explicit Next owns the last-slot request.
            for entry in queue.entries.dropFirst() { try await queue.editQueue(action: "remove", entryId: entry.entryId) }
            let anchor = queue.currentEntry
            var errorCode = 0
            do { try await queue.command("nexttrack") } catch { errorCode = (error as NSError).code }
            try await Task.sleep(nanoseconds: 150_000_000)
            let visible = queue.entries.count - queue.index - 1
            print("wifi=true requests=\(waves) error=\(errorCode) visible=\(visible) starts=\(host.starts)")
            if scenario == "no-next" { return errorCode == 3 && visible == 0 && queue.currentEntry == anchor }
            guard errorCode == 0, queue.currentEntry != anchor, let current = queue.currentEntry,
                  host.snapshot["entryId"] as? String == current.entryId, !store.offline else { return false }
            if scenario == "wifi-empty" { return current.trackId == "remote-2" && waves <= 4 }
            return ids.contains(current.trackId)
        case "prime-wave", "moving-refill", "wifi-prepared", "wifi-burst", "stale-refill", "wifi-concurrent", "prepare-loss", "media-next":
            try await queue.startWave(source: "yandex", offline: false)
            try await wait { host.prepared.count == 3 }
            guard host.prepared.count == 3 else { return false }
            let confirmed = host.prepared
            if scenario == "prime-wave" {
                print("primed=\(store.primed)")
                return store.primed == ["3"]
            }
            if scenario == "moving-refill" {
                host.prepared = Array(confirmed.prefix(2))
                host.snapshot["count"] = 3
                host.snapshot["preparation"] = ["jobId": "retained", "running": true, "loadingEntryId": confirmed[2]] as [String: Any]
                let manifests = host.queueManifests.count
                try await queue.command("nexttrack")
                try await wait { waves == 2 }
                try await queue.command("nexttrack")
                try await Task.sleep(nanoseconds: 120_000_000)
                print("refills=\(waves - 1) tracks=\(queue.entries.count) restarts=\(host.queueManifests.count - manifests)")
                guard waves == 2, queue.entries.count == 7, host.queueManifests.count == manifests else { return false }
                host.prepared = [confirmed[2]]
                host.snapshot["count"] = 4
                host.snapshot["nextEntryId"] = confirmed[2]
                host.snapshot["preparation"] = ["jobId": "retained", "running": false] as [String: Any]
                queue.syncFromHost(host.snapshot)
                try await wait { host.prepared.count == 4 }
                return host.prepared.first == confirmed[2] && host.prepared.count == 4 && host.queueManifests.count == manifests + 1
            }
            if scenario == "prepare-loss" {
                host.snapshot["preparation"] = ["running": false, "jobId": "fixture", "reason": "connection", "failedCount": 1] as [String: Any]
                queue.syncFromHost(host.snapshot)
                try await Task.sleep(nanoseconds: 80_000_000)
                let kept = host.prepared == confirmed && !queue.context.label.contains("офлайн")
                print("laterFailureKeptReady=\(kept)")
                return kept
            }
            if scenario == "wifi-concurrent" {
                let tasks = (0..<9).map { _ in Task { @MainActor in try await queue.command("nexttrack") } }
                var errors = 0
                for task in tasks { do { try await task.value } catch { errors += 1 } }
                let consumed = queue.entries.prefix(queue.index + 1).map(\.trackId)
                print("concurrentNext=9 errors=\(errors) index=\(queue.index) unique=\(Set(consumed).count) selections=\(host.selections.count - 1)")
                #if !MORA_BASELINE
                guard host.selections.count == 2, host.selections.last == queue.currentEntry?.entryId else { return false }
                #endif
                return errors == 0 && queue.index == 9 && Set(consumed).count == 10 && consumed.allSatisfy { $0.hasPrefix("remote-") }
            }
            if scenario == "wifi-prepared" {
                failRefill = true
                queue.refreshUpcomingTransitions()
                try await wait({ manifestTimeouts == 1 }, seconds: 4.5)
                try await Task.sleep(nanoseconds: 100_000_000)
                print("timeouts=\(manifestTimeouts) retained=\(host.prepared == confirmed) future=\(queue.entries.dropFirst().map(\.trackId))")
                guard manifestTimeouts == 1, host.prepared == confirmed else { return false }
                try await queue.command("nexttrack")
                return queue.currentEntry?.entryId == confirmed.first && !queue.context.label.contains("офлайн")
            }
            if scenario == "stale-refill" {
                delayRefill = true
                try await queue.command("nexttrack")
                try await wait { waves > 1 }
                try await queue.play(trackIds: ids, at: 1, context: context)
                try await Task.sleep(nanoseconds: 100_000_000)
                return queue.entries.map(\.trackId) == ids && queue.waveSource == nil && queue.currentEntry?.trackId == ids[1]
            }
            var moves: [String] = [], errors = 0
            for i in 1...9 {
                if scenario == "media-next" {
                    // Force Next through prepareStart rather than the warm-deck shortcut.
                    host.prepared = []
                    host.snapshot["nextEntryId"] = nil
                    host.snapshot["count"] = 1
                }
                failRefill = scenario == "wifi-burst" && (i == 2 || i == 6)
                do { try await queue.command("nexttrack") } catch { errors += 1 }
                moves.append(queue.currentEntry?.trackId ?? "-")
                try await Task.sleep(nanoseconds: 160_000_000)
            }
            print("next=9 errors=\(errors) requests=\(waves) timeouts=\(manifestTimeouts) sequence=\(moves)")
            let correct = errors == 0 && moves == (2...10).map { "remote-\($0)" }
            if scenario == "media-next" { return correct && host.starts.count == 10 && MoraPlaybackJournal.fallbacks.isEmpty }
            return correct && manifestTimeouts > 0
        default: return try await checkBoundary()
        }
    }

    @MainActor func checkBoundary() async throws -> Bool {
        switch scenario {
        case "wrong-row":
            store.offline = true
            try await queue.play(trackIds: ids, at: 0, context: context)
            return host.starts == [ids[0]] && remoteLookups == 0
        case "pause", "stale", "pause-manifest", "pause-own":
            try await queue.play(trackIds: ids, at: 0, context: context)
            let before = queue.currentEntry
            let pending = Task { @MainActor in try await queue.startWave(source: scenario == "pause-own" ? "own" : "yandex", offline: false) }
            try await wait { ["pause-manifest", "pause-own"].contains(scenario) ? beganManifest : waves > 0 }
            if scenario == "stale" {
                try await queue.play(trackIds: ids, at: 1, context: context)
            } else {
                try await queue.command("pause")
            }
            try await pending.value
            print("starts=\(host.starts) playing=\(host.snapshot["playing"]!) wave=\(queue.waveSource ?? "-")")
            if scenario == "stale" { return queue.waveSource == nil && host.starts == ids && queue.currentEntry?.trackId == ids[1] }
            return host.snapshot["playing"] as? Bool == false && queue.currentEntry == before && queue.waveSource == nil && host.starts.count == 1
        case "edge", "boundary", "drop", "offline-only", "missing-first", "filtered-recovery":
            store.offline = scenario != "edge"
            let started = ProcessInfo.processInfo.systemUptime
            try await queue.startWave(source: "yandex", offline: store.offline, offlineOnly: scenario == "offline-only")
            print("fallbackMs=\(Int((ProcessInfo.processInfo.systemUptime - started) * 1000)) cancelled=\(cancelled)")
            guard let local = queue.currentEntry, ids.contains(local.trackId), remoteLookups == 0,
                  queue.waveSource == "yandex", scenario != "edge" || cancelled else { return false }
            store.offline = true
            queue.handleNetworkChange(offline: true)
            try await wait { !host.queueManifests.isEmpty }
            let initialWaveCount = waves
            store.offline = false
            queue.handleNetworkChange(offline: false)
            try await wait({ waves > initialWaveCount }, seconds: 2.5)
            try await Task.sleep(nanoseconds: 100_000_000)
            let tail = queue.entries.dropFirst().first
            let previous = host.queueManifests.last?["previous"] as? [String: Any]
            let canBlend = previous?["mixingAllowed"] as? Bool == true
            print("requests=\(waves) tail=\(tail?.trackId ?? "-") canBlend=\(canBlend) starts=\(host.starts.count)")
            guard queue.currentEntry == local, host.starts.count == 1, queue.waveSource == "yandex" else { return false }
            if scenario == "offline-only" { return waves == 0 && queue.entries.allSatisfy { ids.contains($0.trackId) } }
            if scenario == "drop" { return waves > 0 && queue.entries.allSatisfy { ids.contains($0.trackId) } }
            #if !MORA_BASELINE
            guard !queue.upcomingLabel.contains("офлайн") else { return false }
            #endif
            guard let tail, tail.trackId == (scenario == "missing-first" ? "remote-2" : "remote-1"), !canBlend, queue.context.label.contains("офлайн"),
                  previous?["endOfTrackOnly"] as? String == local.entryId else { return false }
            queue.refreshUpcomingTransitions()
            try await Task.sleep(nanoseconds: 60_000_000)
            guard (host.queueManifests.last?["previous"] as? [String: Any])?["endOfTrackOnly"] as? String == local.entryId else { return false }
            host.snapshot["entryId"] = tail.entryId
            host.snapshot["index"] = 1
            queue.syncFromHost(host.snapshot)
            try await Task.sleep(nanoseconds: 60_000_000)
            let policy = host.queueManifests.last?["previous"] as? [String: Any]
            return queue.currentEntry == tail && host.starts.count == 1 && !queue.context.label.contains("офлайн") &&
                   policy?["endOfTrackOnly"] == nil && policy?["mixingAllowed"] as? Bool == true
        default: fatalError("Unknown scenario: \(scenario)")
        }
    }
}

Task { @MainActor in
    do {
        let queue = NativeQueueController.shared
        let root = NativeServerApp.root
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try NativeProbeWave.make(track: 0, seconds: 0.1).write(to: root.appendingPathComponent("fixture.wav"))
        try NativeProbeWave.make(track: 1, seconds: 0.1).write(to: root.appendingPathComponent("other.wav"))
        if let scenario = CommandLine.arguments.dropFirst().first, scenario != "core" {
            let passed = try await runScenario(scenario, queue)
            try FileManager.default.removeItem(at: root)
            exit(passed ? 0 : 1)
        }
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
        // A non-Wave entry gets one retry. A stalled Wave must use downloads instead.
        try await queue.play(trackIds: ["ya101"], at: 0, context: .init(type: "album", id: "fixture", label: "Test"))
        precondition(NativeMixHost.shared.timedOut)
        NativeMixHost.shared.starts = []
        try await queue.startWave(source: "yandex", offline: false)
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
        #if MORA_BASELINE
        precondition(host.starts == ["ya101", "ya102", "ya103"])
        #else
        precondition(host.starts == ["ya101", "ya103"])
        #endif
        precondition(queue.entries.count == 4 && queue.currentEntry?.yandexId == "103:10")
        NativeServerApp.fail = false
        NativeServerApp.failStart = true
        do {
            try await queue.startTrackWave("ya103", title: "Test")
            fatalError("Expected failed start")
        } catch { precondition(queue.currentEntry?.trackId == "ya103" && queue.entries.count == 4) }
        NativeMixHost.shared.snapshot = ["playing": true, "entryId": queue.currentEntry!.entryId]
        let coldStarts = host.starts.count
        try await queue.command("nexttrack")
        precondition(queue.currentEntry?.yandexId == "104:10" && host.starts.count == coldStarts)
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
        try FileManager.default.removeItem(at: root)
        exit(0)
    } catch {
        try? FileManager.default.removeItem(at: NativeServerApp.root)
        print("FAIL: \(error)")
        exit(1)
    }
}
dispatchMain()
