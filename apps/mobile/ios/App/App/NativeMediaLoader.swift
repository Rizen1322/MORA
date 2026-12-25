import CryptoKit
import Foundation

// Signed URLs stay in process and are never placed in the queue, logs or defaults.
private actor YandexStartCache {
    static let shared = YandexStartCache()
    struct Key: Hashable {
        let account: SHA256.Digest
        let endpoint: URL
        let quality: String
    }
    struct Entry {
        let created: TimeInterval
        let job: Task<URL, Error>
        let ticket: NativePreparationTicket
        var prefix: NativeMediaHTTP.Prefix?
    }
    private var entries: [Key: Entry] = [:]
    private func prune() {
        let cutoff = ProcessInfo.processInfo.systemUptime - 45
        entries = entries.filter { $0.value.created > cutoff }
    }
    func warm(_ key: Key, http: NativeMediaHTTP, ticket: NativePreparationTicket,
              resolve: @escaping () async throws -> URL) async {
        prune()
        guard entries[key] == nil else { return }
        if entries.count >= 6, let oldest = entries.min(by: { $0.value.created < $1.value.created }) {
            entries[oldest.key] = nil
        }
        let job = Task { try await resolve() }
        let start = ProcessInfo.processInfo.systemUptime
        entries[key] = Entry(created: start, job: job, ticket: ticket)
        do {
            let url = try await job.value
            guard entries[key]?.created == start, !ticket.cancelled else { return }
            let prefix = try? await http.prefix(url, ticket: ticket)
            if entries[key]?.created == start { entries[key]?.prefix = prefix }
        } catch {
            if entries[key]?.created == start { entries[key] = nil }
        }
    }
    func take(_ key: Key) async -> (url: URL, prefix: NativeMediaHTTP.Prefix?)? {
        prune()
        guard let entry = entries.removeValue(forKey: key) else { return nil }
        // Join a recent lookup, but don't inherit a stalled prefetch's retries or connectivity wait.
        let deadline = Task {
            try await Task.sleep(nanoseconds: 750_000_000)
            entry.job.cancel()
        }
        defer { deadline.cancel(); entry.ticket.cancel() } // Stop any unfinished prefix transfer.
        guard let url = try? await entry.job.value else { return nil }
        return (url, entry.prefix)
    }
}

