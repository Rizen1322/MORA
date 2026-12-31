import Foundation

func checkRetryPolicy() {
    func delay(_ status: Int?, _ error: Error? = nil, _ seconds: Int? = nil, attempts: Int = 0) -> TimeInterval? {
        NativeDownloadJob.retryInterval(attempts: attempts, status: status, error: error, retryAfter: seconds)
    }
    precondition(delay(429, nil, 125) == 125 && delay(503, URLError(.badServerResponse), 120) == 120)
    precondition(delay(429, nil, 2) == 10 && delay(408) == 10 && delay(502, nil, nil, attempts: 2) == 40)
    precondition(delay(429, nil, Int.max) == nil && delay(503, nil, 30, attempts: 3) == nil)
    precondition(delay(200) == nil && delay(nil) == nil && delay(200, URLError(.networkConnectionLost)) == 10)
    for code in [401,403,404,410,416,451,501] {
        precondition(delay(code, URLError(.timedOut)) == nil)
    }
    for failure in [URLError.Code.serverCertificateUntrusted, .secureConnectionFailed, .cancelled, .badURL] {
        precondition(delay(nil, URLError(failure)) == nil && delay(503, URLError(failure)) == nil)
    }
    precondition(delay(nil, CocoaError(.fileWriteOutOfSpace)) == nil)
}
checkRetryPolicy()

func checkEvictions() {
    func done(_ key: String) -> NativeDownloadJob {
        var job = NativeDownloadJob(trackId: key, title: "", artist: "", album: "", duration: 3, expectedBytes: 512)
        job.finish(.success(512))
        return job
    }
    let a = done("old"), b = done("protected"), c = done("next")
    var reads = 0
    func plan(_ amount: Int64, budget: Int64, replacing: String? = nil) -> Set<String> {
        NativeDownloadJob.evictionPlan([a,b,c], occupied: replacing == nil ? 1536 : 1024,
                                       budget: budget, reserve: amount, replacing: replacing) {
            reads += 1
            return ["protected"]
        }
    }
    precondition(plan(0, budget: 1536).isEmpty && plan(1, budget: 2048).isEmpty && reads == 0)
    precondition(plan(512, budget: 1536) == [a.id])
    precondition(plan(1024, budget: 1536) == [a.id, c.id])
    precondition(plan(1025, budget: 1536).isEmpty, "The reservation cannot fit even after removing every unpinned item")
    precondition(plan(1024, budget: 1536, replacing: a.id) == [c.id])
    precondition(plan(0, budget: 256) == [a.id, c.id])
}
checkEvictions()

func checkReceipts() {
    func valid(_ status: Int, _ bytes: Int64 = 512, _ length: String? = "512", _ range: String? = nil,
               type: String? = "audio/mpeg", coding: String? = nil) -> Bool {
        do {
            try NativeDownloadJob.validateReceipt(status: status, bytes: bytes, length: length, range: range,
                                                  mediaType: type, encoding: coding)
            return true
        } catch { return false }
    }
    precondition(valid(200) && valid(200, 512, nil, type: nil) && valid(200, 512, "132", coding: "gzip"))
    precondition(valid(206, 512, "512", "bytes 0-511/512") && valid(206, 512, "212", "bytes 300-511/512"))
    precondition(!valid(200, 0, "0") && !valid(200, 512, "511") && !valid(200, 512, "513"))
    precondition(!valid(200, 512, "512", "bytes 0-511/512") && !valid(204) && !valid(206))
    precondition(!valid(200, type: "Text/HTML; charset=utf-8") && !valid(200, type: "application/problem+json"))
    precondition(!valid(206, 512, "512", "bytes 0-511/1024") && !valid(206, 512, "512", "bytes 512-1023/1024"))
    precondition(!valid(206, 512, "512", "bytes 0-511/*") && !valid(206, 512, "512", "bytes 1-511/512"))
    precondition(!valid(206, 512, nil, "bytes 5-9223372036854775807/512") && !valid(206, 512, nil, "bytes -1-511/512"))
    precondition(valid(200, NativeDownloadJob.maximumBytes, nil) && !valid(200, NativeDownloadJob.maximumBytes + 1, nil))
}
checkReceipts()


var job = NativeDownloadJob(trackId: "one", title: "Трек", artist: "Исполнитель", album: "", duration: 180, expectedBytes: 1000)
assert(job.state == .queued)
job.receivedBytes = 400
assert(job.progress == 0.4)
assert(job.eta(elapsed: 4) == 6)
precondition(job.receiving && job.canRestore && job.accepts("pause") && !job.accepts("resume"))
job.apply("pause")
assert(job.state == .paused)
precondition(!job.receiving && job.canRestore && !job.accepts("pause") && job.accepts("resume"))
job.apply("resume")
assert(job.state == .queued)
precondition(!job.accepts("resume") && !job.accepts("retry"))
job.apply("cancel")
assert(job.state == .cancelled)
precondition(!job.canRestore && !job.receiving && !job.accepts("cancel"))
job.apply("resume")
assert(job.state == .cancelled)
let encoded = try JSONEncoder().encode([job])
let restored = try JSONDecoder().decode([NativeDownloadJob].self, from: encoded)
assert(restored == [job])
assert(NativeDownloadJob.retryDelay(attempt: 1) == 10)
assert(NativeDownloadJob.retryDelay(attempt: 99) == 300)
job.receivedBytes = 1400
assert(job.reservedBytes == 1400, "Unknown content length must reserve received bytes")
job.receivedBytes = 400
assert(job.reservedBytes == 1000, "Queued transfers keep their estimate reserved")

