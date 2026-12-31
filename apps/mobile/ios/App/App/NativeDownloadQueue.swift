import Foundation

struct NativeDownloadJob: Codable, Equatable, Identifiable {
    enum State: String, Codable { case queued, downloading, paused, failed, done, cancelled }
    enum Transfer: Equatable {
        case background
        case inApp
        init?(sourceKind: String?, supportsBackground: Bool) {
            guard let sourceKind, !sourceKind.isEmpty else { return nil }
            self = supportsBackground && ["direct", "yandex"].contains(sourceKind) ? .background : .inApp
        }
    }
    static let maximumBytes: Int64 = 128 * 1024 * 1024
    enum ReceiptError: LocalizedError {
        case size, range, format
        var errorDescription: String? {
            switch self {
            case .size: return "Файл пустой или больше 128 МБ"
            case .range: return "Трек загрузился не полностью. Повторите загрузку"
            case .format: return "Сервис вернул страницу или данные вместо аудио"
            }
        }
    }

    /// Validate the final file, not just the status of the last HTTP response.
    /// A resumed 206 can describe only the tail of an assembled file.
    static func validateReceipt(status: Int, bytes: Int64, length: String?, range: String?,
                                mediaType: String?, encoding: String?) throws {
        guard (1...maximumBytes).contains(bytes) else { throw ReceiptError.size }
        let type = mediaType?.lowercased().split(separator: ";").first?.trimmingCharacters(in: .whitespaces) ?? ""
        guard !["text/html", "application/xhtml+xml", "application/json", "text/xml", "application/xml"].contains(type),
              !type.hasSuffix("+json") else { throw ReceiptError.format }
        func number(_ field: Substring) -> Int64? {
            guard !field.isEmpty, field.utf8.count <= 24, field.utf8.allSatisfy({ (48...57).contains($0) }) else { return nil }
            return Int64(field)
        }
        let coding = encoding?.lowercased().trimmingCharacters(in: .whitespaces) ?? ""
        let identity = coding.isEmpty || coding == "identity"
        var expected = bytes
        if status == 206 {
            guard identity, let range, range.utf8.count <= 96, range.lowercased().hasPrefix("bytes ") else { throw ReceiptError.range }
            let parts = range.dropFirst(6).split(separator: "/", omittingEmptySubsequences: false)
            guard parts.count == 2, number(parts[1]) == bytes else { throw ReceiptError.range }
            let offsets = parts[0].split(separator: "-", omittingEmptySubsequences: false)
            guard offsets.count == 2, let first = number(offsets[0]), first < bytes, number(offsets[1]) == bytes - 1 else {
                throw ReceiptError.range
            }
            expected = bytes - first
        } else {
            guard status == 200, range == nil else { throw ReceiptError.range }
        }
        // URLSession may transparently decompress a 200 response. In that
        // case Content-Length describes the wire bytes, not this file.
        if identity, let length, number(length.trimmingCharacters(in: .whitespaces)[...]) != expected {
            throw ReceiptError.range
        }
    }

    /// Decide whether a reservation is possible before deleting any file.
    /// Reducing the existing cache budget (no reservation) is best effort.
    static func evictionPlan(_ jobs: [Self], occupied: Int64, budget: Int64, reserve: Int64,
                             replacing: String?, protecting pinned: () -> Set<String>) -> Set<String> {
        guard reserve >= 0, budget >= reserve, occupied > budget - reserve else { return [] }
        var missing = occupied - (budget - reserve)
        let protected = pinned()
        var selected = Set<String>()
        for job in jobs where job.id != replacing && job.state == .done &&
            job.reservedBytes > 0 && !protected.contains(job.trackId) {
            selected.insert(job.id)
            missing -= job.reservedBytes
            if missing <= 0 { return selected }
        }
        return reserve == 0 ? selected : []
    }

    var id = UUID().uuidString
    var trackId: String
    var title: String, artist: String, album: String
    var duration: Double
    var expectedBytes: Int64
    var receivedBytes: Int64 = 0
    var state: State = .queued
    var error: String?
    var attempts = 0
    var createdAt = Date()
    var reservedBytes: Int64 { state == .done && receivedBytes > 0 ? receivedBytes : max(receivedBytes, expectedBytes) }
    var progress: Double { expectedBytes > 0 ? min(1, max(0, Double(receivedBytes) / Double(expectedBytes))) : 0 }
    func eta(elapsed: Double) -> Double? {
        guard receivedBytes > 0, expectedBytes >= receivedBytes, elapsed > 0 else { return nil }
        return Double(expectedBytes - receivedBytes) * elapsed / Double(receivedBytes)
    }
    var receiving: Bool { state == .queued || state == .downloading }
    var canRestore: Bool { receiving || state == .paused }

