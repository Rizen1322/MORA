import AVFoundation
import Capacitor
import Foundation

/// The app's NativeServer: where its files live, the native services it uses, and the one-time move
/// of the library out of the WebView's storage (OPFS), which the page performs through serverImport.
enum NativeServerApp {
    private static let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    static let root = support.appendingPathComponent("server", isDirectory: true)
    private static let staging = support.appendingPathComponent("server-import", isDirectory: true)
    /// Written last when an import completed; until then the library is still the WebView worker's.
    private static var marker: URL { root.appendingPathComponent(".imported") }
    /// Written at the server's first `ready`. Before it, the imported copy has served nothing, so a server
    /// that cannot start may be abandoned and the worker go on with OPFS; after it, OPFS is stale.
    private static var bootedMarker: URL { root.appendingPathComponent(".booted") }
    private static let lifecycle = NSLock()
    static var booted: Bool { (try? hasMarker(bootedMarker)) == true }
    private(set) static var shared: NativeServer?

    // Missing and inaccessible markers have very different consequences for the user's library.
    private static func hasMarker(_ url: URL) throws -> Bool {
        do {
            let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
            guard attrs[.type] as? FileAttributeType == .typeRegular else { throw CocoaError(.fileReadCorruptFile) }
            return true
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return false
        }
    }

    static func status() throws -> [String: Bool] {
        lifecycle.lock(); defer { lifecycle.unlock() }
        return try ["ready": hasMarker(marker), "booted": hasMarker(bootedMarker)]
    }

    private static func confirmBoot(_ server: NativeServer) throws {
        lifecycle.lock(); defer { lifecycle.unlock() }
        guard shared === server, try hasMarker(marker) else { throw CocoaError(.fileNoSuchFile) }
        if try !hasMarker(bootedMarker) { try Data().write(to: bootedMarker, options: .atomic) }
    }

    static func request(_ method: String, _ path: String, body: [String: Any]? = nil, timeout: Double = 30) async throws -> [String: Any] {
        guard let shared else { throw NativeServer.RequestFailure(message: "Медиатека ещё загружается") }
        do {
            return try await shared.request(method, path, body: body, timeout: timeout)
        } catch let error as NativeServer.RequestFailure where error.timedOut {
            // Retry only read operations. Never replay a rotor skip or library mutation.
            guard (method == "POST" && path == "/api/mobile/native-sources") ||
                  (method == "GET" && path == "/api/mobile/yandex-credentials") else { throw error }
            try Task.checkCancellation()
            MoraPlaybackJournal.record("native.source.retry", ["reason": "timeout", "kind": method == "POST" ? "manifest" : "credentials"])
            return try await shared.request(method, path, body: body, timeout: min(timeout, 5))
        }
    }

    static func start(onMessage: @escaping ([String: Any]) -> Void) throws {
        NativeServerReporting.install { path, body in
            Task { _ = try? await NativeServerApp.request("POST", path, body: body) }
        }
        lifecycle.lock(); defer { lifecycle.unlock() }
        if let shared { shared.attach(onMessage); return }
        guard try hasMarker(marker) else { throw CocoaError(.fileNoSuchFile) }
        do { try NativeImportFiles.cleanStaging(root: root) }
        catch { NSLog("MORA import cleanup failed: %@", error.localizedDescription) }
        guard let url = Bundle.main.url(forResource: "server-jsc", withExtension: "js", subdirectory: "public") else { throw CocoaError(.fileReadNoSuchFile) }
        let server = NativeServer(root: root, script: try String(contentsOf: url, encoding: .utf8), services: services)
        server.attach(onMessage)
        shared = server
        server.start()
    }

    /// A server that never reached `ready`: drop its copy so the worker keeps the (still current) OPFS library.
    static func abandon() throws {
        lifecycle.lock(); defer { lifecycle.unlock() }
        guard try hasMarker(marker), try !hasMarker(bootedMarker) else { throw CocoaError(.fileWriteNoPermission) }
        try FileManager.default.removeItem(at: root)
        shared = nil // its JSContext stays idle in memory until the app restarts
    }