/// Source resolution and finite HLS assembly on the preparation queue only.
final class NativeMediaLoader {
    enum Failure: Error { case source, encrypted, playlist }
    let http: NativeMediaHTTP
    private let allowLoopback: Bool
    init(http: NativeMediaHTTP, allowLoopback: Bool = false) { self.http = http; self.allowLoopback = allowLoopback }
    /// The JSC filesystem's virtual path; never accept an arbitrary path from the page.
    static func sharedFile(_ path: String, root: URL) -> URL? {
        let parts = path.split(separator: "/", omittingEmptySubsequences: true)
        guard path.hasPrefix("/data/"), !path.contains("\0"),
              !parts.contains(where: { $0 == "." || $0 == ".." }) else { return nil }
        let root = root.resolvingSymlinksInPath().standardizedFileURL
        let file = root.appendingPathComponent(parts.joined(separator: "/")).resolvingSymlinksInPath().standardizedFileURL
        guard file.path.hasPrefix(root.path + "/"),
              let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              values.isRegularFile == true, let size = values.fileSize, size > 0, size <= 128 * 1024 * 1024,
              FileManager.default.isReadableFile(atPath: file.path) else { return nil }
        return file
    }
    /// Exact, audited GitHub paths only. The server validates them too; this is defence in depth.
    static func substituteURLs(_ source: [String: Any]) -> [URL] {
        guard let list = source["substitutes"] as? [String],
              let external = source["externalId"] as? String,
              let base = external.components(separatedBy: ":").first, !base.isEmpty else { return [] }
        return list.compactMap { text in
            guard let url = URL(string: text), url.scheme == "https", url.user == nil, url.password == nil,
                  url.host == "raw.githubusercontent.com", url.port == nil || url.port == 443,
                  url.query == nil, url.fragment == nil else { return nil }
            let path = url.path
            let allowed = path.range(of: "^/(?:Hazzz895/FckCensorData|fcensor-data/FkCensorData_[0-9]{2})/refs/heads/main/tracks/[0-9]{1,24}(?:\\.mp3)?$", options: .regularExpression) != nil
            return allowed && url.deletingPathExtension().lastPathComponent == base ? url : nil
        }
    }
    func backgroundRequest(_ source: [String: Any], ticket: NativePreparationTicket) async throws -> URLRequest {
        let kind = source["kind"] as? String
        let url: URL
        if kind == "yandex" {
            if let first = Self.substituteURLs(source).first { url = first }
            else { url = try await yandex(source, ticket: ticket) }
        }
        else if kind == "direct", let text = source["url"] as? String, let direct = URL(string: text) { url = direct }
        else { throw NSError(domain: "MORADownload", code: 1, userInfo: [NSLocalizedDescriptionKey: "Этот поток не поддерживает фоновую загрузку. Используйте загрузку в открытом приложении"]) }
        guard url.scheme == "https", url.user == nil, url.password == nil else { throw Failure.source }
        var request = URLRequest(url: url)
        if kind != "yandex" { for (key, value) in source["headers"] as? [String: String] ?? [:] { request.setValue(value, forHTTPHeaderField: key) } }
        return request
    }
    func load(_ source: [String: Any], to destination: URL, folder: URL, ticket: NativePreparationTicket,
              sink: ((Data) -> Void)? = nil) async throws -> URL {
        if ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
        let kind = source["kind"] as? String ?? ""
        if kind == "station" {
            guard let name = source["file"] as? String else { throw Failure.source }
            return try NativeStationFiles.localURL(name)
        }
        if kind == "local" {
            guard let key = source["file"] as? Int, (0..<1_000_000).contains(key) else { throw Failure.source }
            let file = folder.appendingPathComponent("source-\(key).media")
            guard FileManager.default.fileExists(atPath: file.path) else { throw Failure.source }; return file
        }
        let headers = source["headers"] as? [String: String] ?? [:]
        if kind == "yandex" {
            // The host owns fallback so the original uses progressive decoding and
            // never inherits the duration checks for a restored recording.
            if let candidate = Self.substituteURLs(source).first {
                try await http.download(candidate, to: destination, headers: [:], ticket: ticket, sink: sink)
                return destination
            }
        }
        let url: URL
        if kind == "yandex" {
            let key = try await connection(source, ticket: ticket)
            if let warm = await YandexStartCache.shared.take(key.cacheKey) {
                var sent = false
                var relay: ((Data) -> Void)?
                if let sink { relay = { sent = true; sink($0) } }
                do {
                    try await http.download(warm.url, to: destination, headers: [:], ticket: ticket, sink: relay, prefix: warm.prefix)
                    return destination
                } catch {
                    // A stale signature or changed representation can restart only before decoder input.
                    guard !sent, !ticket.cancelled else { throw error }
                }
            }
            guard !ticket.cancelled else { throw NativeMediaHTTP.Failure.cancelled }
            url = try await resolve(key, ticket: ticket, timeout: sink == nil ? 12 : 3)
        }
        else { guard let value = source["url"] as? String, let parsed = URL(string: value) else { throw Failure.source }; url = parsed }
        if kind == "hls" { try await hls(url, headers: headers, to: destination, ticket: ticket, depth: 0, sink: sink) }
        else { try await http.download(url, to: destination, headers: kind == "yandex" ? [:] : headers, ticket: ticket, sink: sink) }
        return destination
    }
    private struct Connection {
        let cacheKey: YandexStartCache.Key
        let token: String
        let base: URL
    }

    func warmYandex(_ id: String, ticket: NativePreparationTicket) async {
        guard let key = try? await connection(["externalId": id], ticket: ticket) else { return }
        await YandexStartCache.shared.warm(key.cacheKey, http: http, ticket: ticket) { [self] in
            try await resolve(key, ticket: ticket, timeout: 3)
        }
    }

    private func yandex(_ source: [String: Any], ticket: NativePreparationTicket) async throws -> URL {
        let key = try await connection(source, ticket: ticket)
        return try await resolve(key, ticket: ticket)
    }

