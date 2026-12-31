import AVFoundation
import Foundation
import UIKit
import MediaPlayer

enum NativeServerApp {
    static func request(_ method: String, _ path: String, timeout: Double) async throws -> [String: Any] {
        throw URLError(.notConnectedToInternet)
    }
}

// Fixture-only app: deliberately has no WebView, Capacitor or page timers.
enum MoraPlaybackJournal {
    private static let lock = NSLock()
    private static var events: [[String: Any]] = []
    private static var transitionEnds = 0
    static var completedTransitions: Int { lock.lock(); defer { lock.unlock() }; return transitionEnds }
    static func record(_ stage: String, _ fields: [String: Any] = [:]) {
        lock.lock()
        if stage == "native.mix.renderEvent", fields["kind"] as? String == "transitionEnd" { transitionEnds += 1 }
        events.append(["stage": stage, "fields": fields])
        if events.count > 100 { events.removeFirst() }; lock.unlock()
    }
    static var snapshot: [[String: Any]] { lock.lock(); defer { lock.unlock() }; return events }
}

final class EngineCapture: @unchecked Sendable {
    private let lock = NSLock()
    private var value: AVAudioEngine?
    func create() -> AVAudioEngine { lock.lock(); defer { lock.unlock() }; let engine = AVAudioEngine(); value = engine; return engine }
    var latest: AVAudioEngine? { lock.lock(); defer { lock.unlock() }; return value }
}

/// The probe must be able to describe its own failures even if a state or
/// journal field was not JSON. A failed write must never turn green later.
struct FixtureReport {
    struct ErrorReport: Encodable {
        let status = "failed"
        let pid: Int32
        let phase: String
        let reason: String
    }
    static func save(_ values: [String: Any], phase: String, to url: URL) -> Bool {
        let pid = ProcessInfo.processInfo.processIdentifier
        var stage = "serialize"
        do {
            guard JSONSerialization.isValidJSONObject(values) else { throw CocoaError(.propertyListWriteInvalid) }
            let data = try JSONSerialization.data(withJSONObject: values)
            stage = "write"
            try data.write(to: url, options: .atomic)
            return true
        } catch {
            let reason = "\(stage): \((error as NSError).domain) \((error as NSError).code)"
            NSLog("HostCheck pid=%d phase=%@ error=%@", pid, phase, reason)
            do {
                let data = try JSONEncoder().encode(ErrorReport(pid: pid, phase: phase, reason: reason))
                do { try data.write(to: url, options: .atomic) }
                catch {
                    let fallback = FileManager.default.temporaryDirectory.appendingPathComponent(url.lastPathComponent)
                    try data.write(to: fallback, options: .atomic)
                }
            } catch {
                NSLog("HostCheck fallback report failed, pid=%d phase=%@ code=%ld", pid, phase, (error as NSError).code)
            }
            return false
        }
    }
}

