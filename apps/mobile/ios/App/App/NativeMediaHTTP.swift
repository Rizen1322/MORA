import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A Wave start deadline expired with an outstanding file transfer.
struct NativeMediaStall: LocalizedError {
    let mediaProgress: Bool
    var errorDescription: String? { "Передача аудио остановилась" }
}

/// The local preparation deadline elapsed outside a pending audio transfer.
struct NativePreparationTimeout: LocalizedError {
    let mediaProgress: Bool
    var errorDescription: String? { "Трек не удалось вовремя подготовить" }
}

final class NativePreparationTicket: @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false
    private var mediaRequested = false
    private var lastMediaByte: TimeInterval?
    private var mediaComplete = false
    private var handedOff = false
    private var deferredExpiry = false
    private var expiry: Error?
    private var tasks: [ObjectIdentifier: URLSessionTask] = [:]
    var cancelled: Bool { lock.lock(); defer { lock.unlock() }; return stopped }
    var deadlineFailure: Error? { lock.lock(); defer { lock.unlock() }; return expiry }
    var mediaProgress: Bool { lock.lock(); defer { lock.unlock() }; return lastMediaByte != nil }
    var requestedMedia: Bool { lock.lock(); defer { lock.unlock() }; return mediaRequested }
    func receivedMedia() {
        lock.lock()
        if !stopped { lastMediaByte = ProcessInfo.processInfo.systemUptime }
        lock.unlock()
    }
    func finishedMedia() {
        lock.lock(); mediaComplete = true; lock.unlock()
    }
    /// One bounded grace period for a progressing transfer or a decoder with the complete file.
    func canExtendStart(_ seconds: TimeInterval) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard !stopped, let lastMediaByte else { return false }
        return mediaComplete || ProcessInfo.processInfo.systemUptime - lastMediaByte < seconds
    }
    func add(_ task: URLSessionTask, media: Bool = false) {
        lock.lock()
        if media { mediaRequested = true; mediaComplete = false }
        tasks[ObjectIdentifier(task)] = task; let stop = stopped; lock.unlock()
        if stop { task.cancel() }
    }
    func remove(_ task: URLSessionTask) { lock.lock(); tasks.removeValue(forKey: ObjectIdentifier(task)); lock.unlock() }
    func cancel() { stop(expired: false) }
    // A user cancellation cannot subsequently be reclassified as a network timeout.
    // A startup deadline must not interrupt the renderer's growing PCM during
    // graph startup. User cancellation still owns the transfer after handoff.
    func claimStart(install: () throws -> Void) rethrows -> Bool {
        lock.lock()
        guard !stopped, !handedOff else { lock.unlock(); return false }
        handedOff = true
        lock.unlock()
        do {
            // Decoder and renderer calls must never run under the ticket lock.
            try install()
            return true
        } catch {
            // A rejected deck stays with the preparation job. Honour even a
            // deadline that elapsed while the renderer was checking the deck.
            lock.lock()
            handedOff = false
            let expire = deferredExpiry
            lock.unlock()
            if expire { expireStart() }
            throw error
        }
    }
    func expireStart() { stop(expired: true) }
    private func stop(expired: Bool) {
        lock.lock()
        guard !stopped else { lock.unlock(); return }
        if expired && handedOff { deferredExpiry = true; lock.unlock(); return }
        stopped = true
        if expired {
            if mediaRequested && !mediaComplete { expiry = NativeMediaHTTP.Failure.transport(URLError.timedOut.rawValue) }
            else { expiry = NativePreparationTimeout(mediaProgress: lastMediaByte != nil) }
        }
        let pending = Array(tasks.values)
        lock.unlock()
        for task in pending { task.cancel() }
    }

    func startDeadline(_ seconds: TimeInterval) -> Task<Void, Never> {
        Task {
            let delay = UInt64(seconds * 1_000_000_000)
            do {
                try await Task.sleep(nanoseconds: delay)
                if canExtendStart(seconds) { try await Task.sleep(nanoseconds: delay) }
            } catch { return }
            if !Task.isCancelled { expireStart() }
        }
    }
}

