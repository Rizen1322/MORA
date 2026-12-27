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
    mutating func apply(_ action: String) {
        guard state != .done && state != .cancelled else { return }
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
