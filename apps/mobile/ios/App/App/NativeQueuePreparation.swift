import AVFoundation
import Foundation
import CryptoKit

/// Measure the file the decoder actually received, including user-bound versions.
/// Entry IDs separate upcoming tracks from the one already on screen.
enum NativeStreamInfo {
    static let changed = Notification.Name("MoraStreamFormatChanged")
    private static let labels: NSCache<NSString, NSString> = {
        let cache = NSCache<NSString, NSString>()
        cache.countLimit = 96
        return cache
    }()
    static func label(_ entry: String) -> String? { labels.object(forKey: entry as NSString) as String? }

    static func inspect(_ url: URL, entry: String) {
        guard !entry.isEmpty, let file = try? AVAudioFile(forReading: url) else { return }
        let sourceFormat = file.fileFormat
        let format = sourceFormat.streamDescription.pointee
        let codec: String
        let lossless: Bool
        switch format.mFormatID {
        case kAudioFormatFLAC: codec = "FLAC"; lossless = true
        case kAudioFormatAppleLossless: codec = "ALAC"; lossless = true
        case kAudioFormatLinearPCM: codec = "PCM"; lossless = true
        case kAudioFormatMPEGLayer3: codec = "MP3"; lossless = false
        case kAudioFormatMPEG4AAC, kAudioFormatMPEG4AAC_HE, kAudioFormatMPEG4AAC_HE_V2: codec = "AAC"; lossless = false
        case kAudioFormatOpus: codec = "Opus"; lossless = false
        default: return
        }
        let rate = format.mSampleRate
        guard rate.isFinite, rate > 0 else { return }
        let tier = lossless ? (rate > 48000 ? "Hi-Res Lossless" : "Lossless") : "с потерями"
        let khz = String(format: "%g", rate / 1000)
        labels.setObject("\(tier) · \(codec) · \(khz) кГц" as NSString, forKey: entry as NSString)
        DispatchQueue.main.async { NotificationCenter.default.post(name: changed, object: entry) }
    }
}

/// Failures that only the app's server can persist. The preparation and mix-host tests compile
/// this file without NativeServerApp, so the app installs the real sender and the tests leave it unset.
enum NativeServerReporting {
    private final class Sink: @unchecked Sendable {
        private let lock = NSLock()
        private var handler: ((String, [String: String]) -> Void)?
        func install(_ handler: @escaping (String, [String: String]) -> Void) {
            lock.lock(); self.handler = handler; lock.unlock()
        }
        func report(_ path: String, _ body: [String: String]) {
            lock.lock(); let handler = self.handler; lock.unlock()
            handler?(path, body)
        }
    }
    private static let sink = Sink()
    static func install(_ handler: @escaping (String, [String: String]) -> Void) { sink.install(handler) }
    static func report(_ path: String, body: [String: String]) { sink.report(path, body) }
}

/// One sleeping producer, released by native audible-track changes, not by page timers.
final class NativePreparationGate: @unchecked Sendable {
    private let lock = NSLock()
    private var audible: Int
    private var depth = 2
    private var stopped = false
    private var waiter: (Int, CheckedContinuation<Bool, Never>)?
    var snapshot: [String: Int] {
        lock.lock(); defer { lock.unlock() }
        return ["gateUpper": audible + depth, "gateWaiting": waiter?.0 ?? -1]
    }
    init(index: Int) { audible = index }
    func advance(_ index: Int) {
        lock.lock(); audible = max(audible, index)
        let wake = waiter.flatMap { $0.0 <= audible + depth ? $0.1 : nil }
        if wake != nil { waiter = nil }; lock.unlock(); wake?.resume(returning: true)
    }
    func cancel() {
        lock.lock(); stopped = true; let wake = waiter?.1; waiter = nil; lock.unlock(); wake?.resume(returning: false)
    }
    /// depth: how many songs past the audible one may be prepared (NativeMixTimeline.aheadDepth).
    func wait(_ index: Int, depth: Int = 2) async -> Bool {
        await withCheckedContinuation { continuation in
            lock.lock(); self.depth = depth
            if stopped { lock.unlock(); continuation.resume(returning: false) }
            else if index <= audible + depth { lock.unlock(); continuation.resume(returning: true) }
            else { waiter = (index, continuation); lock.unlock() }
        }
    }
}

/// All expensive work happens here, outside the mixer/AVAudioEngine control queue.
/// The immutable handoff contains the known queue, so there is no WebView request
/// between songs. Signed addresses/credentials are memory-only and never logged.
/// A restored recording that decoded but does not match the catalog duration.
private enum RestoredMismatch: Error { case duration }