/// Native file transport while the background-audio process is running. No WebView
/// fetch, JS wake-up, page timer or finite beginBackgroundTask is involved.
final class NativeMediaHTTP: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    enum Failure: LocalizedError {
        case invalidURL, http(Int), transport(Int), network, invalidRange, cancelled, tooLarge

        static func invalidSubstitute(_ error: Error) -> Bool {
            switch error {
            case Failure.http(404), Failure.http(410), Failure.tooLarge: return true
            default: return false
            }
        }

        static func isConnectionLoss(_ error: Error) -> Bool {
            let code: Int
            switch error {
            case Failure.transport(let value): code = value
            case let url as URLError: code = url.errorCode
            default: return false
            }
            switch URLError.Code(rawValue: code) {
            case .timedOut, .notConnectedToInternet, .networkConnectionLost, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost:
                return true
            default: return false
            }
        }

        var errorDescription: String? {
            if case .transport(let code) = self, code == URLError.timedOut.rawValue {
                return "Не дождались аудио. Нажмите ▶, чтобы повторить."
            }
            if Self.isConnectionLoss(self) { return "Не удалось загрузить трек. Проверьте подключение к интернету." }
            switch self {
            case .invalidURL, .http, .transport, .network, .invalidRange: return "Не удалось загрузить трек из этого источника."
            case .cancelled: return "Загрузка отменена."
            case .tooLarge: return "Аудиофайл слишком большой для воспроизведения."
            }
        }
    }
    private final class Representation: @unchecked Sendable {
        var initial: Data?
        var etag: String?
        var url: URL?
        var length: Int?
    }
    private final class Transfer {
        let partial: URL, file: FileHandle, limit: Int, resumeOffset: Int, ticket: NativePreparationTicket
        let completion: (Result<Void, Error>) -> Void
        let sink: ((Data) -> Void)?
        let representation: Representation
        let requestedRange: ClosedRange<Int>?
        var bytes: Int
        var endOffset: Int?
        var verifyRemaining = 0
        init(partial: URL, file: FileHandle, limit: Int, resumeOffset: Int, ticket: NativePreparationTicket,
             representation: Representation, requestedRange: ClosedRange<Int>?, sink: ((Data) -> Void)?,
             completion: @escaping (Result<Void, Error>) -> Void) {
            self.partial = partial; self.file = file; self.limit = limit; self.resumeOffset = resumeOffset
            self.bytes = resumeOffset
            self.representation = representation; self.requestedRange = requestedRange
            self.ticket = ticket; self.sink = sink; self.completion = completion
        }
    }
    private final class MemoryTransfer {
        let limit: Int, ticket: NativePreparationTicket
        let completion: (Result<Data, Error>) -> Void
        var capture: Representation?
        var buffer = Data()
        init(limit: Int, ticket: NativePreparationTicket, completion: @escaping (Result<Data, Error>) -> Void) {
            self.limit = limit; self.ticket = ticket; self.completion = completion
        }
    }
    static let sharedHTTPS = NativeMediaHTTP()
    // Audio decoding runs synchronously on the serial delegate queue. Keep lookahead
    // downloads from blocking the first packets of a user-selected track.
    static let queueHTTPS = NativeMediaHTTP()
    private let delegateQueue: OperationQueue = {
        let queue = OperationQueue(); queue.maxConcurrentOperationCount = 1; queue.qualityOfService = .userInitiated; return queue
    }()
    private let allowLoopback: Bool
    private let allowedHTTPHosts: Set<String>
    private let timeout: TimeInterval
    private let cache: URLCache?
    private var transfers: [Int: Transfer] = [:] // delegateQueue only
    private var memoryTransfers: [Int: MemoryTransfer] = [:] // delegateQueue only
    private lazy var session: URLSession = {
        let config = cache == nil ? URLSessionConfiguration.ephemeral : URLSessionConfiguration.default
        config.timeoutIntervalForRequest = min(20, timeout); config.timeoutIntervalForResource = timeout
        #if !os(Linux)
        config.waitsForConnectivity = true
        #endif
        config.httpCookieStorage = nil; config.urlCache = cache; config.httpMaximumConnectionsPerHost = 6
        return URLSession(configuration: config, delegate: self, delegateQueue: delegateQueue)
    }()
    init(allowLoopback: Bool = false, allowedHTTPHosts: Set<String> = [], timeout: TimeInterval = 300, cache: URLCache? = nil) {
        self.allowLoopback = allowLoopback; self.allowedHTTPHosts = allowedHTTPHosts; self.timeout = timeout; self.cache = cache
        super.init()
    }
    func invalidate() { delegateQueue.addOperation { self.session.invalidateAndCancel() } }
    private func valid(_ url: URL) -> Bool {
        guard url.user == nil, url.password == nil, let host = url.host, !host.isEmpty else { return false }
        return url.scheme == "https" || (url.scheme == "http" && (allowedHTTPHosts.contains(host)
            || (allowLoopback && ["127.0.0.1", "localhost", "::1"].contains(host))))
    }
    /// sink receives the bytes as they arrive (progressive decoding); the whole file is still written.
    /// Automatically retries transient connection losses up to 2 times using HTTP Range resume.
    struct Prefix {
        let bytes: Data
        let etag: String
        let url: URL
    }

    /// Keep a small, strongly validated beginning only. Never splice a new rendition into it.
    func prefix(_ url: URL, ticket: NativePreparationTicket) async throws -> Prefix? {
        guard valid(url), !ticket.cancelled else { return nil }
        let length = 65536
        let info = Representation()
        let bytes = try await dataAttempt(url, headers: ["Range": "bytes=0-65535", "Accept-Encoding": "identity"],
                                          limit: length, ticket: ticket, timeout: 3, capture: info)
        guard bytes.count == length, let tag = info.etag, let final = info.url else { return nil }
        return Prefix(bytes: bytes, etag: tag, url: final)
    }

    func download(_ url: URL, to destination: URL, headers: [String: String] = [:], limit: Int = 128 * 1024 * 1024,
                  ticket: NativePreparationTicket, sink: ((Data) -> Void)? = nil, prefix: Prefix? = nil) async throws {
        guard valid(url), limit > 0 else { throw Failure.invalidURL }
        if ticket.cancelled { throw Failure.cancelled }
        guard !FileManager.default.fileExists(atPath: destination.path) else { throw Failure.network }
        let partial = destination.deletingLastPathComponent().appendingPathComponent("\(UUID().uuidString).download")
        guard FileManager.default.createFile(atPath: partial.path, contents: nil, attributes: NativePreparationFiles.attributes) else {
            throw Failure.network
        }
        defer { try? FileManager.default.removeItem(at: partial) }

        let representation = Representation()
        var requestedRange: ClosedRange<Int>?
        if let header = headers.first(where: { $0.key.caseInsensitiveCompare("Range") == .orderedSame })?.value {
            guard header.hasPrefix("bytes="), let range = Self.byteRange(header.dropFirst(6)), sink == nil else { throw Failure.invalidRange }
            requestedRange = range
        }
        if let prefix, requestedRange == nil, prefix.bytes.count < limit {
            representation.initial = prefix.bytes
            representation.url = prefix.url
            representation.etag = prefix.etag
            let handle = try FileHandle(forWritingTo: partial)
            defer { try? handle.close() }
            try handle.write(contentsOf: prefix.bytes)
        }
        for attempt in 0..<3 {
            var resumeOffset = (try? FileManager.default.attributesOfItem(atPath: partial.path)[.size] as? Int) ?? 0
            if resumeOffset > 0, sink == nil, requestedRange != nil || representation.etag == nil {
                let file = try FileHandle(forWritingTo: partial)
                defer { try? file.close() }
                try file.truncate(atOffset: 0)
                resumeOffset = 0
            }
            do {
                try await downloadAttempt(url, partial: partial, resumeOffset: resumeOffset, headers: headers,
                                          limit: limit, ticket: ticket, representation: representation,
                                          requestedRange: requestedRange, sink: sink)
                guard !ticket.cancelled else { throw Failure.cancelled }
                let size = (try? FileManager.default.attributesOfItem(atPath: partial.path)[.size] as? Int) ?? 0
                guard size > 0 else { throw Failure.network }
                try FileManager.default.moveItem(at: partial, to: destination)
                return
            } catch {
                guard attempt < 2, !ticket.cancelled, Failure.isConnectionLoss(error) else {
                    throw error
                }
                let backoffNs: UInt64 = attempt == 0 ? 800_000_000 : 1_800_000_000
                try await Task.sleep(nanoseconds: backoffNs)
                if ticket.cancelled { throw Failure.cancelled }
            }
        }
        throw Failure.network
    }

    private func downloadAttempt(_ url: URL, partial: URL, resumeOffset: Int, headers: [String: String], limit: Int,
                                 ticket: NativePreparationTicket, representation: Representation, requestedRange: ClosedRange<Int>?,
                                 sink: ((Data) -> Void)?) async throws {
        try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                delegateQueue.addOperation {
                    do {
                        guard !ticket.cancelled else { throw Failure.cancelled }
                        let file = try FileHandle(forUpdating: partial)
                        if resumeOffset > 0 { try file.seekToEnd() }
                        var request = URLRequest(url: url); request.cachePolicy = .reloadIgnoringLocalCacheData
                        request.allHTTPHeaderFields = headers
                        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
                        if resumeOffset > 0, representation.etag != nil {
                            request.setValue("bytes=\(resumeOffset)-", forHTTPHeaderField: "Range")
                            request.setValue(representation.etag, forHTTPHeaderField: "If-Range")
                        }
                        let task = self.session.dataTask(with: request)
                        if self === Self.sharedHTTPS, sink != nil { task.priority = URLSessionTask.highPriority }
                        self.transfers[task.taskIdentifier] = Transfer(partial: partial, file: file, limit: limit,
                            resumeOffset: resumeOffset, ticket: ticket, representation: representation, requestedRange: requestedRange,
                            sink: sink, completion: { continuation.resume(with: $0) })
                        ticket.add(task, media: true); task.resume()
                    } catch { continuation.resume(throwing: error) }
                }
            }
        }, onCancel: {
            ticket.cancel()
        })
    }

    func data(_ url: URL, headers: [String: String] = [:], limit: Int = 1024 * 1024,
              ticket: NativePreparationTicket, timeout: TimeInterval? = nil) async throws -> Data {
        guard valid(url), limit > 0 else { throw Failure.invalidURL }
        if ticket.cancelled { throw Failure.cancelled }
        var lastError: Error?
        for attempt in 0..<2 {
            do {
                return try await dataAttempt(url, headers: headers, limit: limit, ticket: ticket, timeout: timeout)
            } catch {
                lastError = error
                guard attempt == 0, !ticket.cancelled, Failure.isConnectionLoss(error) else { throw error }
                try await Task.sleep(nanoseconds: 250_000_000)
                if ticket.cancelled { throw Failure.cancelled }
            }
        }
        throw lastError ?? Failure.network
    }

    private func dataAttempt(_ url: URL, headers: [String: String], limit: Int,
                             ticket: NativePreparationTicket, timeout: TimeInterval?, capture: Representation? = nil) async throws -> Data {
        try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, Error>) in
                delegateQueue.addOperation {
                    guard !ticket.cancelled else { continuation.resume(throwing: Failure.cancelled); return }
                    var request = URLRequest(url: url)
                    request.cachePolicy = self.cache == nil ? .reloadIgnoringLocalCacheData : .returnCacheDataElseLoad
                    if let timeout { request.timeoutInterval = max(1, timeout) }
                    request.allHTTPHeaderFields = headers
                    let task = self.session.dataTask(with: request)
                    task.priority = capture == nil ? URLSessionTask.highPriority : URLSessionTask.lowPriority
                    self.memoryTransfers[task.taskIdentifier] = MemoryTransfer(limit: limit, ticket: ticket, completion: { continuation.resume(with: $0) })
                    self.memoryTransfers[task.taskIdentifier]?.capture = capture
                    ticket.add(task); task.resume()
                }
            }
        }, onCancel: {
            ticket.cancel()
        })
    }
    private func finishMemory(_ task: URLSessionTask, _ result: Result<Data, Error>) {
        guard let transfer = memoryTransfers.removeValue(forKey: task.taskIdentifier) else { return }
        transfer.ticket.remove(task)
        if case .success(let data) = result, data.isEmpty {
            transfer.completion(.failure(Failure.network))
            return
        }
        transfer.completion(result)
    }
    private func finish(_ task: URLSessionTask, _ result: Result<Void, Error>) {
        guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
        transfer.ticket.remove(task)
        var outcome = result
        do {
            try transfer.file.close()
            if case .success = outcome {
                guard !transfer.ticket.cancelled else { throw Failure.cancelled }
                guard transfer.bytes > 0 else { throw Failure.network }
                if transfer.verifyRemaining > 0 || transfer.endOffset.map({ transfer.bytes < $0 }) == true {
                    throw Failure.transport(URLError.networkConnectionLost.rawValue)
                }
            }
        } catch { outcome = .failure(error) }
        transfer.completion(outcome)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let transfer = memoryTransfers[dataTask.taskIdentifier] {
            guard let response = response as? HTTPURLResponse, (200...299).contains(response.statusCode) else {
                finishMemory(dataTask, .failure(Failure.http((response as? HTTPURLResponse)?.statusCode ?? 0)))
                completionHandler(.cancel); return
            }
            if let capture = transfer.capture {
                guard let partial = Self.contentRange(response), partial.range == 0...65535, partial.total > 65536,
                      let tag = response.value(forHTTPHeaderField: "ETag"), tag.hasPrefix("\""), tag.hasSuffix("\"") else {
                    finishMemory(dataTask, .failure(Failure.invalidRange)); completionHandler(.cancel); return
                }
                capture.etag = tag
                capture.url = response.url
            }
            guard response.expectedContentLength <= Int64(transfer.limit) else {
                finishMemory(dataTask, .failure(Failure.tooLarge)); completionHandler(.cancel); return
            }
            completionHandler(.allow); return
        }
        guard let transfer = transfers[dataTask.taskIdentifier] else { completionHandler(.cancel); return }
        guard let response = response as? HTTPURLResponse, (200...299).contains(response.statusCode) else {
            finish(dataTask, .failure(Failure.http((response as? HTTPURLResponse)?.statusCode ?? 0)))
            completionHandler(.cancel); return
        }
        do {
            let etag = response.value(forHTTPHeaderField: "ETag").flatMap { $0.hasPrefix("\"") && $0.hasSuffix("\"") ? $0 : nil }
            if let range = transfer.requestedRange {
                guard Self.contentRange(response)?.range == range else { throw Failure.invalidRange }
                transfer.endOffset = range.upperBound - range.lowerBound + 1
            } else if response.statusCode == 206 {
                guard transfer.resumeOffset > 0, let partial = Self.contentRange(response),
                      partial.range.lowerBound == transfer.resumeOffset, partial.range.upperBound == partial.total - 1,
                      etag != nil, etag == transfer.representation.etag,
                      response.url == transfer.representation.url else { throw Failure.invalidRange }
                if let length = transfer.representation.length, length != partial.total { throw Failure.invalidRange }
                transfer.endOffset = partial.total
                transfer.representation.length = partial.total
            } else {
                let length = Int(exactly: response.expectedContentLength).flatMap { $0 >= 0 ? $0 : nil }
                if transfer.resumeOffset > 0, transfer.sink != nil, transfer.representation.initial == nil {
                    // No strong validator or the CDN ignored Range. Verify every byte
                    // already delivered before feeding any new data to the live decoder.
                    guard response.statusCode == 200 else { throw Failure.invalidRange }
                    if let length, let old = transfer.representation.length, length != old { throw Failure.invalidRange }
                    transfer.verifyRemaining = transfer.resumeOffset
                    try transfer.file.seek(toOffset: 0)
                } else if transfer.resumeOffset > 0 {
                    transfer.representation.initial = nil
                    try transfer.file.truncate(atOffset: 0)
                    try transfer.file.seek(toOffset: 0)
                    transfer.bytes = 0
                    transfer.representation.length = nil
                }
                transfer.representation.length = length ?? transfer.representation.length
                transfer.endOffset = transfer.representation.length
                transfer.representation.etag = etag
                transfer.representation.url = response.url
            }
            guard (transfer.endOffset ?? 0) <= transfer.limit,
                  response.expectedContentLength <= Int64(transfer.limit - transfer.bytes + transfer.verifyRemaining) else { throw Failure.tooLarge }
            if let initial = transfer.representation.initial {
                transfer.representation.initial = nil
                transfer.sink?(initial)
            }
            completionHandler(.allow)
        } catch {
            finish(dataTask, .failure(error)); completionHandler(.cancel)
        }
    }

    private static func byteRange(_ value: Substring) -> ClosedRange<Int>? {
        let ends = value.split(separator: "-", omittingEmptySubsequences: false)
        guard ends.count == 2, let first = Int(ends[0]), let last = Int(ends[1]),
              first >= 0, last >= first, last < Int.max else { return nil }
        return first...last
    }

    private static func contentRange(_ response: HTTPURLResponse) -> (range: ClosedRange<Int>, total: Int)? {
        guard response.statusCode == 206, let header = response.value(forHTTPHeaderField: "Content-Range"),
              header.lowercased().hasPrefix("bytes ") else { return nil }
        let parts = header.dropFirst(6).split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2, let range = byteRange(parts[0]), let total = Int(parts[1]), total > range.upperBound else { return nil }
        return (range, total)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if let transfer = memoryTransfers[dataTask.taskIdentifier] {
            guard !transfer.ticket.cancelled else { finishMemory(dataTask, .failure(Failure.cancelled)); dataTask.cancel(); return }
            guard transfer.buffer.count + data.count <= transfer.limit else { finishMemory(dataTask, .failure(Failure.tooLarge)); dataTask.cancel(); return }
            transfer.buffer.append(data)
            return
        }
        guard let transfer = transfers[dataTask.taskIdentifier] else { return }
        do {
            guard !transfer.ticket.cancelled else { throw Failure.cancelled }
            var data = data
            if transfer.verifyRemaining > 0 {
                let count = min(data.count, transfer.verifyRemaining)
                guard let previous = try transfer.file.read(upToCount: count),
                      previous.elementsEqual(data.prefix(count)) else { throw Failure.invalidRange }
                transfer.verifyRemaining -= count
                if count == data.count { return }
                data = Data(data.dropFirst(count))
            }
            guard data.count <= transfer.limit - transfer.bytes else { throw Failure.tooLarge }
            if let end = transfer.endOffset, data.count > end - transfer.bytes { throw Failure.invalidRange }
            try transfer.file.write(contentsOf: data); transfer.bytes += data.count
            if !data.isEmpty { transfer.ticket.receivedMedia() }
            transfer.sink?(data)
        } catch { finish(dataTask, .failure(error)); dataTask.cancel() }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let transfer = memoryTransfers[task.taskIdentifier] {
            if transfer.ticket.cancelled { finishMemory(task, .failure(Failure.cancelled)) }
            else if let error { finishMemory(task, .failure(Failure.transport((error as NSError).code))) }
            else { finishMemory(task, .success(transfer.buffer)) }
            return
        }
        if let transfer = transfers[task.taskIdentifier], transfer.ticket.cancelled { finish(task, .failure(Failure.cancelled)) }
        else if let error {
            let code = (error as NSError).code
            // Some URLSession implementations report an incomplete HTTP body as .unknown.
            if code == URLError.unknown.rawValue, let transfer = transfers[task.taskIdentifier],
               let end = transfer.endOffset, transfer.bytes > 0, transfer.bytes < end {
                finish(task, .failure(Failure.transport(URLError.networkConnectionLost.rawValue)))
            } else { finish(task, .failure(Failure.transport(code))) }
        }
        else { finish(task, .success(())) }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard let url = request.url, valid(url) else {
            if memoryTransfers[task.taskIdentifier] != nil { finishMemory(task, .failure(Failure.invalidURL)) }
            else { finish(task, .failure(Failure.invalidURL)) }
            completionHandler(nil); return
        }
        var next = request
        if response.url?.host != url.host {
            next.setValue(nil, forHTTPHeaderField: "Authorization"); next.setValue(nil, forHTTPHeaderField: "Cookie")
        }
        completionHandler(next)
    }
}