    func accepts(_ action: String) -> Bool {
        switch action {
        case "pause": return receiving
        case "resume": return state == .paused
        case "retry": return state == .paused || state == .failed
        case "cancel": return canRestore || state == .failed
        default: return false
        }
    }

    mutating func apply(_ action: String) {
        guard accepts(action) else { return }
        switch action {
        case "pause": state = .paused
        case "resume", "retry": state = .queued; error = nil
        case "cancel": state = .cancelled
        default: break
        }
    }
    mutating func finish(_ result: Result<Int64, Error>) {
        switch result {
        case .success(let bytes):
            let total = max(Int64(0), bytes)
            receivedBytes = total
            expectedBytes = total
            state = .done
            error = nil
        case .failure(let err):
            state = .failed
            error = err.localizedDescription
        }
    }
    /// A completed error response and a transport error use the same budget.
    /// The service may delay a retry, never bring its deadline forward.
    static func retryInterval(attempts: Int, status: Int?, error: Error?, retryAfter: Int?) -> TimeInterval? {
        guard (0..<3).contains(attempts) else { return nil }
        let refusal = status.map { !(200...299).contains($0) } ?? false
        if let error {
            let ns = error as NSError
            guard ns.domain == NSURLErrorDomain else { return nil }
            switch ns.code {
            case NSURLErrorTimedOut, NSURLErrorNetworkConnectionLost, NSURLErrorNotConnectedToInternet,
                 NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost, NSURLErrorDNSLookupFailed: break
            case NSURLErrorBadServerResponse where refusal: break
            default: return nil
            }
        }
        if refusal {
            guard let status, [408, 429, 500, 502, 503, 504].contains(status) else { return nil }
        } else if error == nil { return nil }
        // Do not schedule a transfer that could sit around for days with
        // an expired URL. A long hold requires a fresh user-initiated load.
        guard (retryAfter ?? 0) <= 86_400 else { return nil }
        return max(retryDelay(attempt: attempts + 1), Double(retryAfter ?? 0))
    }

    static func retryDelay(attempt: Int) -> Double { min(300, pow(2, Double(max(0, min(10, attempt)))) * 5) }
}

/// Additions share the manager's serial disk queue with progress and completion.
/// Hold only the insertion slot across the write, never the main thread. Other
/// mutations remain authoritative and can invalidate a snapshot while it writes.
@MainActor final class NativeDownloadInsertions {
    private var writing = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private var revision: UInt = 0

    func queueChanged() { revision &+= 1 }

    func persist(on io: DispatchQueue, to file: URL, snapshot: () throws -> [NativeDownloadJob],
                 commit: () -> Void) async throws {
        if writing { await withCheckedContinuation { waiting.append($0) } }
        writing = true
        defer {
            if waiting.isEmpty { writing = false }
            else { waiting.removeFirst().resume() }
        }
        while true {
            try Task.checkCancellation()
            let jobs = try snapshot()
            let expected = revision
            try await withCheckedThrowingContinuation { (result: CheckedContinuation<Void, Error>) in
                io.async {
                    result.resume(with: Result {
                        let data = try JSONEncoder().encode(jobs)
                        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                    })
                }
            }
            try Task.checkCancellation()
            guard expected == revision else { continue }
            commit()
            return
        }
    }
}

/// One /api/downloads scan walks the entire server cache. Share it briefly while
/// resolving links, without sharing the per-file disk checks or reservations.
struct NativeDownloadBatch {
    let active: Set<String>
    let limit: Int64
    private let checkedAt = ProcessInfo.processInfo.systemUptime
    var expired: Bool { ProcessInfo.processInfo.systemUptime - checkedAt >= 2 }

    @MainActor static func run(_ ids: [String], automatic: Bool,
                               check: () async throws -> Self?,
                               enqueue: @escaping @MainActor (String, Self?) async throws -> Bool) async throws -> (added: Int, errors: [String]) {
        var seen = Set<String>(), errors: [String] = []
        var batch: Self?, remaining = 0, submitted = 0, added = 0
        let parallel = automatic ? 1 : 2
        try await withThrowingTaskGroup(of: Void.self) { group in
            for id in ids where !id.isEmpty && seen.insert(id).inserted {
                try Task.checkCancellation()
                if remaining == 0 || batch?.expired == true {
                    batch = try await check()
                    remaining = 8
                }
                remaining -= 1
                guard batch?.active.contains(id) != true else { continue }
                if submitted >= parallel { try await group.next() }
                submitted += 1
                group.addTask { @MainActor [batch] in
                    try Task.checkCancellation()
                    do { if try await enqueue(id, batch) { added += 1 } }
                    catch {
                        try Task.checkCancellation()
                        errors.append(error.localizedDescription)
                    }
                }
            }
            try await group.waitForAll()
        }
        return (added, errors)
    }
}