    private func connection(_ source: [String: Any], ticket: NativePreparationTicket) async throws -> Connection {
        guard !ticket.cancelled else { throw NativeMediaHTTP.Failure.cancelled }
        // Only the native client can request credentials. Never forward them to a mirror.
        let credentials = try await NativeServerApp.request("GET", "/api/mobile/yandex-credentials", timeout: 8)
        guard !ticket.cancelled else { throw NativeMediaHTTP.Failure.cancelled }
        guard let id = source["externalId"] as? String,
              id.range(of: "^[A-Za-z0-9:-]+$", options: .regularExpression) != nil,
              let token = credentials["token"] as? String, !token.isEmpty,
              let base = URL(string: credentials["apiBase"] as? String ?? "https://api.music.yandex.net"),
              (base.scheme == "https" && base.host == "api.music.yandex.net")
                || (allowLoopback && ["127.0.0.1", "localhost"].contains(base.host ?? "")) else { throw Failure.source }
        let endpoint = base.appendingPathComponent("tracks").appendingPathComponent(id).appendingPathComponent("download-info")
        let quality = source["quality"] as? String ?? UserDefaults.standard.string(forKey: "mora.yandex.quality") ?? "high"
        let cacheKey = YandexStartCache.Key(account: SHA256.hash(data: Data(token.utf8)), endpoint: endpoint, quality: quality)
        return Connection(cacheKey: cacheKey, token: token, base: base)
    }
    private func resolve(_ key: Connection, ticket: NativePreparationTicket, timeout: Double = 12) async throws -> URL {
        let base = key.base, token = key.token, quality = key.cacheKey.quality
        let data = try await http.data(key.cacheKey.endpoint, headers: [
            "Authorization": "OAuth \(token)",
            "Accept": "application/json",
            "X-Yandex-Music-Client": "YandexMusicAndroid/24023621",
        ], ticket: ticket, timeout: timeout)
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let variants = object["result"] as? [[String: Any]],
              let chosen = variants.filter({
                  let codec = $0["codec"] as? String
                  let lossless = quality == "lossless" && codec == "flac" && $0["direct"] as? Bool == true
                      && ($0["downloadInfoUrl"] as? String).flatMap(URL.init(string:)).map { mediaURL($0, base: base) } == true
                  return (codec == "mp3" || lossless) && ($0["preview"] as? Bool) == false
                  && (($0["transport"] as? String) == nil || ($0["transport"] as? String) == "raw") })
                .sorted(by: {
                    if ($0["codec"] as? String) != ($1["codec"] as? String) { return $0["codec"] as? String == "flac" }
                    let a = $0["bitrateInKbps"] as? Int ?? 0
                    let b = $1["bitrateInKbps"] as? Int ?? 0
                    return quality == "economy" ? a < b : a > b
                }).first,
              let value = chosen["downloadInfoUrl"] as? String, let info = URL(string: value), mediaURL(info, base: base) else { throw Failure.source }
        if chosen["direct"] as? Bool == true { return info }
        let xml = try await http.data(info, limit: 65536, ticket: ticket, timeout: timeout)
        guard let text = String(data: xml, encoding: .utf8) else { throw Failure.source }
        return try yandexXML(text, base: base)
    }
    private func mediaURL(_ url: URL, base: URL) -> Bool {
        guard url.user == nil, url.password == nil, let host = url.host else { return false }
        if allowLoopback && url.scheme == base.scheme && host == base.host && url.port == base.port { return true }
        return url.scheme == "https" && (url.port == nil || url.port == 443)
            && ["yandex.net", "yandex.ru", "yandex.com", "yandexmusic.net", "yandexmusic.ru"].contains { host == $0 || host.hasSuffix("." + $0) }
    }
    func yandexXML(_ xml: String, base: URL) throws -> URL {
        guard xml.utf8.count <= 65536, xml.range(of: "<!DOCTYPE|<!ENTITY", options: [.regularExpression, .caseInsensitive]) == nil else { throw Failure.source }
        func field(_ name: String) throws -> String {
            let regex = try NSRegularExpression(pattern: "<\(name)>\\s*([^<>]*)\\s*</\(name)>")
            let matches = regex.matches(in: xml, range: NSRange(xml.startIndex..., in: xml))
            guard matches.count == 1, let range = Range(matches[0].range(at: 1), in: xml) else { throw Failure.source }
            return xml[range].trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "&amp;", with: "&")
        }
        let host = try field("host"), path = try field("path"), ts = try field("ts"), salt = try field("s")
        guard host.range(of: "^[A-Za-z0-9.:-]+$", options: .regularExpression) != nil,
              path.range(of: "^/[A-Za-z0-9_./%+=,@~-]+$", options: .regularExpression) != nil, !path.contains(".."),
              ts.range(of: "^[a-fA-F0-9]{1,64}$", options: .regularExpression) != nil,
              salt.range(of: "^[A-Za-z0-9_+-]+$", options: .regularExpression) != nil else { throw Failure.source }
        let digest = Insecure.MD5.hash(data: Data(("XGRlBW9FXlekgbPrRHuSiA" + String(path.dropFirst()) + salt).utf8)).map { String(format: "%02x", $0) }.joined()
        let authority = (base.host ?? "") + (base.port.map { ":\($0)" } ?? "")
        let scheme = allowLoopback && host == authority ? base.scheme ?? "https" : "https"
        guard let url = URL(string: "\(scheme)://\(host)/get-mp3/\(digest)/\(ts)\(path)"), mediaURL(url, base: base) else { throw Failure.source }
        return url
    }
    private func hls(_ url: URL, headers: [String: String], to destination: URL, ticket: NativePreparationTicket, depth: Int,
                     sink: ((Data) -> Void)?) async throws {
        guard depth < 4 else { throw Failure.playlist }
        let bytes = try await http.data(url, headers: headers, limit: 2 * 1024 * 1024, ticket: ticket)
        guard let text = String(data: bytes, encoding: .utf8), text.contains("#EXTM3U") else { throw Failure.playlist }
        let lines = text.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if lines.contains(where: { $0.hasPrefix("#EXT-X-KEY:") && !$0.contains("METHOD=NONE") }) { throw Failure.encrypted }
        let segments = lines.filter { !$0.hasPrefix("#") }
        if !text.contains("#EXTINF:") {
            let media = lines.first { $0.hasPrefix("#EXT-X-MEDIA:") && $0.contains("TYPE=AUDIO") }.flatMap { attributes($0)["URI"] }
            guard let first = media ?? segments.first, let next = URL(string: first, relativeTo: url)?.absoluteURL else { throw Failure.playlist }
            try await hls(next, headers: headers, to: destination, ticket: ticket, depth: depth + 1, sink: sink); return
        }
        guard text.contains("#EXT-X-ENDLIST"), !segments.isEmpty, segments.count <= 10000 else { throw Failure.playlist }
        let partial = destination.deletingLastPathComponent().appendingPathComponent("\(UUID().uuidString).hls")
        guard FileManager.default.createFile(atPath: partial.path, contents: nil, attributes: NativePreparationFiles.attributes) else { throw Failure.playlist }
        defer { try? FileManager.default.removeItem(at: partial) }
        let file = try FileHandle(forWritingTo: partial); defer { try? file.close() }
        var total = 0, byteOffset = 0
        var range: String?
        let map = lines.first(where: { $0.hasPrefix("#EXT-X-MAP:") }).map(attributes)
        struct Part { let url: URL; let headers: [String: String]; let expected: Int?; let packed: Bool }
        // Byte ranges follow from the lines before them, so the playlist is read in order first.
        func part(_ value: String, range: String?, packed: Bool) throws -> Part {
            guard let segmentURL = URL(string: value, relativeTo: url)?.absoluteURL else { throw Failure.playlist }
            var requestHeaders = headers
            var expected: Int?
            if let range {
                let parts = range.split(separator: "@")
                guard let first = parts.first, let count = Int(first) else { throw Failure.playlist }
                if parts.count > 1 { byteOffset = Int(parts[1]) ?? -1 }
                guard parts.count <= 2, count > 0, byteOffset >= 0, count <= 16 * 1024 * 1024,
                      byteOffset <= Int.max - count else { throw Failure.playlist }
                requestHeaders["Range"] = "bytes=\(byteOffset)-\(byteOffset + count - 1)"; expected = count; byteOffset += count
            }
            return Part(url: segmentURL, headers: requestHeaders, expected: expected, packed: packed)
        }
        var parts: [Part] = []
        if let map, let initURL = map["URI"] { parts.append(try part(initURL, range: map["BYTERANGE"], packed: false)) }
        for line in lines {
            if line.hasPrefix("#EXT-X-BYTERANGE:") { range = String(line.dropFirst("#EXT-X-BYTERANGE:".count)) }
            else if !line.hasPrefix("#") { parts.append(try part(line, range: range, packed: map == nil)); range = nil }
        }
        // A YouTube track is ~35 short segments: one at a time that was 7–21 s of round trips on a phone.
        // Keep a six-segment window on disk so one slow segment cannot queue the rest of the track in memory.
        let http = self.http, width = 6
        let scratch = destination.deletingLastPathComponent().appendingPathComponent("\(UUID().uuidString).segments", isDirectory: true)
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false, attributes: NativePreparationFiles.attributes)
        defer { try? FileManager.default.removeItem(at: scratch) }
        try await withThrowingTaskGroup(of: Int.self) { group in
            var launched = 0, written = 0
            var ready = Set<Int>()
            while written < parts.count {
                while launched < min(parts.count, written + width) {
                    let i = launched, p = parts[i], segment = scratch.appendingPathComponent(String(i)); launched += 1
                    group.addTask {
                        var attempt = 0
                        while true {
                            do {
                                try await http.download(p.url, to: segment, headers: p.headers, limit: p.expected ?? 16 * 1024 * 1024, ticket: ticket)
                                return i
                            } catch {
                                try? FileManager.default.removeItem(at: segment)
                                guard !ticket.cancelled, attempt < 2, Self.shouldRetrySegment(error) else { throw error }
                                let delayMs = attempt == 0 ? 300 : 900
                                attempt += 1
                                try await Task.sleep(for: .milliseconds(delayMs))
                            }
                        }
                    }
                }
                guard let i = try await group.next(), !ticket.cancelled else { throw NativeMediaHTTP.Failure.cancelled }
                ready.insert(i)
                while ready.remove(written) != nil {
                    let p = parts[written], segment = scratch.appendingPathComponent(String(written))
                    let data = try Data(contentsOf: segment)
                    try FileManager.default.removeItem(at: segment)
                    if let expected = p.expected, data.count != expected { throw Failure.playlist }
                    let audio = p.packed ? try Self.packedAudio(data) : data
                    total += audio.count; guard total <= 128 * 1024 * 1024 else { throw NativeMediaHTTP.Failure.tooLarge }
                    try file.write(contentsOf: audio); sink?(audio)
                    written += 1
                }
            }
        }
        guard total > 0 else { throw Failure.playlist }
        if ticket.cancelled { throw NativeMediaHTTP.Failure.cancelled }
        try file.synchronize(); try file.close()
        try FileManager.default.moveItem(at: partial, to: destination)
    }
    private static func shouldRetrySegment(_ error: Error) -> Bool {
        switch error {
        case NativeMediaHTTP.Failure.http(let status):
            return status == 408 || status == 429 || status >= 500
        case NativeMediaHTTP.Failure.transport(let code):
            return code != NSURLErrorCancelled
        case NativeMediaHTTP.Failure.network:
            return true
        default:
            return false
        }
    }
    private func attributes(_ line: String) -> [String: String] {
        guard let regex = try? NSRegularExpression(pattern: "([A-Z0-9-]+)=(?:\"([^\"]*)\"|([^,]*))") else { return [:] }
        var result: [String: String] = [:]
        for match in regex.matches(in: line, range: NSRange(line.startIndex..., in: line)) {
            guard let key = Range(match.range(at: 1), in: line), let value = Range(match.range(at: match.range(at: 2).location == NSNotFound ? 3 : 2), in: line) else { continue }
            result[String(line[key])] = String(line[value])
        }
        return result
    }
    // Same packed-audio/TS extraction as the existing mobile resolver, ported to Swift.
    // Original adaptation: rootscripts/cloverscripts riff-muriel, MIT.
    static func packedAudio(_ data: Data) throws -> Data {
        let bytes = [UInt8](data)
        if bytes.first == 0x47 {
            var output = Data(), audioPID = -1, i = 0
            while i + 188 <= bytes.count {
                if bytes[i] != 0x47 { i += 1; continue }
                let pid = Int(bytes[i + 1] & 31) << 8 | Int(bytes[i + 2]), start = bytes[i + 1] & 64 != 0
                let adaptation = (bytes[i + 3] >> 4) & 3
                var at = i + 4
                if adaptation == 0 || adaptation == 2 { i += 188; continue }
                if adaptation == 3 { at += 1 + Int(bytes[at]) }
                if at < i + 188 {
                    if start && at + 8 < i + 188 && bytes[at] == 0 && bytes[at + 1] == 0 && bytes[at + 2] == 1 {
                        let stream = bytes[at + 3]
                        if stream >= 0xc0 && stream <= 0xdf { audioPID = pid; at += 9 + Int(bytes[at + 8]) }
                        else if pid == audioPID { i += 188; continue }
                    }
                    if pid == audioPID && at < i + 188 { output.append(contentsOf: bytes[at..<i + 188]) }
                }
                i += 188
            }
            guard !output.isEmpty else { throw Failure.playlist }; return output
        }
        var at = 0
        while at + 10 <= bytes.count && bytes[at] == 0x49 && bytes[at + 1] == 0x44 && bytes[at + 2] == 0x33 {
            let size = Int(bytes[at + 6]) << 21 | Int(bytes[at + 7]) << 14 | Int(bytes[at + 8]) << 7 | Int(bytes[at + 9])
            at += 10 + size + (bytes[at + 5] & 16 != 0 ? 10 : 0)
            guard at <= bytes.count else { throw Failure.playlist }
        }
        return Data(bytes[at...])
    }
}