final class NativeQueuePreparation: @unchecked Sendable {
    let ticket = NativePreparationTicket()
    let gate: NativePreparationGate
    let analysis: NativeMixAnalysis
    private let jobId = UUID().uuidString
    private let lock = NSLock()
    private var cached: [String: Any] = ["state": "idle", "ready": 0, "remaining": 0]
    private var failureCount = 0
    private var running = true
    private var repeats = false
    private var updated = ProcessInfo.processInfo.systemUptime
    private var item: NativePreparationTicket? // the song being prepared; nil once the host plays it while growing
    var snapshot: [String: Any] {
        lock.lock(); var result = cached; result["running"] = running
        result["hasMore"] = running && ((cached["remaining"] as? Int ?? 0) > 0 || repeats)
        result["stageSeconds"] = max(0, ProcessInfo.processInfo.systemUptime - updated); lock.unlock()
        result["jobId"] = jobId; result["analysis"] = analysis.snapshot
        for (key, value) in gate.snapshot { result[key] = value }; return result
    }
    var hasRemaining: Bool { !ticket.cancelled && snapshot["hasMore"] as? Bool == true }
    /// Songs not yet handed to the host; a repeating queue never runs out.
    var remainingItems: Int {
        guard hasRemaining else { return 0 }
        lock.lock(); defer { lock.unlock() }
        return repeats ? NativeMixTimeline.maxPendingSkips : cached["remaining"] as? Int ?? 0
    }
    init(index: Int, remaining: Int = 0, loopCount: Int = 0, analysis: NativeMixAnalysis = NativeMixAnalysis()) {
        self.analysis = analysis
        gate = NativePreparationGate(index: index); repeats = loopCount > 0
        cached = ["state": "starting", "ready": 0, "remaining": max(remaining, loopCount)]
    }
    func cancel(keepAnalysis: Bool = false) {
        ticket.cancel(); gate.cancel()
        lock.lock(); let current = item; lock.unlock(); current?.cancel()
        if !keepAnalysis { analysis.cancel() }
    }
    /// The host started the song still downloading: its download no longer stops with this job.
    func detach() -> NativePreparationTicket {
        lock.lock(); defer { lock.unlock() }
        let current = item ?? NativePreparationTicket()
        item = nil
        return current
    }
    struct InterruptedStream: Error {}

