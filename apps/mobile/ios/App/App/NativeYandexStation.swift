import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
#if canImport(Security)
import Security
#endif

/// Quasar lists account devices. Only a selected, certificate-pinned speaker
/// receives a short-lived device token. Never persist or log the raw response.
struct NativeYandexStation: Identifiable {
    typealias JSON = [String: Any]
    let id: String, name: String, platform: String, host: String
    let port: Int, certificate: Data
    static let knownModels: Set<String> = ["yandexstation", "yandexstation_2", "yandexmini", "yandexmini_2",
        "bergamot", "yandexmicro", "plum", "yandexmidi", "cucumber", "chiron", "orion", "mango", "pickle"]

    static func local(_ host: String) -> Bool {
        let parts = host.components(separatedBy: ".").compactMap(UInt8.init)
        guard parts.count == 4, parts.map({ String($0) }).joined(separator: ".") == host else { return false }
        return parts[0] == 10 || (parts[0] == 192 && parts[1] == 168) || (parts[0] == 172 && (16...31).contains(parts[1]))
    }

    static func speakers(_ data: JSON) -> Set<String> {
        let homes = data["households"] as? [JSON] ?? []
        let devices = homes.flatMap { $0["all"] as? [JSON] ?? [] }
        return Set(devices.compactMap { device -> String? in
            guard let kind = device["type"] as? String,
                  kind == "devices.types.smart_speaker" || kind.hasPrefix("devices.types.smart_speaker."),
                  let info = device["quasar_info"] as? JSON else { return nil }
            return info["device_id"] as? String
        })
    }

    static func discover(oauth: String) async throws -> [Self] {
        let result = try await api(oauth: oauth)
        let devices = result["devices"] as? [JSON] ?? []
        var ids = Set<String>()
        // Ask for device classes only when an unfamiliar local model is present.
        if devices.contains(where: { $0["networkInfo"] is JSON && !knownModels.contains($0["platform"] as? String ?? "") }) {
            if let homes = try? await api(oauth: oauth, households: true) { ids = speakers(homes) }
        }
        try Task.checkCancellation()
        var seen = Set<String>()
        return devices.compactMap { Self($0, speakerIDs: ids) }.filter { seen.insert($0.id).inserted }
    }