    static func importReset() throws {
        if FileManager.default.fileExists(atPath: staging.path) { try FileManager.default.removeItem(at: staging) }
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true, attributes: NativePreparationFiles.attributes)
    }

    /// One piece of an OPFS file, at its server path ("/data/automix.sqlite").
    static func importChunk(path: String, offset: Int, data: Data) throws {
        let parts = path.split(separator: "/", omittingEmptySubsequences: true)
        guard path.hasPrefix("/"), let first = parts.first?.lowercased(), first != ".booted", first != ".imported",
              !parts.contains(where: { $0 == ".." || $0 == "." }), offset >= 0 else { throw CocoaError(.fileWriteInvalidFileName) }
        let file = staging.appendingPathComponent(parts.joined(separator: "/"))
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        if offset == 0 { guard FileManager.default.createFile(atPath: file.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) } }
        let handle = try FileHandle(forWritingTo: file)
        do {
            guard try handle.seekToEnd() == UInt64(offset) else { throw CocoaError(.fileWriteUnknown) }
            try handle.write(contentsOf: data)
        } catch { try? handle.close(); throw error }
        try handle.close()
    }

    /// Makes the imported copy the server's library in one rename. The OPFS original is left as it was.
    static func importDone() throws {
        lifecycle.lock(); defer { lifecycle.unlock() }
        guard try !hasMarker(marker), try !hasMarker(bootedMarker) else { throw CocoaError(.fileWriteNoPermission) }
        let fm = FileManager.default
        let stagedMarker = staging.appendingPathComponent(marker.lastPathComponent)
        try Data(ISO8601DateFormatter().string(from: Date()).utf8).write(to: stagedMarker, options: .atomic)
        if fm.fileExists(atPath: root.path) {
            // Older versions could stop between moving the database and writing the marker.
            try fm.moveItem(at: root, to: support.appendingPathComponent("server-unconfirmed-\(UUID().uuidString)"))
        }
        try fm.moveItem(at: staging, to: root)
    }

    private static let services = NativeServer.Services(
        decode: { bytes, sampleRate, channels in
            let temp = FileManager.default.temporaryDirectory
            let source = temp.appendingPathComponent("\(UUID().uuidString).\(audioExtension(bytes))")
            let pcm = temp.appendingPathComponent("\(UUID().uuidString).f32")
            defer { try? FileManager.default.removeItem(at: source); try? FileManager.default.removeItem(at: pcm) }
            try bytes.write(to: source)
            let file = try AVAudioFile(forReading: source)
            let sourceRate = file.processingFormat.sampleRate
            let frames = try NativePCMDecoder.decode(source, to: pcm, sampleRate: sampleRate)
            let interleaved = try Data(contentsOf: pcm)
            var left = [Float](repeating: 0, count: frames), right = [Float](repeating: 0, count: frames)
            interleaved.withUnsafeBytes { raw in
                let samples = raw.bindMemory(to: Float.self)
                for i in 0..<min(frames, samples.count / 2) { left[i] = samples[2 * i]; right[i] = samples[2 * i + 1] }
            }
            // WebAudio's down-mix into one channel: the mean of left and right
            let planes = channels == 1 ? [zip(left, right).map { ($0 + $1) / 2 }] : [left, right]
            return (planes.map { $0.withUnsafeBufferPointer { Data(buffer: $0) } }, sourceRate, Double(file.length) / sourceRate)
        },
        analyzerVersion: { NativeRustAnalysis.version },
        analyze: { file, cancelled in
            let pcm = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).mir-44100")
            defer { try? FileManager.default.removeItem(at: pcm) }
            let frames = try NativePCMDecoder.decode(file, to: pcm, sampleRate: 44100, cancelled: cancelled)
            return NativeRustAnalysis.analyze(pcm, frames: frames, cancelled: cancelled)
        },
        beforeReady: confirmBoot)

    /// AVAudioFile picks its parser by extension; the worker hands over bare bytes.
    private static func audioExtension(_ data: Data) -> String {
        let b = [UInt8](data.prefix(12))
        func at(_ i: Int, _ s: String) -> Bool { b.count >= i + s.utf8.count && Array(b[i..<(i + s.utf8.count)]) == Array(s.utf8) }
        if at(4, "ftyp") { return "m4a" }
        if at(0, "fLaC") { return "flac" }
        if at(0, "RIFF") { return "wav" }
        if at(0, "FORM") { return "aiff" }
        if at(0, "ID3") { return "mp3" }
        if b.count >= 2, b[0] == 0xFF, b[1] & 0xF6 == 0xF0 { return "aac" } // ADTS
        return "mp3"
    }
}

/// Page ⇄ NativeServer. Binary parts travel as {"$b64": …}: Capacitor messages are JSON.
extension MoraAudioPlugin {
    static func encode(_ value: Any) -> Any {
        switch value {
        case let data as Data: return ["$b64": data.base64EncodedString()]
        case let list as [Any]: return list.map(encode)
        case let map as [String: Any]: return map.mapValues(encode)
        default: return value
        }
    }
    static func decode(_ value: Any) -> Any {
        switch value {
        case let map as [String: Any]:
            if map.count == 1, let b64 = map["$b64"] as? String { return Data(base64Encoded: b64) ?? Data() }
            return map.mapValues(decode)
        case let list as [Any]: return list.map(decode)
        default: return value
        }
    }

    @objc func serverStatus(_ call: CAPPluginCall) {
        do { call.resolve(try NativeServerApp.status()) } catch { call.reject(error.localizedDescription) }
    }
    @objc func serverAbandon(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            do { try NativeServerApp.abandon(); call.resolve() } catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func serverImportReset(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            do { try NativeServerApp.importReset(); call.resolve() } catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func serverImport(_ call: CAPPluginCall) {
        guard let path = call.getString("path"), let offset = call.getInt("offset"), let b64 = call.getString("data"),
              let data = Data(base64Encoded: b64) else { call.reject("Неверный фрагмент"); return }
        DispatchQueue.global(qos: .userInitiated).async {
            do { try NativeServerApp.importChunk(path: path, offset: offset, data: data); call.resolve() } catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func serverImportDone(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            do { try NativeServerApp.importDone(); call.resolve() } catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func serverStart(_ call: CAPPluginCall) {
        do {
            try NativeServerApp.start { [weak self] message in
                let data = Self.encode(message) as? [String: Any] ?? [:]
                DispatchQueue.main.async { self?.notifyListeners("server", data: data) }
            }
            call.resolve()
        } catch { call.reject(error.localizedDescription) }
    }
    @objc func serverSend(_ call: CAPPluginCall) {
        guard let message = call.getObject("message"), let server = NativeServerApp.shared else { call.reject("Сервер не запущен"); return }
        server.send(Self.decode(message) as? [String: Any] ?? [:])
        call.resolve()
    }
}