    /// Downloads and decodes one song. A progressive source offers itself through early() once
    /// the startup buffer is decoded; when the host takes it (owned) it receives grow() up to the final length.
    static func produce(_ source: [String: Any], loader: NativeMediaLoader, folder: URL, downloaded: URL, pcm: URL,
                        ticket: NativePreparationTicket, entryID: String = "", networkStartTimeout: TimeInterval? = nil, immediate: Bool = false,
                        early: @escaping (Int) async -> Bool,
                        grow: @escaping (Int, Bool) -> Void) async throws -> (frames: Int, owned: Bool) {
        let deadline = networkStartTimeout.flatMap { timeout -> Task<Void, Never>? in
            guard !["local", "station"].contains(source["kind"] as? String ?? "") else { return nil }
            return ticket.startDeadline(timeout)
        }
        defer { deadline?.cancel() }
        let stream = NativeMixTimeline.progressive(source) ? NativeStreamDecoder(destination: pcm, cancelled: { ticket.cancelled }) : nil
        let load = Task { () async throws -> URL in
            defer { stream?.endInput() }
            let result = try await loader.load(source, to: downloaded, folder: folder, ticket: ticket, sink: stream?.feed)
            ticket.finishedMedia()
            return result
        }
        let fastStart = immediate && source["kind"] as? String == "yandex"
        let threshold = fastStart ? 24_000 : NativeMixTimeline.progressiveStartFrames
        var owned = false, reported = 0
        while let stream, stream.receiving, !ticket.cancelled {
            do { try await Task.sleep(nanoseconds: fastStart && !owned ? 16_000_000 : 40_000_000) } catch { ticket.cancel(); break }
            guard let frames = stream.growingFrames, !ticket.cancelled else { break }
            if owned { if frames - reported >= 12000 { grow(frames, false); reported = frames } }
            else if frames >= threshold, await early(frames) {
                deadline?.cancel()
                owned = true; reported = frames
            }
        }
        do {
            let media = try await load.value
            guard !ticket.cancelled else { throw NativeMediaHTTP.Failure.cancelled }
            NativeStreamInfo.inspect(media, entry: entryID)
            if let stream, !stream.refused, let frames = try? stream.finish() { if owned { grow(frames, true) }; return (frames, owned) }
            guard !owned else { throw NativePCMDecoder.Failure.invalid }
            try? FileManager.default.removeItem(at: pcm) // a stream that failed after its first output
            return (try NativePCMDecoder.decode(media, to: pcm, sampleRate: 48000, cancelled: { ticket.cancelled }), false)
        } catch {
            guard owned else {
                if let failure = ticket.deadlineFailure { throw failure }
                throw error
            }
            // The renderer owns the PCM. A partial input must never publish an EOF.
            throw InterruptedStream()
        }
    }
    private func state(_ code: String, ready: Int, remaining: Int, reason: String = "none", mediaProgress: Bool? = nil,
                       loadingEntryId: String? = nil) {
        lock.lock(); updated = ProcessInfo.processInfo.systemUptime; if code == "failed" { failureCount += 1 }
        cached = ["state": code, "ready": ready, "remaining": remaining, "reason": reason, "failedCount": failureCount]
        if let mediaProgress { cached["mediaProgress"] = mediaProgress }
        if let loadingEntryId { cached["loadingEntryId"] = loadingEntryId }
        lock.unlock()
    }
    func run(folder: URL, manifest: [String: Any], seed: [String: Any], script: String,
             allocate: @escaping @Sendable () async -> Int?,
             accept: @escaping @Sendable (Int, [String: Any]) async -> Bool,
             early: @escaping @Sendable (Int, [String: Any]) async -> Bool = { _, _ in false },
             grow: @escaping @Sendable (Int, Int, Bool) -> Void = { _, _, _ in },
             interrupted: @escaping @Sendable (Int) -> Void = { _ in },
             upgrade: @escaping @Sendable (Int, [String: Any]) -> Void = { _, _ in },
             event: @escaping @Sendable (String, String) -> Void) async {
        defer { finished(); event("finished", "none") }
        guard let raw = manifest["items"] as? [[String: Any]], let from = manifest["from"] as? Int,
              let settings = manifest["settings"] as? [String: Any],
              let previous = manifest["previous"] as? [String: Any] else { return }
        let hosts = Set((raw + (manifest["loopItems"] as? [[String: Any]] ?? [])).compactMap { item -> String? in
            guard let source = item["source"] as? [String: Any], source["allowHTTP"] as? Bool == true,
                  let text = source["url"] as? String else { return nil }; return URL(string: text)?.host
        })
        let ownedHTTP = hosts.isEmpty ? nil : NativeMediaHTTP(allowedHTTPHosts: hosts)
        let http = ownedHTTP ?? NativeMediaHTTP.queueHTTPS
        let loader = NativeMediaLoader(http: http)
        defer { ownedHTTP?.invalidate() }
        var produced = 0, processed = 0, retries = 0, wrapped = -1, at = from
        var batch = raw, cursor = 0
        var restoredFallback = Set<String>()
        let loop = manifest["loopItems"] as? [[String: Any]] ?? []
        let networkStartTimeout = (manifest["networkStartTimeout"] as? NSNumber).map(\.doubleValue)
            .flatMap { (1...30).contains($0) ? $0 : nil }
        configure(remaining: raw.count, loopCount: loop.count)
        var before = previous, previousPCM = seed
        var reusePreviousPCM = false
        if before["entryId"] == nil, let eid = seed["entryId"] { before["entryId"] = eid }
        if before["id"] == nil, let tid = before["trackId"] ?? seed["trackId"] { before["id"] = tid }
        if let frames = seed["totalFrames"] as? Int {
            let est = seed["growing"] as? Bool == true ? (seed["estimatedFrames"] as? Int ?? frames) : frames
            before["duration"] = Double(max(frames, est)) / 48000
        }
        do {
            while !ticket.cancelled {
                if cursor >= batch.count {
                    // A whole repeat pass without one playable song would cycle forever.
                    if loop.isEmpty || wrapped == produced { break }
                    batch = loop; cursor = 0; wrapped = produced
                }
                var item = batch[cursor]; cursor += 1
                processed += 1
                if let entry = item["entryId"] as? String, restoredFallback.contains(entry),
                   var original = item["source"] as? [String: Any] {
                    original.removeValue(forKey: "substitutes")
                    item["source"] = original
                }
                state("waiting", ready: produced, remaining: batch.count - cursor + 1)
                guard await gate.wait(at, depth: NativeMixTimeline.aheadDepth(item["source"] as? [String: Any])), !ticket.cancelled else { break }
                guard let fileKey = await allocate(), (0..<1_000_000).contains(fileKey),
                      let source = item["source"] as? [String: Any] else { throw NativeMediaLoader.Failure.source }
                let hadRestored = !((source["substitutes"] as? [String])?.isEmpty ?? true)
                let downloaded = folder.appendingPathComponent("\(UUID().uuidString).media")
                let pcm = folder.appendingPathComponent("\(fileKey).f32le")
                var committed = false, created = false
                let itemTicket = NativePreparationTicket()
                lock.lock(); self.item = itemTicket; lock.unlock()
                defer { lock.lock(); if self.item === itemTicket { self.item = nil }; lock.unlock() }
                do {
                    defer {
                        try? FileManager.default.removeItem(at: downloaded)
                        if created && !committed { try? FileManager.default.removeItem(at: pcm) }
                    }
                    state("downloading", ready: produced, remaining: max(0, batch.count - cursor + 1),
                          loadingEntryId: item["entryId"] as? String)
                    event("stage", "downloading")
                    created = true
                    let index = at
                    func describe(_ frames: Int) -> [String: Any] {
                        var track: [String: Any] = ["file": fileKey, "totalFrames": frames,
                            "title": item["title"] ?? "", "artist": item["artist"] ?? "", "entryId": item["entryId"] ?? "",
                            "trackId": item["trackId"] ?? "", "gainDb": 0.0]
                        if let genre = item["genre"] { track["genre"] = genre }
                        if let artwork = item["artwork"] { track["artwork"] = artwork }
                        if let text = item["coverUrl"] as? String, let url = URL(string: text) {
                            track["coverUrl"] = text
                            if let host = url.host, hosts.contains(host) { track["artworkHTTPHost"] = host }
                        }
                        return track
                    }
                    let decoded: (frames: Int, owned: Bool)
                    if wrapped >= 0, loop.count == 1, reusePreviousPCM,
                       let entryId = item["entryId"] as? String, before["entryId"] as? String == entryId,
                       before["trackId"] as? String == item["trackId"] as? String,
                       let previousKey = previousPCM["file"] as? Int, let previousFrames = previousPCM["totalFrames"] as? Int,
                       (try? FileManager.default.linkItem(at: folder.appendingPathComponent("\(previousKey).f32le"), to: pcm)) != nil {
                        // Each occurrence keeps its own key and lease for the renderer.
                        decoded = (previousFrames, false)
                    } else {
                        decoded = try await Self.produce(source, loader: loader, folder: folder, downloaded: downloaded, pcm: pcm,
                            ticket: itemTicket, entryID: item["entryId"] as? String ?? "", networkStartTimeout: networkStartTimeout,
                            immediate: networkStartTimeout != nil, early: { frames in
                                var track = describe(frames); track["growing"] = true
                                track["estimatedFrames"] = NativeMixTimeline.estimatedFrames(item, decoded: frames)
                                let accepted = await early(index, track)
                                if accepted { committed = true }
                                return accepted
                            }, grow: { frames, final in grow(fileKey, frames, final) })
                    }
                    let (frames, owned) = decoded
                    let expectedDuration = (item["duration"] as? NSNumber)?.doubleValue ?? 0
                    if !owned, hadRestored, expectedDuration > 0,
                       abs(Double(frames) / 48000 - expectedDuration) > max(1, expectedDuration * 0.02) {
                        throw RestoredMismatch.duration
                    }
                    // A song the host already plays is committed even if this job was replaced meanwhile.
                    committed = owned
                    if !owned { guard !ticket.cancelled else { throw NativeMediaHTTP.Failure.cancelled } }
                    var next = item
                    next["id"] = item["trackId"]; next["duration"] = Double(frames) / 48000
                    var track = describe(frames)
                    if !(previousPCM["growing"] as? Bool == true && (before["duration"] as? Double ?? 0) < 15),
                       let reserve = NativeMixTimeline.reserve(before: before, next: next, frames: frames, settings: settings) {
                        track.merge(reserve) { _, new in new }
                    }
                    if !owned { committed = await accept(at, track) }
                    guard committed else {
                        if !ticket.cancelled { state("failed", ready: produced, remaining: batch.count - cursor, reason: "commit"); event("failed", "commit") }
                        break
                    }
                    // PCM readiness never waits for seed/candidate MIR or planning.
                    // Analysis has its own bounded serial executor and pinned file leases.
                    if !ticket.cancelled && (before["mixingAllowed"] as? Bool == true || next["mixingAllowed"] as? Bool == true) {
                        analysis.enqueue(folder: folder, before: before, previousPCM: previousPCM,
                                         next: next, pcm: track, index: at, script: script, settings: settings,
                                         upgrade: upgrade, event: event)
                    }
                    before = next; previousPCM = track; at += 1; produced += 1; retries = 0
                    reusePreviousPCM = !owned
                    state("ready", ready: produced, remaining: batch.count - cursor); event("ready", "none")
                } catch is InterruptedStream {
                    interrupted(fileKey)
                    return
                } catch {
                    if ticket.cancelled { break }
                    if let timeout = error as? NativePreparationTimeout, !hadRestored {
                        state("failed", ready: produced, remaining: 0, reason: "preparation_timeout", mediaProgress: timeout.mediaProgress)
                        event("failed", "preparation_timeout")
                        return
                    }
                    if networkStartTimeout != nil, NativeMediaHTTP.Failure.isConnectionLoss(error), !hadRestored {
                        // Each attempt gets a fresh ticket. Preserve queue order on transient loss.
                        if retries < 2 {
                            retries += 1
                            cursor -= 1
                            processed -= 1
                            state("retrying", ready: produced, remaining: batch.count - cursor, reason: "connection")
                            event("retry", "connection")
                            try? await Task.sleep(nanoseconds: UInt64(retries) * 500_000_000)
                            continue
                        }
                        state("failed", ready: produced, remaining: 0, reason: "connection", mediaProgress: itemTicket.requestedMedia ? itemTicket.mediaProgress : nil)
                        event("failed", "connection")
                        return
                    }
                    // A restored recording that failed to transfer, decode or match its
                    // duration is replaced once by the normal account stream.
                    if let entry = item["entryId"] as? String, hadRestored, !restoredFallback.contains(entry) {
                        restoredFallback.insert(entry)
                        if (error is RestoredMismatch || NativeMediaHTTP.Failure.invalidSubstitute(error)),
                           let bad = (source["substitutes"] as? [String])?.first {
                            NativeServerReporting.report("/api/mobile/yandex-substitute-failed", body: ["url": bad])
                        }
                        retries = 0
                        cursor -= 1
                        processed -= 1
                        event("fallback", "restored")
                        continue
                    }
                    let code: String
                    switch error {
                    case NativeMediaHTTP.Failure.http(let status): code = "http_\(status)"
                    case NativeMediaHTTP.Failure.transport(let status): code = "network_\(status)"
                    case NativeMediaHTTP.Failure.tooLarge, NativePCMDecoder.Failure.limit: code = "size_limit"
                    case NativeMediaLoader.Failure.encrypted: code = "encrypted"
                    case NativePreparationCore.Failure.analysis: code = "analysis"
                    case RestoredMismatch.duration: code = "duration"
                    default:
                        let native = error as NSError
                        code = [AVFoundationErrorDomain, NSOSStatusErrorDomain].contains(native.domain) ? "decode_\(native.code)" : "preparation"
                    }
                    if let delay = NativeMixTimeline.retryDelay(code, attempt: retries) {
                        retries += 1
                        state("retrying", ready: produced, remaining: batch.count - cursor + 1, reason: code); event("retry", code)
                        let until = ProcessInfo.processInfo.systemUptime + delay
                        while !ticket.cancelled && ProcessInfo.processInfo.systemUptime < until { try? await Task.sleep(nanoseconds: 250_000_000) }
                        cursor -= 1; processed -= 1; continue
                    }
                    // An unavailable song is skipped; the producer stops only when the manifest is exhausted.
                    retries = 0
                    state("failed", ready: produced, remaining: batch.count - cursor, reason: code); event("failed", code)
                }
            }
            if ticket.cancelled { state("cancelled", ready: produced, remaining: 0) }
            else if loop.isEmpty && cursor == batch.count { state("complete", ready: produced, remaining: 0) }
        } catch {
            if !ticket.cancelled { state("failed", ready: produced, remaining: max(0, raw.count - processed), reason: "analysis"); event("failed", "analysis") }
        }
    }
    private func finished() { lock.lock(); running = false; lock.unlock() }
    private func configure(remaining: Int, loopCount: Int) {
        lock.lock(); repeats = loopCount > 0; cached["remaining"] = max(remaining, loopCount); lock.unlock()
    }

}