    init?(_ raw: JSON, speakerIDs: Set<String> = []) {
        guard let id = raw["id"] as? String, !id.isEmpty,
              let platform = raw["platform"] as? String, !platform.isEmpty, Self.knownModels.contains(platform) || speakerIDs.contains(id),
              let network = raw["networkInfo"] as? JSON,
              let host = (network["ip_addresses"] as? [String])?.first(where: Self.local),
              let port = network["external_port"] as? Int, (1...65535).contains(port),
              let security = (raw["glagol"] as? JSON)?["security"] as? JSON,
              let pem = security["server_certificate"] as? String,
              let der = Data(base64Encoded: pem.components(separatedBy: .newlines)
                .filter { !$0.hasPrefix("-----") }.joined()), !der.isEmpty else { return nil }
        self.id = id; self.platform = platform; self.host = host; self.port = port; certificate = der
        name = (raw["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "Яндекс Станция"
    }

    static func track(_ external: String?) -> String? {
        guard let external, external.range(of: #"^[0-9]{1,24}(:[0-9]{1,24})?$"#, options: .regularExpression) != nil else { return nil }
        return external.components(separatedBy: ":").first
    }

    struct Playback: Equatable {
        let id: String, playing: Bool, position: Double, duration: Double
        let title: String, artist: String

        init?(_ frame: JSON) {
            guard let state = frame["state"] as? JSON, let active = state["playing"] as? Bool,
                  let player = state["playerState"] as? JSON,
                  let raw = player["id"] as? String ?? (player["id"] as? NSNumber)?.stringValue,
                  let key = NativeYandexStation.track(raw) else { return nil }
            id = key
            playing = active
            position = max(0, (player["progress"] as? NSNumber)?.doubleValue ?? 0)
            duration = max(0, (player["duration"] as? NSNumber)?.doubleValue ?? 0)
            title = player["title"] as? String ?? ""
            artist = player["subtitle"] as? String ?? ""
        }
    }

    static func progress(_ frame: JSON, track: String, playing: Bool) -> Double? {
        guard let value = Playback(frame), value.id == track, value.playing == playing else { return nil }
        return value.position
    }

    enum ExternalControl { case local, speaker, ignore }

    /// A remote handoff leaves the phone paused, often on a different song.
    /// AirPlay has no such handoff and stays on the local audio host.
    static func externalControl(_ action: String, selectedEntry: String?, hostEntry: String?, changedTrack: Bool) -> ExternalControl {
        guard let selectedEntry, !selectedEntry.isEmpty, selectedEntry == hostEntry else { return .local }
        switch action {
        case "toggle", "play", "pause", "nexttrack", "previoustrack": return .speaker
        case "seekto": return changedTrack ? .ignore : .speaker
        case "like", "dislike": return changedTrack ? .ignore : .local
        default: return .ignore
        }
    }

    // Only retry state reads. A second next/prev could skip an extra track.
    static func control(_ action: String, current: Playback, time: Double? = nil,
                        send: (JSON) async throws -> JSON) async throws -> Playback {
        try Task.checkCancellation()
        let payload: JSON
        switch action {
        case "pause": payload = ["command": "stop"]
        case "play": payload = ["command": "play"]
        case "nexttrack": payload = ["command": "next"]
        case "previoustrack": payload = ["command": "prev"]
        case "seekto":
            guard let time, time.isFinite, (0..<86400).contains(time) else { throw Failure.changed }
            // A rewind addresses whatever the speaker plays now. Check before
            // sending it, even if the last status poll was only a moment ago.
            let frame = try await send(["command": "ping"])
            try Task.checkCancellation()
            guard let fresh = Playback(frame) else { throw Failure.unconfirmed }
            guard fresh.id == current.id else { throw Failure.moved(fresh) }
            guard fresh.duration == 0 || time <= fresh.duration else { throw Failure.changed }
            payload = ["command": "rewind", "position": time]
        default: throw Failure.changed
        }
        var result = try await send(payload)
        for attempt in 0...8 {
            try Task.checkCancellation()
            if let value = Playback(result) {
                switch action {
                case "pause", "play":
                    if value.playing == (action == "play") { return value }
                case "seekto":
                    guard value.id == current.id else { throw Failure.moved(value) }
                    if let time, abs(value.position - time) <= 2 { return value }
                default:
                    if value.id != current.id || value.position + 1 < current.position { return value }
                }
            }
            if attempt == 8 { break }
            try await Task.sleep(nanoseconds: 250_000_000)
            result = try await send(["command": "ping"])
        }
        throw Failure.unconfirmed
    }

    enum Failure: Error { case access, offline, changed, unconfirmed, moved(Playback) }

    static func api(_ device: NativeYandexStation? = nil, oauth: String, households: Bool = false) async throws -> JSON {
        var url = URLComponents()
        url.scheme = "https"; url.host = households ? "iot.quasar.yandex.ru" : "quasar.yandex.net"
        url.path = households ? "/m/v3/user/devices" : device == nil ? "/glagol/device_list" : "/glagol/token"
        if let device {
            url.queryItems = [URLQueryItem(name: "device_id", value: device.id), URLQueryItem(name: "platform", value: device.platform)]
        }
        guard let address = url.url, !oauth.isEmpty else { throw Failure.access }
        var request = URLRequest(url: address, timeoutInterval: 8)
        request.setValue("OAuth " + oauth, forHTTPHeaderField: "Authorization")
        let session = URLSession(configuration: .ephemeral, delegate: StationDelegate(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw Failure.offline }
        if [401, 403].contains(http.statusCode) { throw Failure.access }
        guard http.statusCode == 200, let result = try JSONSerialization.jsonObject(with: bytes) as? JSON,
              result["status"] as? String == "ok" else { throw Failure.offline }
        return result
    }

    enum LaunchError: Error { case local, playback }
    static let launchTimeout: UInt64 = 12_000_000_000

    // The first ping opens the pinned socket and may trigger iOS local network consent.
    // The first confirmed track is sufficient. Seeking and monitoring belong to the remote.
    static func launch(track: String, send: (JSON) async throws -> JSON) async throws -> Playback {
        guard Self.track(track) == track else { throw Failure.changed }
        do { _ = try await send(["command": "ping"]) }
        catch { throw LaunchError.local }
        try Task.checkCancellation()
        do {
            var frame = try await send(["command": "playMusic", "type": "track", "id": track])
            for attempt in 0...8 {
                if let current = Playback(frame), current.id == track, current.playing { return current }
                if attempt == 8 { break }
                try await Task.sleep(nanoseconds: 350_000_000)
                frame = try await send(["command": "ping"])
            }
        } catch { throw LaunchError.playback }
        throw LaunchError.playback
    }

    static func resumePosition(_ position: Double, on current: Playback) -> Double? {
        guard position.isFinite, position > 1, position < 86400,
              current.duration == 0 || position < current.duration,
              abs(current.position - position) > 1 else { return nil }
        return position
    }

    static func takeBack(track: String, send: (JSON) async throws -> JSON) async throws -> (Double, Bool) {
        guard Self.track(track) == track else { throw Failure.changed }
        let initial = try await send(["command": "ping"])
        guard let current = Playback(initial), current.id == track else { throw Failure.changed }
        if !current.playing { return (current.position, false) }
        let stopped = try await control("pause", current: current, send: send)
        guard stopped.id == track else { throw Failure.changed }
        return (stopped.position, true)
    }

    static func accepts(_ frame: JSON, command: String?, id: String, probe: String, launching: Bool) throws -> Bool {
        guard let key = frame["requestId"] as? String else { return false }
        if key == id, command != "rewind", let status = frame["status"] as? String,
           status != "SUCCESS" { throw Failure.unconfirmed }
        guard key == probe || (launching && key == id) else { return false }
        guard frame["status"] as? String == "SUCCESS" else { throw Failure.unconfirmed }
        return true
    }

    func connect(oauth: String) async throws -> Connection {
        guard let token = try await Self.api(self, oauth: oauth)["token"] as? String, !token.isEmpty,
              let url = URL(string: "wss://\(host):\(port)/") else { throw Failure.access }
        return Connection(self, url: url, token: token)
    }

    // StationSelection serializes exchanges on one pinned socket.
    final class Connection {
        private let session: URLSession
        private let socket: URLSessionWebSocketTask
        private let token: String
        init(_ device: NativeYandexStation, url: URL, token: String) {
            self.token = token
            session = URLSession(configuration: .ephemeral, delegate: StationDelegate(device), delegateQueue: nil)
            socket = session.webSocketTask(with: url)
            socket.maximumMessageSize = 1024 * 1024
            socket.resume()
        }
        func close() { socket.cancel(with: .goingAway, reason: nil); session.invalidateAndCancel() }
        deinit { close() }

        private func write(_ payload: JSON, id: String = UUID().uuidString) async throws -> String {
            try Task.checkCancellation()
            let envelope: JSON = ["id": id, "conversationToken": token, "payload": payload,
                                  "sentTime": Int64(Date().timeIntervalSince1970 * 1000)]
            let data = try JSONSerialization.data(withJSONObject: envelope)
            try await socket.send(.string(String(decoding: data, as: UTF8.self)))
            return id
        }

        func launch(track: String) async throws -> Playback {
            let timeout = Task { [socket] in
                try await Task.sleep(nanoseconds: NativeYandexStation.launchTimeout)
                socket.cancel()
            }
            defer { timeout.cancel() }
            return try await withTaskCancellationHandler(operation: {
                try await NativeYandexStation.launch(track: track) { payload in
                    try await self.exchange(payload, launching: true)
                }
            }, onCancel: { [socket] in socket.cancel() })
        }

        func send(_ payload: JSON) async throws -> JSON {
            let timeout = Task { [socket] in
                try await Task.sleep(nanoseconds: 5_000_000_000)
                socket.cancel()
            }
            defer { timeout.cancel() }
            return try await exchange(payload, launching: false)
        }

        private func exchange(_ payload: JSON, launching: Bool) async throws -> JSON {
            let command = payload["command"] as? String
            let id = try await write(payload)
            let probe = command == "ping" ? id : UUID().uuidString
            // Accept the direct playMusic response as in build 77. Only probe if silent.
            // For transport buttons read a fresh ping because the ack can be stale.
            let fallback = Task {
                if probe != id {
                    try await Task.sleep(nanoseconds: launching ? 650_000_000 : 120_000_000)
                    _ = try await self.write(["command": "ping"], id: probe)
                }
            }
            defer { fallback.cancel() }
            while true {
                try Task.checkCancellation()
                let bytes: Data
                switch try await socket.receive() {
                case .string(let value): bytes = Data(value.utf8)
                case .data(let value): bytes = value
                @unknown default: throw Failure.offline
                }
                guard let frame = try JSONSerialization.jsonObject(with: bytes) as? JSON else { continue }
                if try NativeYandexStation.accepts(frame, command: command, id: id, probe: probe, launching: launching) {
                    return frame
                }
            }
        }
    }

}

private final class StationDelegate: NSObject, URLSessionTaskDelegate {
    let station: NativeYandexStation?
    init(_ station: NativeYandexStation? = nil) { self.station = station }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    #if canImport(Security)
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard let station else { completionHandler(.performDefaultHandling, nil); return }
        let space = challenge.protectionSpace
        guard space.host == station.host, space.port == station.port,
              space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = space.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
              SecCertificateCopyData(leaf) as Data == station.certificate else {
            completionHandler(.cancelAuthenticationChallenge, nil); return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
    #endif
}