assert(NativeDownloadJob.Transfer(sourceKind: "direct", supportsBackground: true) == .background)
assert(NativeDownloadJob.Transfer(sourceKind: "yandex", supportsBackground: true) == .background)
assert(NativeDownloadJob.Transfer(sourceKind: "hls", supportsBackground: true) == .inApp)
assert(NativeDownloadJob.Transfer(sourceKind: "direct", supportsBackground: false) == .inApp)

var completion = NativeDownloadJob(trackId: "two", title: "Трек", artist: "", album: "", duration: 180, expectedBytes: 1000)
completion.state = .downloading
completion.finish(.failure(CocoaError(.fileWriteOutOfSpace)))
precondition(!completion.canRestore && completion.accepts("retry") && !completion.accepts("resume"))
assert(completion.state == .failed && completion.error != nil, "A successful transfer that cannot be saved is retryable")
completion.finish(.success(1100))
precondition(!completion.canRestore && !completion.receiving && !completion.accepts("retry"))
assert(completion.state == .done && completion.progress == 1 && completion.receivedBytes == 1100 && completion.error == nil)

@MainActor func checkBatch(automatic: Bool) async throws {
    let ids = (1...16).map(String.init)
    var started: [String] = [], working = 0, peak = 0, scans = 0
    let result = try await NativeDownloadBatch.run(ids + ["3", "7", ""], automatic: automatic, check: {
        scans += 1
        return NativeDownloadBatch(active: ["6"], limit: Int64(scans))
    }) { id, batch in
        started.append(id)
        working += 1; peak = max(peak, working)
        defer { working -= 1 }
        try await Task.sleep(nanoseconds: 5_000_000)
        precondition(batch?.limit == (Int(id)! <= 8 ? 1 : 2))
        if id == "4" { throw CocoaError(.fileWriteOutOfSpace) }
        return id != "10" // Another request started this transfer while resolving the link.
    }
    precondition(scans == 2 && peak == (automatic ? 1 : 2))
    precondition(result.added == 13 && result.errors.count == 1)
    precondition(Set(started) == Set(ids).subtracting(["6"]) && started.count == 15)
    if automatic { precondition(started == ids.filter { $0 != "6" }) }
}

try await checkBatch(automatic: false)
try await checkBatch(automatic: true)
let cancelled = Task { @MainActor in
    try await NativeDownloadBatch.run(["1", "2"], automatic: false, check: {
        try await Task.sleep(nanoseconds: 500_000_000)
        return nil
    }) { _, _ in preconditionFailure("Cancelled batch scheduled a download") }
}
cancelled.cancel()
do { _ = try await cancelled.value; preconditionFailure("Cancellation ignored") } catch is CancellationError {}
@MainActor func checkInsertions() async throws {
    let writer = NativeDownloadInsertions()
    let io = DispatchQueue(label: "fixture.queue.io")
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appendingPathComponent("queue.json")
    let seed = NativeDownloadJob(trackId: "seed", title: "", artist: "", album: "", duration: 1, expectedBytes: 10)
    var live = [seed], attempts = 0
    func read() -> [NativeDownloadJob] {
        try! JSONDecoder().decode([NativeDownloadJob].self, from: Data(contentsOf: file))
    }
    // Delay the first disk write until the main actor has processed a concurrent
    // completion. The first snapshot must be rebuilt before either transfer starts.
    io.suspend()
    _ = try await NativeDownloadBatch.run(["a", "b"], automatic: false, check: { nil }) { id, _ in
        let next = NativeDownloadJob(trackId: id, title: "", artist: "", album: "", duration: 1, expectedBytes: 10)
        try await writer.persist(on: io, to: file) {
            attempts += 1
            if attempts == 1 {
                Task { @MainActor in
                    live[0].finish(.success(10))
                    writer.queueChanged()
                    io.resume()
                }
            }
            return live + [next]
        } commit: {
            precondition(live[0].state == .done && read() == live + [next])
            live.append(next)
        }
        return true
    }
    precondition(attempts == 3 && Set(live.map(\.trackId)) == ["seed", "a", "b"] && read() == live)
    do {
        try await writer.persist(on: io, to: directory) { [] } commit: {
            preconditionFailure("Started without a durable queue")
        }
        preconditionFailure("Unexpected success writing to a directory")
    } catch { precondition(read() == live) }
    let cancelled = Task { @MainActor in
        try await writer.persist(on: io, to: file) {
            withUnsafeCurrentTask { $0?.cancel() }
            return live
        } commit: { preconditionFailure("Started a cancelled download") }
    }
    do { try await cancelled.value; preconditionFailure("Expected cancellation") } catch is CancellationError {}
}
try await checkInsertions()
print("Native download queue passed")