/// MIR has no dependency edge back into the PCM producer. One executor also
/// prevents cancelled, synchronous JS calls from running concurrently on new VMs.
final class NativeMixAnalysis: @unchecked Sendable {
    private static let executor = DispatchQueue(label: "ru.mora.mir", qos: .utility)
    // Accessed only on executor. Script identity versions the content-addressed cache.
    private static var core: NativePreparationCore?
    private static var scriptKey = ""
    private static var cache: [String: [String: Any]] = [:]
    private static var cacheOrder: [String] = []
    private static var trackAnalyses: [String: [String: Any]] = [:]
    private static var trackAnalysesOrder: [String] = []
    // Results of the bundled analyzer survive relaunches: playlists are not re-analyzed
    // every session. Test/override scripts stay memory-only.
    private static let disk = try? FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        .appendingPathComponent("MORA/mir", isDirectory: true)
    private static let bundledScriptKey: String? = Bundle.main.url(forResource: "native-preparation", withExtension: "js", subdirectory: "public")
        .flatMap { try? Data(contentsOf: $0) }.map { SHA256.hash(data: $0).map { String(format: "%02x", $0) }.joined() }
    /// Set once at launch by the app (NativeRustAnalysis); test hosts without the static library keep the script analyzer.
    static var compiled: (version: String,
        analyze: (Int, @escaping () -> Bool, ((UnsafeRawPointer, Int) throws -> Void) throws -> Void) throws -> [String: Any]?)?