@MainActor
final class HostCheck: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private let engines = EngineCapture()
    private let slowAnalysis = CommandLine.arguments.contains("--slow-analysis") || CommandLine.arguments.contains("--slow-analysis-eof")
    private let slowAnalysisEOF = CommandLine.arguments.contains("--slow-analysis-eof")
    private let retainedAnalysis = CommandLine.arguments.contains("--retained-analysis")
    private let sourceStart = CommandLine.arguments.contains("--source-start")
    private lazy var host = NativeMixHost(makeEngine: { [engines] in engines.create() }, preparationScript: retainedAnalysis ? """
        var retainedCalls = 0;
        var MoraPreparation = { analyzerVersion: 'retained-fixture', analyzeJSON: function() {
            if (++retainedCalls > 2) throw Error('analysis cache was lost');
            var end = Date.now() + 1000;
            while (Date.now() < end) { if (moraPreparationCancelled()) throw Error('cancelled'); }
            return '{"version":"retained-fixture"}';
        }, planJSON: function(input) {
            var r = JSON.parse(input);
            if (r.settings.loudnessTarget === -22) { var end = Date.now() + 1000; while (Date.now() < end) {} }
            return JSON.stringify({gainDb:!r.a.mixingAllowed || !r.b.mixingAllowed ? 0 : r.settings.loudnessTarget === -16 ? -3 : r.settings.loudnessTarget === -22 ? -9 : -6});
        } };
        """ : slowAnalysis ? """
        var MoraPreparation = { analyzerVersion: 'slow-fixture', analyzeJSON: function() {
            var end = Date.now() + 120000;
            while (Date.now() < end) { if (moraPreparationCancelled()) throw Error('cancelled'); }
            return '{}';
        }, planJSON: function() { return '{}'; } };
        """ : nil)
    private var skip = false
    private var backgrounded = false
    private var seen: Set<Int> = []
    private var last: [String: Any] = [:]
    private var phase = "launch"
    private var reportFailed = false
    private var reportURL: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(sourceStart ? "source-start.json" : retainedAnalysis ? "retained-analysis.json" : slowAnalysisEOF ? "slow-analysis-eof.json" : slowAnalysis ? "slow-analysis.json" : skip ? "skip.json" : "natural.json")
    }
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        skip = (slowAnalysis && !slowAnalysisEOF) || CommandLine.arguments.contains("--skip")
        heartbeat("launch")
        if retainedAnalysis {
            let negative = reportURL.deletingLastPathComponent().appendingPathComponent("invalid-report.json")
            _ = FixtureReport.save(["bad": Double.nan], phase: "negative", to: negative)
        }
        let window = UIWindow(frame: UIScreen.main.bounds); window.rootViewController = UIViewController()
        window.makeKeyAndVisible(); self.window = window
        Task { do { try await run() } catch { write("failed", reason: String(describing: error)) } }
        return true
    }
    private func call(_ operation: (@escaping NativeMixHost.Reply) -> Void) async throws -> [String: Any] {
        try await withCheckedThrowingContinuation { continuation in operation { continuation.resume(with: $0) } }
    }
    private func heartbeat(_ name: String) {
        phase = name
        NSLog("HostCheck pid=%d phase=%@", ProcessInfo.processInfo.processIdentifier, phase)
        write("running")
    }
    private func write(_ status: String, reason: String = "none") {
        guard !reportFailed else { return }
        let data: [String: Any] = ["status": status, "phase": phase, "pid": ProcessInfo.processInfo.processIdentifier,
            "uptime": ProcessInfo.processInfo.systemUptime, "reason": reason, "indexes": seen.sorted(),
            "backgrounded": backgrounded, "state": last, "events": MoraPlaybackJournal.snapshot]
        reportFailed = !FixtureReport.save(data, phase: phase, to: reportURL)
    }
    enum Failure: Error { case check(String) }
    private func require(_ value: Bool, _ message: String) throws { if !value { throw Failure.check(message) } }
    private func sourceStartRegression(id: String) async throws {
        let arguments = CommandLine.arguments
        guard let flag = arguments.firstIndex(of: "--fixture-base"), arguments.indices.contains(flag + 1),
              let base = URL(string: arguments[flag + 1]) else { throw Failure.check("Missing fixture address") }
        func item(_ entry: String, allowed: Bool = true) -> [String: Any] {
            ["trackId": entry, "entryId": entry, "title": entry, "mixingAllowed": allowed,
             "source": ["kind": "direct", "url": base.appendingPathComponent("audio-wait").absoluteString, "allowHTTP": true]]
        }
        func pending() async throws {
            for _ in 0..<100 {
                let (data, _) = try await URLSession.shared.data(from: base.appendingPathComponent("audio-pending"))
                if String(data: data, encoding: .utf8) == "1" { return }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            throw Failure.check("Native first-source request never started")
        }
        let loading = Task { try await call { host.prepareStart(id: id, item: item("first"),
            config: ["sampleRate": 48000.0, "position": 0.25, "gainDb": -3.0], completion: $0) } }
        try await pending()
        _ = try await call { host.command("pause", source: "fixture", completion: $0) }
        _ = try await URLSession.shared.data(from: base.appendingPathComponent("audio-release"))
        last = try await loading.value
        let first = last["currentTrack"] as? [String: Any]
        try require(first?["entryId"] as? String == "first" && first?["gainDb"] as? Double == -3,
                    "Native source start lost metadata or normalization")
        try require(last["playing"] as? Bool == false && abs((last["position"] as? Double ?? -1) - 0.25) < 0.02,
                    "Pause during initial download was ignored")
        _ = try await call { host.command("play", source: "fixture", completion: $0) }
        var advanced = false
        for _ in 0..<100 {
            last = try await call { host.state($0) }
            if (last["position"] as? Double ?? 0) > 0.26 { advanced = true; break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try require(advanced, "Native first source did not advance after Play")
        let replacement = Task { try await call { host.prepareStart(id: id, item: item("second", allowed: false),
            config: ["sampleRate": 48000.0, "position": 0.0, "paused": true, "gainDb": 6.0], completion: $0) } }
        try await pending()
        _ = try await URLSession.shared.data(from: base.appendingPathComponent("audio-release"))
        last = try await replacement.value
        try require(last["index"] as? Int == 1, "Source replacement discarded the available predecessor")
        try require((last["currentTrack"] as? [String: Any])?["gainDb"] as? Double == 0, "Restricted source received normalization")
        _ = try await call { host.command("previoustrack", source: "fixture", completion: $0) }
        last = try await call { host.state($0) }
        try require((last["currentTrack"] as? [String: Any])?["entryId"] as? String == "first", "Previous lost native PCM")
        let wrappedFile = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        defer { try? FileManager.default.removeItem(at: wrappedFile) }
        try NativeProbeWave.make(track: 1, seconds: 2).write(to: wrappedFile)
        let linked = try await call { host.sourceFromDownload(id: id, file: wrappedFile, completion: $0) }
        let reused = try await call { host.sourceFromDownload(id: id, file: wrappedFile, completion: $0) }
        let key = linked["key"] as! Int
        try require(reused["key"] as? Int == key, "Sliding queue created another lease for the same download")
        let wrap: [String: Any] = ["file": key, "entryId": "first", "trackId": "second",
            "title": "Wrapped first", "duration": 2.0, "mixingAllowed": false, "source": ["kind": "local", "file": key]]
        func handoff(from: Int) async throws -> [String: Any] {
            try await call { host.prepareQueue(id: id, manifest: ["from": from, "queueEntryId": "second", "items": [wrap],
                "replaceFuture": true, "settings": ["enabled": false],
                "previous": ["trackId": "second", "duration": 2.0, "mixingAllowed": false]], completion: $0) }
        }
        let stale = try? await handoff(from: 1)
        try require(stale == nil, "A stale queue anchor replaced the audible entry's future")
        _ = try await call { host.command("nexttrack", source: "fixture", completion: $0) }
        _ = try await handoff(from: 2)
        for _ in 0..<100 {
            last = try await call { host.state($0) }
            if last["count"] as? Int == 3 { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try require(last["count"] as? Int == 3, "The next repeat occurrence did not prepare")
        last = try await call { host.command("nexttrack", source: "fixture", completion: $0) }
        try require(last["index"] as? Int == 2 && last["entryId"] as? String == "first", "Repeat All skipped the first occurrence")
        last = try await call { host.command("seekto", time: 0.45, source: "fixture", completion: $0) }
        try require(last["index"] as? Int == 2 && abs((last["position"] as? Double ?? 0) - 0.45) < 0.02,
                    "Seek switched between duplicate occurrences")
        last = try await call { host.command("previoustrack", source: "fixture", completion: $0) }
        try require(last["index"] as? Int == 1 && last["entryId"] as? String == "second", "Previous across repeat wrap lost the predecessor")
        _ = try await call { host.command("nexttrack", source: "fixture", completion: $0) }
        let skip = NativePreparationTicket()
        let obsolete = Task { try await call { host.prepareStart(id: id, item: item("skipped"),
            config: ["sampleRate": 48000.0, "position": 0.0], networkTimeout: 4, validity: skip, completion: $0) } }
        try await pending()
        skip.cancel()
        host.cancelWaitingSkip()
        do {
            _ = try await obsolete.value
            throw Failure.check("A superseded skip started playing")
        } catch NativeMediaHTTP.Failure.cancelled {}
        try require(host.snapshot["entryId"] as? String == "first", "Cancelling a skip replaced the current song")
        do {
            _ = try await call { host.prepareStart(id: id, item: item("stalled"),
                config: ["sampleRate": 48000.0, "position": 0.0], networkTimeout: 1, completion: $0) }
            throw Failure.check("Stalled network request ignored the startup deadline")
        } catch NativeMediaHTTP.Failure.transport(let code) {
            try require(code == URLError.timedOut.rawValue, "Wrong error for an expired startup deadline")
            try require(NativeMediaHTTP.Failure.isConnectionLoss(URLError(.timedOut)), "Timeout did not qualify for offline Wave")
            try require(!NativeMediaHTTP.Failure.isConnectionLoss(NativeMediaHTTP.Failure.http(404)), "Missing track qualified for offline Wave")
        }
        last = try await call { host.state($0) }
        try require((last["currentTrack"] as? [String: Any])?["entryId"] as? String == "first", "Stalled replacement changed the current track")
        var stalledNext = item("stalled-next")
        stalledNext["file"] = 0
        _ = try await call { host.prepareQueue(id: id, manifest: [
            "from": 3, "queueEntryId": "first", "items": [stalledNext], "replaceFuture": true,
            "previous": ["trackId": "second", "duration": 2.0, "mixingAllowed": false],
            "settings": ["enabled": false], "networkStartTimeout": 1.0,
        ], completion: $0) }
        var exhausted = false
        for _ in 0..<100 {
            last = try await call { host.state($0) }
            if let preparation = last["preparation"] as? [String: Any], preparation["running"] as? Bool == false {
                exhausted = preparation["reason"] as? String == "connection"
                break
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try require(exhausted && last["entryId"] as? String == "first",
                    "A stalled future download must yield to the offline Wave without changing the current track")
        _ = try await call { host.command("play", source: "fixture", completion: $0) }
        for _ in 0..<100 {
            last = try await call { host.state($0) }
            if last["ended"] as? Bool == true { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try require(last["ended"] as? Bool == true && last["waitingForPreparation"] as? Bool == false,
                    "The offline entry did not finish before Wave recovery")
        let recoverySource = try await call { host.sourceFromDownload(id: id, file: wrappedFile, completion: $0) }
        let recoveryKey = recoverySource["key"] as! Int
        let recovery: [String: Any] = ["entryId": "recovered", "trackId": "recovered", "title": "Recovered Wave",
            "file": recoveryKey, "duration": 2.0, "mixingAllowed": false, "source": ["kind": "local", "file": recoveryKey]]
        let recoveryManifest: [String: Any] = [
            "from": 3, "queueEntryId": "first", "items": [recovery], "replaceFuture": true, "continueEndedWave": true,
            "previous": ["trackId": "second", "duration": 2.0, "mixingAllowed": false], "settings": ["enabled": false],
        ]
        let staleQueue = NativePreparationTicket()
        staleQueue.cancel()
        let staleRecovery = try? await call { host.prepareQueue(id: id, manifest: recoveryManifest, validity: staleQueue, completion: $0) }
        try require(staleRecovery == nil, "A superseded Wave recovery must leave the current queue alone")
        last = try await call { host.prepareQueue(id: id, manifest: recoveryManifest, completion: $0) }
        try require(last["entryId"] as? String == "first" && last["waitingForPreparation"] as? Bool == true,
                    "Wave recovery must queue the successor while retaining the current entry")
        for _ in 0..<100 {
            last = try await call { host.state($0) }
            if last["entryId"] as? String == "recovered" { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try require(last["entryId"] as? String == "recovered" && last["playing"] as? Bool == true,
                    "The recovered Wave did not continue after the offline entry finished")
        try await waveStreamRegression(id: id, base: base, pending: pending)
        let cancelled = Task { try await call { host.prepareStart(id: id, item: item("obsolete"),
            config: ["sampleRate": 48000.0, "position": 0.0], completion: $0) } }
        try await pending()
        _ = try await call { host.stop($0) }
        var rejected = false
        do { _ = try await cancelled.value } catch { rejected = true }
        try require(rejected, "Stopped source preparation still succeeded")
        last = try await call { host.state($0) }
        try require(last["active"] as? Bool == false, "Cancelled native first start kept its owner")
        write("passed")
    }
    private func waveStreamRegression(id: String, base: URL, pending: () async throws -> Void) async throws {
        func start(_ entry: String) async throws {
            let item: [String: Any] = ["entryId": entry, "trackId": entry, "duration": 6.0, "mixingAllowed": false,
                "source": ["kind": "direct", "url": base.appendingPathComponent("audio-starved").appendingPathComponent(entry).absoluteString, "allowHTTP": true]]
            last = try await call { host.prepareStart(id: id, item: item,
                config: ["sampleRate": 48000.0, "position": 0.0, "waveStart": true], networkTimeout: 4, completion: $0) }
            try require(last["entryId"] as? String == entry && last["playing"] as? Bool == true &&
                        (last["currentTrack"] as? [String: Any])?["growing"] as? Bool == true,
                        "Wave did not start before the HTTP response finished")
        }
        func wait(_ message: String, until ready: () -> Bool) async throws {
            for _ in 0..<160 {
                last = host.snapshot
                if ready() { return }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            throw Failure.check(message)
        }
        func release(_ path: String) async throws {
            let (body, response) = try await URLSession.shared.data(from: base.appendingPathComponent(path))
            let code = (response as? HTTPURLResponse)?.statusCode ?? -1
            try require(code == 200 && body == Data("released".utf8), "Fixture \(path) failed with HTTP \(code)")
        }
        var interruption: [String: Any]?
        let previous = host.onNowPlaying
        defer { host.onNowPlaying = previous }
        host.onNowPlaying = { state, ended in
            if ended, state["streamInterrupted"] as? Bool == true { interruption = state }
        }
        try await start("starved")
        try await wait("Exhausting partial PCM did not signal starvation") {
            last["streamStarved"] as? Bool == true && last["playing"] as? Bool == true
        }
        last = try await call { host.command("pause", source: "fixture", completion: $0) }
        try require(last["streamStarved"] as? Bool != true && last["playing"] as? Bool == false,
                    "Paused Wave still reported starvation")
        _ = try await call { host.command("play", source: "fixture", completion: $0) }
        try await wait("Playing the incomplete file lost the stall") { last["streamStarved"] as? Bool == true }
        try await release("audio-resume/starved")
        try await wait("Wave did not resume beyond the original two seconds") {
            last["entryId"] as? String == "starved" && last["playing"] as? Bool == true &&
            last["streamStarved"] as? Bool != true && (last["position"] as? Double ?? 0) > 2.2
        }
        try require(interruption == nil, "A temporary stall interrupted the Wave")
        // Keep the response open. Next must use the partial file already being decoded.
        let next: [String: Any] = ["entryId": "in-flight", "trackId": "in-flight", "file": 0, "duration": 6.0,
            "mixingAllowed": false, "source": ["kind": "direct", "url": base.appendingPathComponent("audio-starved/in-flight").absoluteString, "allowHTTP": true]]
        _ = try await call { host.prepareQueue(id: id, manifest: [
            "from": (last["index"] as! Int) + 1, "queueEntryId": "starved", "items": [next], "replaceFuture": true,
            "previous": ["trackId": "starved", "duration": 6.0, "mixingAllowed": false],
            "settings": ["enabled": false], "networkStartTimeout": 4.0,
        ], completion: $0) }
        try await wait("Upcoming download never started") {
            (last["preparation"] as? [String: Any])?["state"] as? String == "downloading"
        }
        last = try await call { host.skipPrepared(from: "starved", to: "in-flight", completion: $0) }
        try require(last["entryId"] as? String == "in-flight" && last["playing"] as? Bool == true,
                    "Next discarded the in-flight download or waited for EOF")
        _ = try await call { host.command("previoustrack", source: "fixture", completion: $0) }
        try await release("audio-cut/in-flight")
        try await wait("Broken future entry remained in the playback window") {
            last["entryId"] as? String == "starved" && last["nextEntryId"] == nil
        }
        _ = try await call { host.command("seekto", time: 0.1, source: "fixture", completion: $0) }
        try require(interruption == nil, "A discarded future stream stopped the current song")
        try await start("cut")
        let replacement = Task {
            let item: [String: Any] = ["entryId": "replacement", "trackId": "replacement", "mixingAllowed": false,
                "source": ["kind": "direct", "url": base.appendingPathComponent("audio-wait").absoluteString, "allowHTTP": true]]
            return try await call { host.prepareStart(id: id, item: item,
                config: ["sampleRate": 48000.0, "position": 0.0, "waveStart": true], completion: $0) }
        }
        try await pending()
        try await release("audio-cut/cut")
        try await wait("A dropped Wave stream never notified the queue") { interruption != nil }
        try require(interruption?["entryId"] as? String == "cut" && interruption?["failed"] as? Bool == true &&
                    NativeMixTimeline.currentHostUpdate(interruption ?? [:], latest: last),
                    "The interrupted Wave event lost its active entry or playback revision")
        try await release("audio-release")
        let replacementState = try await replacement.value
        try require(replacementState["entryId"] as? String == "replacement" && replacementState["playing"] as? Bool == true,
                    "The interrupted track cancelled its replacement")
    }
    private func retainedAnalysisRegression(id: String) async throws {
        heartbeat("append")
        let pcm = [Float](repeating: 0.1, count: 48000 * 6 * 2).withUnsafeBytes { Data($0) }
        for offset in stride(from: 0, to: pcm.count, by: 262144) {
            let block = pcm.subdata(in: offset..<min(pcm.count, offset + 262144))
            _ = try await call { host.append(id: id, track: 0, offset: offset, base64: block.base64EncodedString(), completion: $0) }
        }
        let seed: [String: Any] = ["file": 0, "totalFrames": 48000 * 6, "gainDb": 0.0, "entryId": "retained-seed", "trackId": "retained-seed"]
        heartbeat("start")
        _ = try await call { host.start(id: id, config: ["sampleRate": 48000.0, "position": 0.0, "paused": true, "tracks": [seed]], completion: $0) }
        heartbeat("reserve")
        let reserved = try await call { host.reserveSources(id: id, count: 1, completion: $0) }
        guard let key = (reserved["keys"] as? [Int])?.first else { throw Failure.check("Missing retained lease") }
        let wave = NativeProbeWave.make(track: 1, seconds: 3)
        for offset in stride(from: 0, to: wave.count, by: 262144) {
            let block = wave.subdata(in: offset..<min(wave.count, offset + 262144))
            _ = try await call { host.sourceAppend(id: id, key: key, offset: offset, base64: block.base64EncodedString(), completion: $0) }
        }
        let item: [String: Any] = ["file": key, "trackId": "retained-next", "entryId": "retained-next", "mixingAllowed": true,
            "source": ["kind": "local", "file": key]]
        func manifest(_ target: Double, allowed: Bool = true) -> [String: Any] {
            var candidate = item; candidate["mixingAllowed"] = allowed
            return ["from": 1, "items": [candidate], "settings": ["enabled": true, "loudnessTarget": target],
             "previous": ["trackId": "retained-seed", "duration": 6.0, "mixingAllowed": true]]
        }
        heartbeat("prepare")
        _ = try await call { host.prepareQueue(id: id, manifest: manifest(-16), completion: $0) }
        var entered = false
        let deadline = ProcessInfo.processInfo.systemUptime + 10
        while ProcessInfo.processInfo.systemUptime < deadline {
            last = try await call { host.state($0) }
            let analysis = last["analysis"] as? [String: Any]
            entered = analysis?["state"] as? String == "analyzing"
            if entered { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        heartbeat("analyzing")
        try require(entered && last["count"] as? Int == 2, "Retained MIR fixture did not start after PCM readiness")
        _ = try await call { host.prepareQueue(id: id, manifest: manifest(-16), completion: $0) }
        heartbeat("retained")
        for expected in [-3.0, -6.0] {
            if expected == -6 { _ = try await call { host.prepareQueue(id: id, manifest: manifest(-18), completion: $0) } }
            let deadline = ProcessInfo.processInfo.systemUptime + 10
            while ProcessInfo.processInfo.systemUptime < deadline {
                last = try await call { host.state($0) }
                let next = last["nextTrack"] as? [String: Any]
                if (next?["gainDb"] as? NSNumber)?.doubleValue == expected { break }
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            let next = last["nextTrack"] as? [String: Any]
            try require((next?["gainDb"] as? NSNumber)?.doubleValue == expected && last["count"] as? Int == 2,
                "Manifest replacement lost retained analysis or new settings; expected gain \(expected)")
        }
        heartbeat("replan")
        _ = try await call { host.prepareQueue(id: id, manifest: manifest(-22), completion: $0) }
        var planning = false
        let planningDeadline = ProcessInfo.processInfo.systemUptime + 10
        while ProcessInfo.processInfo.systemUptime < planningDeadline {
            last = try await call { host.state($0) }
            planning = (last["analysis"] as? [String: Any])?["state"] as? String == "planning"
            if planning { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        heartbeat("planning")
        try require(planning, "Policy fixture did not enter its delayed planner")
        _ = try await call { host.prepareQueue(id: id, manifest: manifest(-22, allowed: false), completion: $0) }
        heartbeat("policy")
        let policyDeadline = ProcessInfo.processInfo.systemUptime + 10
        var gain: Double?
        while ProcessInfo.processInfo.systemUptime < policyDeadline {
            last = try await call { host.state($0) }
            gain = ((last["nextTrack"] as? [String: Any])?["gainDb"] as? NSNumber)?.doubleValue
            try require(gain != -9, "A stale plan survived a processing-policy change")
            if gain == 0 { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        try require(gain == 0, "Updated processing policy was not applied to retained PCM")
        write("passed"); _ = try await call { host.stop($0) }
    }
    private func artworkRegressions(id: String, seed: [String: Any]) async throws {
        guard let argument = CommandLine.arguments.firstIndex(of: "--fixture-base") else { throw Failure.check("Missing cover fixture server") }
        let base = URL(string: CommandLine.arguments[argument + 1])!
        func request(_ path: String) async throws -> String {
            let (data, _) = try await URLSession.shared.data(from: base.appendingPathComponent(path))
            return String(data: data, encoding: .utf8) ?? ""
        }
        func startSeed() async throws {
            _ = try await call { host.start(id: id, config: ["sampleRate": 48000.0, "position": 0.0, "paused": true, "tracks": [seed]], completion: $0) }
        }
        for keepPrefix in [true, false] {
            try await startSeed()
            let reserved = try await call { host.reserveSources(id: id, count: 1, completion: $0) }
            let key = (reserved["keys"] as! [Int])[0]
            let wave = NativeProbeWave.make(track: 1, seconds: 3)
            _ = try await call { host.sourceAppend(id: id, key: key, offset: 0, base64: wave.base64EncodedString(), completion: $0) }
            var item: [String: Any] = ["file": key, "entryId": "cover-track", "trackId": "cover-track", "title": "Cover track",
                "duration": 3.0, "mixingAllowed": false, "coverUrl": base.appendingPathComponent("cover").appendingPathComponent(UUID().uuidString).absoluteString,
                "source": ["kind": "local", "file": key, "url": base.absoluteString, "allowHTTP": true]]
            if keepPrefix { item["artwork"] = ["base64": "invalid!"] }
            _ = try await call { host.prepareQueue(id: id, manifest: ["from": 1, "items": [item], "settings": ["enabled": false],
                "previous": ["trackId": "long", "duration": 6.0, "mixingAllowed": false]], completion: $0) }
            let pending = try await request("pending")
            try require(pending == "1", "Expected one held cover request, got \(pending), retained=\(keepPrefix)")
            last = try await call { host.state($0) }
            try require(last["count"] as? Int == 2, "A held cover blocked ready PCM")
            last = try await call { host.command("nexttrack", source: "fixture", completion: $0) }
            try require(last["artworkReady"] as? Bool == false, "Cover arrived before fixture release")
            if keepPrefix {
                // The new producer is empty, but the retained ready track still
                // owns its in-flight image lease from the previous producer.
                _ = try await call { host.prepareQueue(id: id, manifest: ["from": 2, "items": [], "settings": ["enabled": false],
                    "previous": ["trackId": "cover-track", "duration": 3.0, "mixingAllowed": false]], completion: $0) }
            } else { try await startSeed() }
            _ = try await request("release")
            // Keep observing the entire stale window even if the new session starts empty.
            let deadline = ProcessInfo.processInfo.systemUptime + (keepPrefix ? 8.0 : 0.8)
            repeat {
                try await Task.sleep(nanoseconds: 20_000_000)
                last = try await call { host.state($0) }
                if keepPrefix && last["artworkReady"] as? Bool == true { break }
                if !keepPrefix { try require(last["artworkReady"] as? Bool == false, "A stale cover overwrote the new session") }
            } while ProcessInfo.processInfo.systemUptime < deadline
            try require(last["artworkReady"] as? Bool == keepPrefix,
                keepPrefix ? "Manifest replacement lost a retained cover lease" : "A stale cover overwrote the new session")
        }
    }
    private func waitingConfigurationRegression(id: String, seed: [String: Any]) async throws {
        let argument = CommandLine.arguments.firstIndex(of: "--fixture-base")!
        let base = URL(string: CommandLine.arguments[argument + 1])!
        _ = try await call { host.start(id: id, config: ["sampleRate": 48000.0, "position": 0.0, "tracks": [seed]], completion: $0) }
        let item: [String: Any] = ["file": 99, "entryId": "held-audio", "trackId": "held-audio", "title": "Held audio", "duration": 1.0,
            "mixingAllowed": false, "source": ["kind": "direct", "url": base.appendingPathComponent("audio-wait").absoluteString, "allowHTTP": true]]
        _ = try await call { host.prepareQueue(id: id, manifest: ["from": 1, "items": [item], "settings": ["enabled": false],
            "previous": ["trackId": "long", "duration": 6.0, "mixingAllowed": false]], completion: $0) }
        // Synchronize the fixture before ending the audible song: Core startup
        // and the first HTTP request need not finish within its final 300ms.
        var held = false
        let downloadDeadline = ProcessInfo.processInfo.systemUptime + 10
        while ProcessInfo.processInfo.systemUptime < downloadDeadline {
            let (pending, _) = try await URLSession.shared.data(from: base.appendingPathComponent("audio-pending"))
            held = String(data: pending, encoding: .utf8) == "1"
            if held { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try require(held, "Fixture did not hold next audio")
        _ = try await call { host.command("seekto", time: 5.7, source: "fixture", completion: $0) }
        for _ in 0..<100 {
            last = try await call { host.state($0) }
            if last["ended"] as? Bool == true { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        try require(last["ended"] as? Bool == true, "Fixture did not end while awaiting audio")
        let stopped = engines.latest!
        stopped.stop()
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: stopped)
        _ = try await call { host.state($0) } // Drain the configuration notification before releasing the next file.
        _ = try await URLSession.shared.data(from: base.appendingPathComponent("audio-release"))
        for _ in 0..<100 {
            last = try await call { host.state($0) }
            if last["index"] as? Int == 1 && last["playing"] as? Bool == true { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        try require(last["index"] as? Int == 1 && last["playing"] as? Bool == true,
            "Configuration change lost automatic continuation after waiting")
    }
    private func run() async throws {
        heartbeat("begin")
        let begin = try await call { host.begin($0) }
        guard let id = begin["id"] as? String else { throw Failure.check("Missing host lease") }
        if sourceStart { try await sourceStartRegression(id: id); return }
        if retainedAnalysis { try await retainedAnalysisRegression(id: id); return }
        let frames = 3 * 48000
        let pcm = (0..<frames).flatMap { i -> [Float] in
            let value = Float(sin(Double(i) * 2 * .pi * 220 / 48000) * 0.1); return [value, value]
        }.withUnsafeBytes { Data($0) }
        for offset in stride(from: 0, to: pcm.count, by: 262144) {
            let data = pcm.subdata(in: offset..<min(pcm.count, offset + 262144))
            _ = try await call { host.append(id: id, track: 0, offset: offset, base64: data.base64EncodedString(), completion: $0) }
        }
        _ = try await call { host.start(id: id, config: ["sampleRate": 48000.0, "position": 0.0, "index": 0, "paused": true,
            "tracks": [["file": 0, "totalFrames": frames, "gainDb": 0.0, "entryId": "E0", "trackId": "T0", "title": "Track 0"]]], completion: $0) }
        // A stale long press must not claim playback, bump the navigation
        // revision, or disturb the paused graph before the app sends its queue.
        let preMixState = host.snapshot
        var rejectedMix = false
        do {
            _ = try await call { host.command("mixnow", source: "player", expectedPair: ("past", "E1"), completion: $0) }
        } catch { rejectedMix = true }
        try require(rejectedMix && NativeMixTimeline.currentHostUpdate(preMixState, latest: host.snapshot)
                    && host.snapshot["playing"] as? Bool == false && host.playReceipt(for: "E0")?.frames == 0,
                    "Stale mix changed playback or counted prefetched audio")
        // Production mirrors source leases after start(), which deliberately clears old leases.
        let reserved = try await call { host.reserveSources(id: id, count: 7, completion: $0) }
        let keys = reserved["keys"] as! [Int]
        let wav = NativeProbeWave.make(track: 1, seconds: 3)
        var items: [[String: Any]] = []
        for (i, key) in keys.enumerated() {
            _ = try await call { host.sourceAppend(id: id, key: key, offset: 0, base64: wav.base64EncodedString(), completion: $0) }
            items.append(["file": key, "entryId": "E\(i + 1)", "trackId": "T\(i + 1)", "title": "Track \(i + 1)",
                "artist": "Fixture", "duration": 3.0, "mixingAllowed": slowAnalysis, "source": ["kind": "local", "file": key]])
        }
        _ = try await call { host.prepareQueue(id: id, manifest: ["from": 1, "items": items, "settings": ["enabled": slowAnalysis],
            "previous": ["trackId": "T0", "duration": 3.0, "mixingAllowed": slowAnalysis]], completion: $0) }
        // A short refresh must not cancel the undecoded tail of a full queue.
        _ = try await call { host.prepareQueue(id: id, manifest: ["from": 1, "items": Array(items.prefix(2)), "settings": ["enabled": slowAnalysis],
            "previous": ["trackId": "T0", "duration": 3.0, "mixingAllowed": slowAnalysis]], completion: $0) }
        if slowAnalysis {
            var analyzing = false
            let deadline = ProcessInfo.processInfo.systemUptime + 10
            while ProcessInfo.processInfo.systemUptime < deadline {
                last = try await call { host.state($0) }
                let preparation = last["preparation"] as? [String: Any]
                let analysis = preparation?["analysis"] as? [String: Any]
                analyzing = analysis?["state"] as? String == "analyzing"
                if analyzing { break }
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            try require(analyzing, "Slow MIR fixture never entered its blocked analyzer")
        }
        // A cold simulator can finish preparing the fixture before UIKit activates its window.
        for _ in 0..<600 {
            if UIApplication.shared.applicationState == .active { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try require(UIApplication.shared.applicationState == .active, "Fixture never became active")
        _ = try await call { host.command("play", source: "fixture", completion: $0) }
        write("ready")
        // Prefer Settings to avoid Safari first-launch prompts. Still require real background state.
        UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!, options: [:], completionHandler: nil)
        for attempt in 0..<600 {
            if attempt == 100 && UIApplication.shared.applicationState == .active {
                UIApplication.shared.open(URL(string: "https://example.invalid/mora-native-host-check")!, options: [:], completionHandler: nil)
            }
            if UIApplication.shared.applicationState == .background { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try require(UIApplication.shared.applicationState == .background, "Fixture never entered the background")
        backgrounded = true
        // Eight 3s tracks need 21s just to reach the last song. Cold JavaScriptCore
        // initialization can outlive the first song on a busy Simulator runner;
        // bound the whole check by wall time without confusing that startup
        // delay with a stopped native queue. MIR stays blocked longer than this
        // entire deadline so progress cannot depend on its completion.
        // A slow runner only stretches the run: fail when playback stops advancing, not on wall time alone.
        let started = ProcessInfo.processInfo.systemUptime
        var stallDeadline = started + 60, progress = (index: -1, position: -1.0)
        while ProcessInfo.processInfo.systemUptime < min(stallDeadline, started + 240) {
            last = try await call { host.state($0) }
            let index = last["index"] as? Int ?? -1, count = last["count"] as? Int ?? 0
            try require(last["failed"] as? Bool != true, "Native host failed")
            try require((last["duration"] as? Double ?? 0) == 3, "Duration disappeared")
            let position = last["position"] as? Double ?? 0
            if index > progress.index || (index == progress.index && position > progress.position + 0.05) {
                progress = (index, position)
                stallDeadline = ProcessInfo.processInfo.systemUptime + 30
            }
            let advanced = seen.insert(index).inserted
            // The audible deck changes before transitionEnd. Keep observing the
            // last crossfade until it completes or the last track actually ends.
            if index == 7 && position > 0.1 &&
                (!slowAnalysisEOF || MoraPlaybackJournal.completedTransitions >= 7 || last["ended"] as? Bool == true) { break }
            if skip && count > index + 1 {
                _ = try await call { host.command("nexttrack", source: "fixture", completion: $0) }
            }
            if advanced { write("running") }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try require(seen.contains(7), "Native refill stopped after index \(seen.max() ?? -1)")
        if slowAnalysisEOF {
            try require(MoraPlaybackJournal.completedTransitions == 7, "Blocked MIR lost reserve crossfades: \(MoraPlaybackJournal.completedTransitions)/7")
        }
        if slowAnalysis {
            _ = try await call { host.command("pause", source: "fixture", completion: $0) }
            let previousSnapshot = try await call { host.state($0) }
            try await Task.sleep(nanoseconds: 150_000_000)
            let live = try await call { host.diagnosticState($0) }
            try require((live["snapshotCapturedAt"] as? Double ?? 0) > (previousSnapshot["stateSavedAt"] as? Double ?? .infinity),
                "Diagnostic export did not capture a new state while audio was paused")
            write("passed")
            _ = try await call { host.stop($0) }
            return
        }
        _ = try await call { host.command("pause", source: "fixture", completion: $0) }
        last = try await call { host.command("seekto", time: 0.35, source: "fixture", completion: $0) }
        try require(abs((last["position"] as? Double ?? 0) - 0.35) < 0.02, "Native seek lost its position")
        // Without a queue controller the host can use only its one retained predecessor.
        try require(last["previousEntryId"] as? String == "E6", "Host did not expose retained PCM")
        last = try await call { host.command("previoustrack", source: "fixture", completion: $0) }
        try require(last["index"] as? Int == 6 && last["previousEntryId"] == nil, "Previous did not reach the PCM boundary")
        _ = try await call { host.command("play", source: "fixture", completion: $0) }
        var rejected = false
        do { _ = try await call { host.command("previoustrack", source: "fixture", completion: $0) } }
        catch { rejected = true }
        last = try await call { host.state($0) }
        try require(rejected && last["failed"] as? Bool == false && last["playing"] as? Bool == true
            && last["index"] as? Int == 6, "Unavailable Previous destroyed current playback")
        try require(!MPRemoteCommandCenter.shared().previousTrackCommand.isEnabled, "Unavailable Previous stays enabled")
        host.canRemotePrevious = { _ in true }
        _ = try await call { host.command("pause", source: "fixture", completion: $0) }
        try require(MPRemoteCommandCenter.shared().previousTrackCommand.isEnabled, "Previous ignored the logical queue")
        host.canRemotePrevious = nil
        // A six-second fresh seed permits the >3s restart-current behavior even
        // when there is no retained predecessor at all.
        let longPCM = pcm + pcm
        for offset in stride(from: 0, to: longPCM.count, by: 262144) {
            let data = longPCM.subdata(in: offset..<min(longPCM.count, offset + 262144))
            _ = try await call { host.append(id: id, track: 42, offset: offset, base64: data.base64EncodedString(), completion: $0) }
        }
        let seed: [String: Any] = ["file": 42, "totalFrames": frames * 2, "gainDb": 0.0, "entryId": "long", "trackId": "long", "title": "Long"]
        _ = try await call { host.start(id: id, config: ["sampleRate": 48000.0, "position": 4.0, "paused": true, "tracks": [seed]], completion: $0) }
        try require(MPRemoteCommandCenter.shared().previousTrackCommand.isEnabled, "Restart-current is not available past 3s")
        last = try await call { host.command("previoustrack", source: "fixture", completion: $0) }
        try require(last["index"] as? Int == 0 && (last["position"] as? Double ?? -1) < 0.02, "Previous did not restart current")
        try await artworkRegressions(id: id, seed: seed)
        _ = try await call { host.command("play", source: "fixture", completion: $0) }
        _ = try await call { host.settings(["playback": ["speed": 0.8]], completion: $0) }
        try require((MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPNowPlayingInfoPropertyPlaybackRate] as? NSNumber)?.doubleValue == 0.8,
            "Now Playing did not publish DSP speed")
        _ = try await call { host.command("pause", source: "fixture", completion: $0) }
        try require((MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPNowPlayingInfoPropertyPlaybackRate] as? NSNumber)?.doubleValue == 0,
            "Paused Now Playing rate is not zero")
        last = try await call { host.command("seekto", time: 0.35, source: "fixture", completion: $0) }
        let beforeReset = engines.latest
        host.mediaReset()
        last = try await call { host.state($0) }
        try require(last["failed"] as? Bool == false && last["playing"] as? Bool == false
            && abs((last["position"] as? Double ?? 0) - 0.35) < 0.02, "Media reset lost the resumable queue")
        last = try await call { host.command("play", source: "fixture", completion: $0) }
        try require(last["playing"] as? Bool == true && last["failed"] as? Bool == false, "User Play did not recover after media reset")
        try require(engines.latest !== beforeReset, "Media reset reused its orphaned engine")
        // This injects the framework's stopped-engine notification semantics;
        // a physical Bluetooth/USB route switch remains a separate device check.
        let oldEngine = engines.latest!
        let beforeChange = last["position"] as? Double ?? 0
        oldEngine.stop()
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: oldEngine)
        try await Task.sleep(nanoseconds: 250_000_000)
        last = try await call { host.state($0) }
        try require(engines.latest !== oldEngine && last["playing"] as? Bool == true && last["failed"] as? Bool == false,
            "Configuration change did not rebuild/resume the graph")
        try require((last["position"] as? Double ?? 0) >= beforeChange - 0.1 && (last["position"] as? Double ?? 0) < beforeChange + 0.6,
            "Configuration change treated flushed buffers as audible")
        let unplugged = engines.latest!
        unplugged.stop()
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: unplugged)
        NotificationCenter.default.post(name: AVAudioSession.routeChangeNotification, object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue])
        try await Task.sleep(nanoseconds: 150_000_000)
        last = try await call { host.state($0) }
        try require(last["playing"] as? Bool == false && !unplugged.isRunning, "Unplug was overridden by configuration recovery")
        last = try await call { host.command("play", source: "fixture", completion: $0) }
        try require(last["playing"] as? Bool == true, "Play did not recover a paused configuration change")
        try await waitingConfigurationRegression(id: id, seed: seed)
        write("passed")
        _ = try await call { host.stop($0) }
    }
}

UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, NSStringFromClass(HostCheck.self))