    static var levels: ((Int, @escaping () -> Bool, ((UnsafeRawPointer, Int) throws -> Void) throws -> Void) throws -> [String: Any]?)?
    // Serial executor only. Partial measurements must never enter the DJ analysis cache.
    private static var levelsCache: [PcmIdentity: [String: Any]] = [:]

    private struct PcmIdentity: Hashable {
        let device: UInt64, inode: UInt64, bytes: UInt64
        let modified: Date, created: Date

        init?(_ url: URL) {
            guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
                  let device = attributes[.systemNumber] as? NSNumber,
                  let inode = attributes[.systemFileNumber] as? NSNumber,
                  let bytes = attributes[.size] as? NSNumber,
                  let modified = attributes[.modificationDate] as? Date,
                  let created = attributes[.creationDate] as? Date else { return nil }
            self.device = device.uint64Value; self.inode = inode.uint64Value; self.bytes = bytes.uint64Value
            self.modified = modified; self.created = created
        }
    }
    // Only the MIR executor touches this cache. The hard links share a file identity across pairs.
    private static var fingerprints: [PcmIdentity: String] = [:]
    private let lock = NSLock()
    private var pending: [Request] = []
    private var active: Request?
    private var stopped = false
    private var audible = -1
    private var failures = 0
    private var allowedFiles: [Int: Int]?
    private var cached: [String: Any] = ["state": "idle"]
    private var updated = ProcessInfo.processInfo.systemUptime
    var snapshot: [String: Any] {
        lock.lock(); defer { lock.unlock() }
        var result = cached; result["queued"] = pending.count; result["failedCount"] = failures
        result["stageSeconds"] = max(0, ProcessInfo.processInfo.systemUptime - updated)
        return result
    }
    private final class Source {
        let value: [String: Any], url: URL, frames: Int
        init(folder: URL, value: [String: Any], pcm: [String: Any]) throws {
            guard let file = pcm["file"] as? Int, let frames = pcm["totalFrames"] as? Int else { throw NativePreparationCore.Failure.analysis }
            self.frames = frames
            // Never retain source URLs or credentials in the analysis queue/cache.
            self.value = ["id": value["trackId"] ?? "", "entryId": pcm["entryId"] ?? "", "duration": Double(frames) / 48000,
                          "genre": value["genre"] as? String ?? "", "mixingAllowed": value["mixingAllowed"] ?? false,
                          "analysis": value["analysis"] ?? NSNull(),
                          "album": value["album"] ?? "", "albumArtist": value["albumArtist"] ?? "",
                          "trackNo": value["trackNo"] ?? NSNull(), "discNo": value["discNo"] ?? NSNull()]
            url = folder.appendingPathComponent("\(UUID().uuidString).mir-pcm")
            // A private hard link pins the PCM independently of playback pruning.
            try FileManager.default.linkItem(at: folder.appendingPathComponent("\(file).f32le"), to: url)
        }
        deinit { try? FileManager.default.removeItem(at: url) }
    }
    private final class Request: @unchecked Sendable {
        let id = UUID().uuidString, ticket = NativePreparationTicket()
        let a: Source, b: Source, index: Int, script: String, settings: [String: Any], pcm: [String: Any]
        let upgrade: @Sendable (Int, [String: Any]) -> Void
        let event: @Sendable (String, String) -> Void
        init(a: Source, b: Source, index: Int, script: String, settings: [String: Any], pcm: [String: Any],
             upgrade: @escaping @Sendable (Int, [String: Any]) -> Void, event: @escaping @Sendable (String, String) -> Void) {
            self.a = a; self.b = b; self.index = index; self.script = script; self.settings = settings
            self.pcm = pcm; self.upgrade = upgrade; self.event = event
        }
    }
    func cancel() {
        lock.lock(); stopped = true; active?.ticket.cancel(); pending.removeAll(); lock.unlock()
    }
    func advance(_ index: Int) {
        lock.lock(); audible = max(audible, index)
        if let active, active.index <= audible { active.ticket.cancel() }
        pending.removeAll { $0.index <= audible }; lock.unlock()
    }
    func retain(_ files: [Int: Int]) {
        lock.lock(); allowedFiles = files
        if let active, files[active.index] != active.pcm["file"] as? Int { active.ticket.cancel() }
        pending.removeAll { files[$0.index] != $0.pcm["file"] as? Int }
        lock.unlock()
    }
    func enqueue(folder: URL, before: [String: Any], previousPCM: [String: Any], next: [String: Any], pcm: [String: Any],
                 index: Int, script: String, settings: [String: Any],
                 upgrade: @escaping @Sendable (Int, [String: Any]) -> Void, event: @escaping @Sendable (String, String) -> Void) {
        if let boundary = before["endOfTrackOnly"] as? String, previousPCM["entryId"] as? String == boundary { return }
        if settings["enabled"] as? Bool == false,
           settings["loudnessTarget"] is NSNull || settings["loudnessTarget"] as? String == "off" { return }
        // MIR hashes and reads the whole file: never a song that is still decoding.
        guard previousPCM["growing"] as? Bool != true, pcm["growing"] as? Bool != true else { return }
        do {
            let request = try Request(a: Source(folder: folder, value: before, pcm: previousPCM),
                b: Source(folder: folder, value: next, pcm: pcm), index: index, script: script, settings: settings,
                pcm: pcm, upgrade: upgrade, event: event)
            lock.lock()
            guard !stopped, index > audible, allowedFiles == nil || allowedFiles?[index] == pcm["file"] as? Int else { lock.unlock(); return }
            guard !(active?.index == index && active?.pcm["file"] as? Int == pcm["file"] as? Int),
                  !pending.contains(where: { $0.index == index && $0.pcm["file"] as? Int == pcm["file"] as? Int }) else { lock.unlock(); return }
            // At most one active and two pending pairs. Newer playback windows
            // evict obsolete queued work rather than accumulating PCM leases.
            pending.append(request)
            if pending.count > 2 { pending.removeFirst() }
            let begin = active == nil
            if begin { active = pending.removeFirst() }
            let first = active; lock.unlock()
            if begin, let first { schedule(first) }
        } catch { event("fallback", "analysisLease") }
    }
    private func stage(_ name: String, _ request: Request, role: String = "pair") {
        lock.lock(); updated = ProcessInfo.processInfo.systemUptime
        cached = ["state": name, "jobId": request.id, "toIndex": request.index, "role": role]
        lock.unlock(); request.event("analysis", name)
    }
    private func schedule(_ request: Request) {
        stage("queued", request)
        Self.executor.async { [self] in
            defer {
                lock.lock(); active = nil
                let next = !stopped && !pending.isEmpty ? pending.removeFirst() : nil
                active = next; lock.unlock()
                if let next { schedule(next) }
            }
            do {
                if request.ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
                stage("initializing", request)
                let scriptKey = SHA256.hash(data: Data(request.script.utf8)).map { String(format: "%02x", $0) }.joined()
                if Self.core == nil || Self.scriptKey != scriptKey {
                    Self.core = try NativePreparationCore(script: request.script); Self.scriptKey = scriptKey
                }
                guard let core = Self.core else { throw NativePreparationCore.Failure.script }
                var a = request.a.value, b = request.b.value
                // Missing MIR (thermal, blocked analyzer, unreadable file) must still yield a reserve
                // crossfade: the planner accepts a null analysis, but only cancellation aborts the pair.
                func analysis(_ source: Source, role: String) throws -> Any {
                    do { return try analyze(source, core: core, scriptKey: scriptKey, request: request, role: role) }
                    catch {
                        if request.ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
                        stage("analysisUnavailable", request, role: role)
                        return NSNull()
                    }
                }
                a["analysis"] = try analysis(request.a, role: "seed")
                if let aid = a["id"] as? String, !aid.isEmpty, let dict = a["analysis"] as? [String: Any], dict["version"] != nil {
                    Self.rememberTrackAnalysis(aid, dict)
                }
                b["analysis"] = try analysis(request.b, role: "candidate")
                if let bid = b["id"] as? String, !bid.isEmpty, let dict = b["analysis"] as? [String: Any], dict["version"] != nil {
                    Self.rememberTrackAnalysis(bid, dict)
                }
                if request.ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
                stage("planning", request)
                let result = try core.plan(a: a, b: b, settings: request.settings, sampleRate: 48000)
                if request.ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
                var track = request.pcm; track["gainDb"] = result["gainDb"] ?? 0.0
                track.removeValue(forKey: "transition"); track.removeValue(forKey: "plan")
                track["plan"] = result["plan"]
                var policies: [String: Bool] = [:]
                for source in [request.a, request.b] {
                    if let eid = source.value["entryId"] as? String, !eid.isEmpty {
                        policies[eid] = source.value["mixingAllowed"] as? Bool == true
                    }
                }
                track["_analysisPolicy"] = policies
                if let tr = result["transition"] as? [String: Any], let trigger = tr["triggerFrame"] as? Int,
                   let entry = tr["entryFrame"] as? Int, trigger < request.a.frames, entry < request.b.frames {
                    track["transition"] = tr; track["plan"] = result["plan"]
                }
                request.upgrade(request.index, track)
                stage("complete", request)
            } catch {
                if !request.ticket.cancelled { lock.lock(); failures += 1; lock.unlock() }
                stage(request.ticket.cancelled ? "cancelled" : "fallback", request)
            }
        }
    }
    /// Executor thread only. Lookahead MIR (not the very next transition) drops to
    /// background QoS, which iOS runs on efficiency cores; re-checked at each checkpoint.
    private func pace(_ request: Request) {
        lock.lock(); let urgent = audible < 0 || request.index <= audible + 1; lock.unlock()
        pthread_set_qos_class_self_np(urgent ? QOS_CLASS_UTILITY : QOS_CLASS_BACKGROUND, 0)
    }
    private func analyze(_ source: Source, core: NativePreparationCore, scriptKey: String, request: Request, role: String) throws -> Any {
        guard source.value["mixingAllowed"] as? Bool == true else { return NSNull() }
        if let ready = source.value["analysis"] as? [String: Any], ready["version"] as? String == core.analyzerVersion { return ready }
        pace(request)
        let identity = PcmIdentity(source.url)
        if request.settings["enabled"] as? Bool == false, let levels = Self.levels {
            if let identity, let cached = Self.levelsCache[identity] { return cached }
            guard ProcessInfo.processInfo.thermalState.rawValue < ProcessInfo.ThermalState.serious.rawValue else { return NSNull() }
            stage("metering", request, role: role)
            let measured = try levels(source.frames, { request.ticket.cancelled }) { consume in
                _ = try NativePCMDecoder.resample(source.url, from: 48000, sampleRate: 44100,
                    cancelled: { request.ticket.cancelled }, consume: consume)
            }
            guard let measured, !request.ticket.cancelled else { return NSNull() }
            if let identity {
                if Self.levelsCache.count >= 64 { Self.levelsCache.removeAll(keepingCapacity: true) }
                Self.levelsCache[identity] = measured
            }
            return measured
        }
        let hash: String
        if let identity, let saved = Self.fingerprints[identity] {
            hash = saved
        } else {
            stage("fingerprint", request, role: role)
            let file = try FileHandle(forReadingFrom: source.url)
            defer { try? file.close() }
            var digest = SHA256()
            while let data = try file.read(upToCount: 1024 * 1024), !data.isEmpty {
                if request.ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
                digest.update(data: data)
            }
            hash = digest.finalize().map { String(format: "%02x", $0) }.joined()
            if let identity {
                if Self.fingerprints.count >= 64 { Self.fingerprints.removeAll(keepingCapacity: true) }
                Self.fingerprints[identity] = hash
            }
        }
        let key = scriptKey + hash
        if let ready = Self.cache[key] { stage("cacheHit", request, role: role); return ready }
        let stored = scriptKey == Self.bundledScriptKey ? Self.disk?.appendingPathComponent("\(key).json") : nil
        if let stored, let data = try? Data(contentsOf: stored),
           let ready = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            Self.remember(key, ready); stage("cacheHit", request, role: role); return ready
        }
        // Apple thermal guidance: at serious+ defer optional work. The pair falls back to a crossfade.
        if ProcessInfo.processInfo.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue {
            stage("thermalSkip", request, role: role); throw NativePreparationCore.Failure.analysis
        }
        stage("resampling", request, role: role)
        let result: [String: Any]
        if let compiled = Self.compiled, compiled.version == core.analyzerVersion {
            let expectedFrames = max(1, Int(Double(source.frames) * 44100 / 48000))
            let value = try compiled.analyze(expectedFrames, { request.ticket.cancelled }) { consume in
                _ = try NativePCMDecoder.resample(source.url, from: 48000, sampleRate: 44100,
                    cancelled: { request.ticket.cancelled }, consume: consume)
                if request.ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
                stage("compiledAnalysis", request, role: role)
            }
            if request.ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
            guard let value else { throw NativePreparationCore.Failure.analysis }
            result = value
        } else {
            let temporary = source.url.deletingLastPathComponent().appendingPathComponent("\(UUID().uuidString).mir-44100")
            defer { try? FileManager.default.removeItem(at: temporary) }
            let frames = try NativePCMDecoder.resample(source.url, from: 48000, to: temporary, sampleRate: 44100,
                cancelled: { request.ticket.cancelled })
            stage("analyzing", request, role: role)
            result = try core.analyze(temporary, frames: frames, ticket: request.ticket) { [self] name in
                pace(request); stage(name, request, role: role)
            }
        }
        if request.ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
        Self.remember(key, result)
        if let stored { Self.store(result, at: stored) }
        return result
    }
    private static func remember(_ key: String, _ result: [String: Any]) {
        cache[key] = result; cacheOrder.append(key)
        if cacheOrder.count > 32 { cache.removeValue(forKey: cacheOrder.removeFirst()) }
    }
    private static func rememberTrackAnalysis(_ trackId: String, _ analysis: [String: Any]) {
        trackAnalyses[trackId] = analysis
        trackAnalysesOrder.removeAll { $0 == trackId }
        trackAnalysesOrder.append(trackId)
        if trackAnalysesOrder.count > 48 {
            trackAnalyses.removeValue(forKey: trackAnalysesOrder.removeFirst())
        }
        DispatchQueue.main.async { NotificationCenter.default.post(name: peaksReady, object: trackId) }
    }
    static let peaksReady = Notification.Name("MoraNativePeaksReady")
    static func cachedPeaks(for trackId: String) async -> [Double] {
        await withCheckedContinuation { reply in
            executor.async {
                let peaks = trackAnalyses[trackId]?["peaks"] as? [NSNumber] ?? []
                reply.resume(returning: peaks.map(\.doubleValue))
            }
        }
    }
    static func planMixNow(a: [String: Any], b: [String: Any], settings: [String: Any], position: Double,
                           catchUp: Bool = true, preferredStyle: String? = nil, sampleRate: Double,
                           script: String, completion: @escaping @Sendable (Result<[String: Any], Error>) -> Void) {
        executor.async {
            do {
                let scriptKey = SHA256.hash(data: Data(script.utf8)).map { String(format: "%02x", $0) }.joined()
                if Self.core == nil || Self.scriptKey != scriptKey {
                    Self.core = try NativePreparationCore(script: script); Self.scriptKey = scriptKey
                }
                guard let core = Self.core else { throw NativePreparationCore.Failure.script }
                var trackA = a, trackB = b
                if trackA["analysis"] == nil || trackA["analysis"] is NSNull,
                   let aid = trackA["id"] as? String, let cached = Self.trackAnalyses[aid] {
                    trackA["analysis"] = cached
                }
                if trackB["analysis"] == nil || trackB["analysis"] is NSNull,
                   let bid = trackB["id"] as? String, let cached = Self.trackAnalyses[bid] {
                    trackB["analysis"] = cached
                }
                let result = try core.mixNow(a: trackA, b: trackB, settings: settings, position: position,
                                             catchUp: catchUp, preferredStyle: preferredStyle, sampleRate: sampleRate)
                completion(.success(result))
            } catch {
                completion(.failure(error))
            }
        }
    }
    /// Best effort; a failed write only costs a later re-analysis. Keeps the newest 256 results.
    private static func store(_ result: [String: Any], at url: URL) {
        let fm = FileManager.default, folder = url.deletingLastPathComponent()
        guard (try? fm.createDirectory(at: folder, withIntermediateDirectories: true, attributes: NativePreparationFiles.attributes)) != nil,
              let data = try? JSONSerialization.data(withJSONObject: result) else { return }
        guard (try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil else { return }
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .isRegularFileKey, .isSymbolicLinkKey]
        let files = (try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys))) ?? []
        guard files.count > 256 else { return }
        let previous = files.compactMap { file -> (URL, Date)? in
            let key = file.deletingPathExtension().lastPathComponent
            guard file.lastPathComponent != url.lastPathComponent, file.pathExtension == "json",
                  key.count == 128, key.allSatisfy(\.isHexDigit),
                  let values = try? file.resourceValues(forKeys: keys), values.isRegularFile == true,
                  values.isSymbolicLink != true, let date = values.contentModificationDate else { return nil }
            return (file, date)
        }
        for (old, _) in previous.sorted(by: { $0.1 > $1.1 }).dropFirst(255) { try? fm.removeItem(at: old) }
    }
}

/// Session-owned: replacing a preparation manifest keeps artwork requests for
/// retained PCM alive. The host checks the entry/file identity before applying it.
final class NativeQueueArtwork: @unchecked Sendable {
    private static let artworkHTTP = NativeMediaHTTP(timeout: 15,
        cache: URLCache(memoryCapacity: 16 * 1024 * 1024, diskCapacity: 60 * 1024 * 1024, diskPath: "mora-artwork"))
    private let ticket = NativePreparationTicket()
    private let lock = NSLock()
    private var pendingArtwork = 0
    private struct ArtworkRequest: Sendable {
        let url: URL, hosts: Set<String>, index: Int, file: Int
        let accept: @Sendable (Int, Int, Data) -> Void
    }
    private var deferredArtwork: [ArtworkRequest] = []
    func cancel() {
        ticket.cancel()
        lock.lock(); deferredArtwork.removeAll(); lock.unlock()
    }
    /// Optional images never block the sequential audio producer. Bound both the
    /// number of in-flight images and their lifetime, including very fast skips.
    func load(_ url: URL, hosts: Set<String>, index: Int, file: Int,
                             accept: @escaping @Sendable (Int, Int, Data) -> Void) {
        lock.lock()
        guard !ticket.cancelled else { lock.unlock(); return }
        let request = ArtworkRequest(url: url, hosts: hosts, index: index, file: file, accept: accept)
        if pendingArtwork >= 2 {
            // The gate permits current + up to four upcoming songs. Keep that latest
            // window rather than accumulating the covers of rapidly skipped songs.
            deferredArtwork.append(request)
            if deferredArtwork.count > 3 { deferredArtwork.removeFirst() }
            lock.unlock(); return
        }
        pendingArtwork += 1; lock.unlock()
        startArtwork(request)
    }
    private func startArtwork(_ request: ArtworkRequest) {
        Task.detached(priority: .utility) {
            defer { self.artworkFinished() }
            guard !self.ticket.cancelled else { return }
            let ownedHTTP = request.hosts.isEmpty ? nil : NativeMediaHTTP(allowedHTTPHosts: request.hosts, timeout: 15)
            let http = ownedHTTP ?? Self.artworkHTTP
            defer { ownedHTTP?.invalidate() }
            if let data = try? await http.data(request.url, limit: 2 * 1024 * 1024, ticket: self.ticket), !self.ticket.cancelled {
                request.accept(request.index, request.file, data)
            }
        }
    }
    private func artworkFinished() {
        lock.lock(); pendingArtwork -= 1
        let next = !ticket.cancelled && !deferredArtwork.isEmpty ? deferredArtwork.removeFirst() : nil
        if next != nil { pendingArtwork += 1 }; lock.unlock()
        if let next { startArtwork(next) }
    }
}
