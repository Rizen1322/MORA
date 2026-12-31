import Foundation
import Network

@MainActor final class NativeDownloadManager: NSObject, URLSessionDownloadDelegate {
    static let shared = NativeDownloadManager()
    static let identifier = "ru.mora.player.downloads"
    static let changed = Notification.Name("mora.downloads.changed")
    nonisolated static var root: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.ru.mora.player")?.appendingPathComponent("downloads", isDirectory: true)
    }
    private(set) var jobs: [NativeDownloadJob] = []
    private var tasks: [String: URLSessionDownloadTask] = [:]
    private var restoring = Set<String>()
    private var resolving: [String: UUID] = [:]
    private var started: [String: Date] = [:]
    private var readyFiles: [String: URL] = [:]
    private let io = DispatchQueue(label: "ru.mora.download-io", qos: .utility)
    private let insertions = NativeDownloadInsertions()
    private var pendingAdds: [String: String] = [:]
    private var lastSave = Date.distantPast
    private var limitBytes: Int64 = 512 * 1024 * 1024
    private var serverAvailableBytes: Int64?
    private var cacheBudget: Int64 { min(limitBytes, serverAvailableBytes ?? limitBytes) }
    private(set) var settingsRevision = 0
    private(set) var settingsLoadedAt: TimeInterval?
    private(set) var keepWave: Int = max(0, min(50, UserDefaults.standard.integer(forKey: "mora.downloads.keepWave")))
    private(set) var autoLiked = UserDefaults.standard.bool(forKey: "mora.downloads.autoLiked")
    private(set) var keepLikes: Int = max(0, min(200, UserDefaults.standard.integer(forKey: "mora.downloads.keepLikes")))
    private var completion: (() -> Void)?
    #if DEBUG
    private var visualFixtureId: String?
    #endif
    private let network = NWPathMonitor()
    private var wifi = false
    private var wifiOnly: Bool { UserDefaults.standard.bool(forKey: "mora.downloads.wifiOnly") }
    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.background(withIdentifier: Self.identifier)
        configuration.sessionSendsLaunchEvents = true
        configuration.sharedContainerIdentifier = "group.ru.mora.player"
        configuration.httpMaximumConnectionsPerHost = 2
        configuration.waitsForConnectivity = true
        let queue = OperationQueue(); queue.maxConcurrentOperationCount = 1
        return URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    }()

    private func rebuildReadyFilesCache() {
        guard let root = Self.root else { readyFiles = [:]; return }
        var map: [String: URL] = [:]
        for job in jobs where job.state == .done {
            let url = root.appendingPathComponent(job.id + ".media")
            if FileManager.default.isReadableFile(atPath: url.path) {
                map[job.trackId] = url
            }
        }
        readyFiles = map
    }

    private override init() {
        super.init()
        if let saved = UserDefaults.standard.object(forKey: "mora.downloads.limitBytes") as? Int64 { limitBytes = saved }
        serverAvailableBytes = UserDefaults.standard.object(forKey: "mora.downloads.serverAvailableBytes") as? Int64
        if let root = Self.root {
            do {
                try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
                let file = root.appendingPathComponent("queue.json")
                if FileManager.default.fileExists(atPath: file.path) {
                    let data = try Data(contentsOf: file)
                    guard data.count <= 4 * 1024 * 1024 else { throw CocoaError(.fileReadCorruptFile) }
                    let loaded = try JSONDecoder().decode([NativeDownloadJob].self, from: data)
                    guard loaded.count <= 10000, Set(loaded.map(\.id)).count == loaded.count,
                          loaded.allSatisfy({ UUID(uuidString: $0.id) != nil && !$0.trackId.isEmpty && $0.expectedBytes >= 0 && $0.expectedBytes <= 1_099_511_627_776 && $0.receivedBytes >= 0 && $0.receivedBytes <= 1_099_511_627_776 && $0.duration.isFinite && $0.duration > 0 && $0.duration <= 86400 }) else { throw CocoaError(.fileReadCorruptFile) }
                    jobs = loaded
                }
            } catch {
                try? FileManager.default.copyItem(at: root.appendingPathComponent("queue.json"), to: root.appendingPathComponent("queue-corrupt-\(UUID().uuidString).json"))
                NativeShellStore.shared?.show("Не удалось прочитать очередь загрузок: \(error.localizedDescription)")
            }
        }
        rebuildReadyFilesCache()
        restoring = Set(jobs.lazy.filter(\.canRestore).map(\.id))
        session.getAllTasks { tasks in
            DispatchQueue.main.async {
                for case let task as URLSessionDownloadTask in tasks {
                    if let id = task.taskDescription, self.tasks[id] === task { continue }
                    guard task.state == .running || task.state == .suspended,
                          self.index(for: task) != nil else { task.cancel(); continue }
                }
                // A callback may already have consumed a restored ID or
                // installed a replacement since getAllTasks took its snapshot.
                for i in self.jobs.indices where self.restoring.contains(self.jobs[i].id) && self.jobs[i].receiving {
                    self.jobs[i].state = .failed
                    self.jobs[i].error = "Загрузка прервана. Откройте MORA и нажмите «Повторить»"
                }
                self.restoring.removeAll()
                self.publish(force: true)
            }
        }
        network.pathUpdateHandler = { path in
            DispatchQueue.main.async { self.wifi = path.status == .satisfied && path.usesInterfaceType(.wifi) }
        }
        network.start(queue: DispatchQueue(label: "ru.mora.download-network"))
    }

    /// Background delegate events may precede getAllTasks. Only persisted,
    /// live jobs can claim a missing binding, and only once per launch.
    private func index(for task: URLSessionTask) -> Int? {
        guard let id = task.taskDescription, let i = jobs.firstIndex(where: { $0.id == id }) else { return nil }
        if let bound = tasks[id] { return bound === task ? i : nil }
        guard restoring.remove(id) != nil, jobs[i].canRestore, let download = task as? URLSessionDownloadTask else { return nil }
        tasks[id] = download
        if jobs[i].state == .paused {
            if task.state == .running { task.suspend() }
        } else if task.state == .suspended { task.resume() }
        return i
    }

    func handleEvents(_ handler: @escaping () -> Void) { completion = handler; _ = session }
    func hasTask(_ id: String) -> Bool { tasks[id] != nil }
    #if DEBUG
    #if targetEnvironment(simulator)
    func installPlaybackFile(_ url: URL, id: String, duration: Double) {
        var job = NativeDownloadJob(trackId: id, title: id, artist: "", album: "", duration: duration, expectedBytes: 1)
        job.state = .done
        jobs.append(job)
        readyFiles[id] = url
    }
    func removePlaybackFile(_ id: String) {
        jobs.removeAll { $0.trackId == id }
        readyFiles.removeValue(forKey: id)
    }
    #endif
    func installVisualFixture() -> String {
        if let id = visualFixtureId { removeVisualFixture(id) }
        var job = NativeDownloadJob(trackId: "native-download-fixture", title: "Проверка загрузки", artist: "", album: "", duration: 180, expectedBytes: 10 * 1024 * 1024)
        job.state = .downloading; job.receivedBytes = 4 * 1024 * 1024
        visualFixtureId = job.id; jobs.append(job)
        NotificationCenter.default.post(name: Self.changed, object: nil)
        return job.id
    }
    func removeVisualFixture(_ id: String) {
        guard id == visualFixtureId else { return }
        jobs.removeAll { $0.id == id }; visualFixtureId = nil
        NotificationCenter.default.post(name: Self.changed, object: nil)
    }
    #endif
    func localFile(_ trackId: String) -> URL? {
        func valid(_ url: URL) -> Bool {
            guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                  values.isRegularFile == true, let size = values.fileSize, size > 0, Int64(size) <= NativeDownloadJob.maximumBytes else { return false }
            return FileManager.default.isReadableFile(atPath: url.path)
        }
        if let cached = readyFiles[trackId] {
            if valid(cached) { return cached }
            readyFiles.removeValue(forKey: trackId)
        }
        guard let root = Self.root, let job = jobs.first(where: { $0.trackId == trackId && $0.state == .done }) else { return nil }
        let url = root.appendingPathComponent(job.id + ".media")
        guard valid(url) else { return nil }
        readyFiles[trackId] = url
        return url
    }
    private func checkDownloads() async throws -> NativeDownloadBatch? {
        guard Self.root != nil else { return nil }
        let response = try await NativeServerApp.request("GET", "/api/downloads")
        guard let raw = response["usage"] as? [String: Any] else { throw failure("Не удалось проверить место для загрузки") }
        let usage = try NativeDownloadsState.Usage(raw)
        let active = (response["jobs"] as? [[String: Any]] ?? []).compactMap { row -> String? in
            guard ["queued", "downloading", "waiting", "paused"].contains(row["state"] as? String ?? "") else { return nil }
            return row["trackId"] as? String
        }
        return NativeDownloadBatch(active: Set(active), limit: Int64(min(1e12, usage.availableForNative)))
    }

    func enqueue(_ ids: [String], automatic: Bool = false) async throws -> (added: Int, errors: [String]) {
        try await NativeDownloadBatch.run(ids, automatic: automatic, check: {
            try await self.checkDownloads()
        }) { [self] id, batch in
            let album = NativeShellStore.shared?.byId[id]?.album ?? ""
            // Transport selection belongs to the source, never to a failed request.
            return try await enqueue(trackId: id, album: album, batch: batch, automatic: automatic)
        }
    }

    func enqueue(trackId: String, album: String) async throws {
        _ = try await enqueue(trackId: trackId, album: album, batch: nil, automatic: false)
    }

    private func needsDownload(_ id: String) -> Bool {
        resolving[id] == nil && pendingAdds[id] == nil && localFile(id) == nil &&
            !jobs.contains { $0.trackId == id && (tasks[$0.id] != nil || restoring.contains($0.id)) }
    }

    private func enqueue(trackId: String, album: String, batch: NativeDownloadBatch?, automatic: Bool) async throws -> Bool {
        // The queue keeps the song identity. One recording must have just one
        // transfer even if both the song and its alternative were selected.
        func selected() -> String { NativeShellStore.shared?.byId[trackId]?.binding ?? trackId }
        let recording = selected()
        guard needsDownload(recording), batch?.active.contains(recording) != true else { return false }
        let token = UUID()
        resolving[recording] = token
        defer { if resolving[recording] == token { resolving[recording] = nil } }
        func verify() throws {
            try Task.checkCancellation()
            guard resolving[recording] == token else { throw CancellationError() }
            guard selected() == recording else { throw failure("Запись изменилась. Повторите загрузку.") }
        }
        if Self.root != nil {
            let response = try await NativeServerApp.request("POST", "/api/mobile/native-sources", body: [
                "entries": [["trackId": trackId, "entryId": UUID().uuidString, "file": 0]], "previousId": trackId])
            try verify()
            let first = (response["items"] as? [[String: Any]])?.first
            if let first {
                guard (first["trackId"] as? String ?? trackId) == trackId,
                      (first["recordingId"] as? String ?? trackId) == recording else {
                    throw failure("Запись изменилась. Повторите загрузку.")
                }
            }
            if let item = first, let source = item["source"] as? [String: Any],
               NativeDownloadJob.Transfer(sourceKind: source["kind"] as? String, supportsBackground: true) == .background,
               // A restored recording cannot be duration-checked by a background URLSession task.
               // It goes through the app's verified server download instead, which falls back to
               // the normal stream if the file does not match the catalog duration.
               ((source["substitutes"] as? [String])?.isEmpty ?? true) {
                let checked = batch?.expired == false ? batch : try await checkDownloads()
                guard let checked, !checked.active.contains(trackId), !checked.active.contains(recording) else { return false }
                let ticket = NativePreparationTicket()
                let request = try await withTaskCancellationHandler {
                    try await NativeMediaLoader(http: NativeMediaHTTP.sharedHTTPS).backgroundRequest(source, ticket: ticket)
                } onCancel: { ticket.cancel() }
                let current = checked.expired ? try await checkDownloads() : checked
                try verify()
                guard let current, !current.active.contains(trackId), !current.active.contains(recording) else { return false }
                let asset = recording == trackId ? nil : NativeShellStore.shared?.byId[recording]
                _ = try await add(trackId: recording, title: asset?.title ?? item["title"] as? String ?? "Трек",
                                  artist: asset?.artist ?? item["artist"] as? String ?? "",
                                  album: asset?.album ?? album, duration: (item["duration"] as? NSNumber)?.doubleValue ?? 0,
                                  request: request, limit: current.limit, automatic: automatic)
                return true
            }
        }
        try verify()
        _ = try await NativeServerApp.request("POST", "/api/downloads", body: ["trackId": trackId])
        return true
    }
    func add(trackId: String, title: String, artist: String, album: String, duration: Double, request: URLRequest, limit: Int64, automatic: Bool = false) async throws -> NativeDownloadJob {
        try Task.checkCancellation()
        guard pendingAdds[trackId] == nil else { throw CancellationError() }
        guard let root = Self.root, !trackId.isEmpty, trackId.utf8.count <= 512, duration.isFinite, duration > 0, duration <= 86400,
              request.url?.scheme == "https", request.url?.user == nil, request.url?.password == nil else { throw failure("Источник фоновой загрузки недоступен") }
        if let existing = jobs.first(where: { $0.trackId == trackId && (tasks[$0.id] != nil || restoring.contains($0.id) || ($0.state == .done && localFile(trackId) != nil)) }) { return existing }
        let available = max(0, limit)
        serverAvailableBytes = available
        UserDefaults.standard.set(available, forKey: "mora.downloads.serverAvailableBytes")
        let estimate = Int64(min(duration, 86400) * 40000)
        guard estimate <= cacheBudget else { throw failure("Недостаточно места или превышен лимит кэша") }
        let free = try root.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage ?? 0
        guard estimate + 64 * 1024 * 1024 < free else { throw failure("Недостаточно места или превышен лимит кэша") }
        var job = NativeDownloadJob(trackId: trackId, title: title, artist: artist, album: album, duration: duration, expectedBytes: estimate)
        pendingAdds[trackId] = job.id
        defer { if pendingAdds[trackId] == job.id { pendingAdds[trackId] = nil } }
        do {
            try await insertions.persist(on: io, to: root.appendingPathComponent("queue.json")) {
                guard pendingAdds[trackId] == job.id else { throw CancellationError() }
                evictOldestIfNeeded(protecting: currentPinnedSet().union([trackId]), reserveBytes: estimate, limit: available)
                guard occupiedBytes() + estimate <= min(available, cacheBudget) else {
                    throw failure("Недостаточно места или превышен лимит кэша")
                }
                job.state = wifiOnly && !wifi ? .queued : .downloading
                var snapshot = snapshotJobsForDisk()
                snapshot.removeAll { $0.trackId == trackId }
                snapshot.append(job)
                return snapshot
            } commit: {
                jobs.removeAll { $0.trackId == trackId }
                jobs.append(job)
                var request = request
                request.allowsCellularAccess = !wifiOnly
                request.allowsExpensiveNetworkAccess = !wifiOnly
                let task = session.downloadTask(with: request)
                task.taskDescription = job.id
                if automatic { task.priority = URLSessionTask.lowPriority }
                tasks[job.id] = task; started[job.id] = .now
                task.resume(); notifyChanged()
            }
        } catch {
            // A cancelled insertion may already be on disk. Restore the live queue,
            // including any progress, removals or completions since the write began.
            publish(force: true)
            throw error
        }
        return job
    }
    func action(_ id: String, _ action: String) throws {
        guard let i = jobs.firstIndex(where: { $0.id == id }), ["pause", "resume", "retry", "cancel"].contains(action) else { throw failure("Загрузка не найдена") }
        guard jobs[i].accepts(action) else { return }
        if action == "pause" { tasks[id]?.suspend(); started[id] = nil }
        if action == "cancel" {
            restoring.remove(id)
            started[id] = nil
            tasks.removeValue(forKey: id)?.cancel()
        }
        if action == "resume" || action == "retry" {
            guard let task = tasks[id] else { throw failure("Откройте MORA и добавьте трек повторно — адрес загрузки нужно обновить") }
            task.resume()
        }
        jobs[i].apply(action)
        try save(); notifyChanged()
    }
    /// Retries a live background download task, or re-resolves a fresh signed URL if the task expired across restarts.
    func retryOrRefresh(_ id: String) async throws {
        guard !restoring.contains(id) else { throw failure("Системная очередь загрузок ещё восстанавливается") }
        if tasks[id] != nil {
            try action(id, "retry")
            return
        }
        guard let job = jobs.first(where: { $0.id == id }) else { throw failure("Загрузка не найдена") }
        guard job.accepts("retry") else { return }
        try await enqueue(trackId: job.trackId, album: job.album)
        if jobs.contains(where: { $0.id == id && $0.state != .cancelled }) {
            try? action(id, "cancel")
        }
    }
    func setWiFiOnly(_ enabled: Bool) {
        guard enabled != wifiOnly else { return }
        settingsRevision &+= 1
        UserDefaults.standard.set(enabled, forKey: "mora.downloads.wifiOnly")
        for (id, task) in Array(tasks) {
            guard var request = task.originalRequest else { continue }
            let earliest = task.earliestBeginDate
            task.cancel(); tasks.removeValue(forKey: id)
            request.allowsCellularAccess = !enabled; request.allowsExpensiveNetworkAccess = !enabled
            let replacement = session.downloadTask(with: request)
            replacement.priority = task.priority
            replacement.earliestBeginDate = earliest
            replacement.taskDescription = id; tasks[id] = replacement
            if jobs.first(where: { $0.id == id })?.state != .paused { replacement.resume() }
        }
        publish(force: true)
    }
    func applySettings(_ downloads: [String: Any]) {
        guard !downloads.isEmpty else { return }
        settingsRevision &+= 1
        if let enabled = downloads["autoLiked"] as? Bool {
            autoLiked = enabled
            UserDefaults.standard.set(enabled, forKey: "mora.downloads.autoLiked")
        }
        if let wifi = downloads["wifiOnly"] as? Bool { setWiFiOnly(wifi) }
        if let kw = (downloads["keepWave"] as? NSNumber)?.intValue {
            settingsLoadedAt = ProcessInfo.processInfo.systemUptime
            keepWave = max(0, min(50, kw))
            UserDefaults.standard.set(keepWave, forKey: "mora.downloads.keepWave")
        }
        if let kl = (downloads["keepLikes"] as? NSNumber)?.intValue {
            keepLikes = max(0, min(200, kl))
            UserDefaults.standard.set(keepLikes, forKey: "mora.downloads.keepLikes")
        }
        if let gb = (downloads["maxCacheGb"] as? NSNumber)?.doubleValue, gb.isFinite, gb >= 0.5 {
            limitBytes = Int64(min(32, gb) * 1024 * 1024 * 1024)
            UserDefaults.standard.set(limitBytes, forKey: "mora.downloads.limitBytes")
            evictOldestIfNeeded(protecting: currentPinnedSet(), reserveBytes: 0)
        }
    }
    func currentPinnedSet() -> Set<String> {
        var pinned = Set<String>()
        let qc = NativeQueueController.shared
        if let current = qc.currentEntry?.trackId { pinned.insert(current) }
        if keepWave > 0 {
            for entry in qc.entries.dropFirst(qc.index + 1).prefix(keepWave) {
                pinned.insert(entry.trackId)
            }
        }
        if let store = NativeShellStore.shared {
            if keepLikes > 0 {
                for track in store.liked.prefix(keepLikes) { pinned.insert(track.id) }
            }
            for track in store.library where track.pinned { pinned.insert(track.id) }
            pinned.formUnion(pinned.compactMap { store.byId[$0]?.binding })
        }
        return pinned
    }
    private func occupiedBytes(excluding id: String? = nil) -> Int64 {
        jobs.reduce(Int64(0)) { sum, job in
            guard job.id != id, job.state != .cancelled, job.state != .failed else { return sum }
            return sum + job.reservedBytes
        }
    }

    func evictOldestIfNeeded(protecting pinned: @autoclosure () -> Set<String>, reserveBytes: Int64 = 0,
                             replacing id: String? = nil, limit: Int64 = .max) {
        let victims = NativeDownloadJob.evictionPlan(jobs, occupied: occupiedBytes(excluding: id), budget: min(limit, cacheBudget),
                                                      reserve: reserveBytes, replacing: id, protecting: pinned)
        guard !victims.isEmpty, let root = Self.root else { return }
        var removed = Set<String>()
        for job in jobs where victims.contains(job.id) {
            let file = root.appendingPathComponent(job.id + ".media")
            do { try FileManager.default.removeItem(at: file) }
            catch let error as CocoaError where error.code == .fileNoSuchFile { /* already removed */ }
            catch { continue }
            readyFiles.removeValue(forKey: job.trackId)
            removed.insert(job.id)
        }
        guard !removed.isEmpty else { return }
        jobs.removeAll { removed.contains($0.id) }
        publish(force: true)
    }
    private var pendingSmartCache: [String]?
    func syncSmartCache(waveTrackIds: [String], likedTrackIds: [String]) async {
        let waveTargets = keepWave > 0 ? Array(waveTrackIds.prefix(keepWave)) : []
        let likeTargets = keepLikes > 0 ? Array(likedTrackIds.prefix(keepLikes)) : []
        var ordered: [String] = []
        var seen = Set<String>()
        for id in waveTargets + likeTargets where !id.isEmpty && seen.insert(id).inserted {
            ordered.append(id)
        }
        evictOldestIfNeeded(protecting: seen.union(currentPinnedSet()))
        // A burst of skips must not spin up a new smart-cache worker per song.
        if pendingSmartCache != nil { pendingSmartCache = ordered; return }
        pendingSmartCache = ordered
        defer { pendingSmartCache = nil }
        while let targets = pendingSmartCache, !targets.isEmpty, !Task.isCancelled, !wifiOnly || wifi {
            pendingSmartCache = []
            let candidates = targets.lazy.filter { [self] tid in
                let track = NativeShellStore.shared?.byId[tid]
                return track?.offline != true && needsDownload(track?.binding ?? tid)
            }
            _ = try? await enqueue(Array(candidates.prefix(16)), automatic: true)
        }
    }
    func remove(_ trackId: String) throws {
        guard let root = Self.root else { return }
        if pendingAdds.removeValue(forKey: trackId) != nil { insertions.queueChanged() }
        resolving[trackId] = nil
        for job in jobs where job.trackId == trackId {
            restoring.remove(job.id)
            started[job.id] = nil
            tasks.removeValue(forKey: job.id)?.cancel()
            let file = root.appendingPathComponent(job.id + ".media")
            if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
        }
        jobs.removeAll { $0.trackId == trackId }; readyFiles.removeValue(forKey: trackId); try save(); notifyChanged()
    }
    func remapTracks(_ mapping: [String: String]) {
        for id in mapping.keys { resolving[id] = nil; pendingAdds[id] = nil }
        for id in mapping.values { pendingAdds[id] = nil }
        for i in jobs.indices { jobs[i].trackId = mapping[jobs[i].trackId] ?? jobs[i].trackId }
        rebuildReadyFilesCache()
        publish(force: true)
    }
    func list() -> [String: Any] {
        let rows = jobs.map { job -> [String: Any] in
            var row: [String: Any] = ["id": job.id, "key": "native:" + job.trackId, "trackId": job.trackId, "title": job.title, "artist": job.artist, "album": job.album,
                "duration": job.duration, "state": job.state.rawValue, "progress": job.progress, "bytes": job.receivedBytes, "totalBytes": job.expectedBytes]
            row["error"] = job.error.map { $0 as Any } ?? NSNull()
            if let start = started[job.id], let eta = job.eta(elapsed: Date().timeIntervalSince(start)) { row["eta"] = eta }
            return row
        }
        return ["jobs": rows, "wifiOnly": wifiOnly, "cacheBytes": jobs.filter { $0.state == .done }.reduce(Int64(0)) { $0 + $1.receivedBytes }]
    }
    private func failure(_ message: String) -> NSError { NSError(domain: "MORADownload", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
    private func save() throws {
        insertions.queueChanged()
        let payload = try encodedQueueData()
        guard let root = Self.root else { throw failure("Общая папка MORA недоступна") }
        let file = root.appendingPathComponent("queue.json")
        try io.sync {
            try payload.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }
    private func snapshotJobsForDisk() -> [NativeDownloadJob] {
        var savedJobs = jobs
        #if DEBUG
        // A diagnostic row must not survive a real background callback saving the queue.
        if let id = visualFixtureId { savedJobs.removeAll { $0.id == id } }
        #endif
        return savedJobs
    }
    private func encodedQueueData() throws -> Data {
        try JSONEncoder().encode(snapshotJobsForDisk())
    }
    private func notifyChanged() {
        lastSave = .now
        NotificationCenter.default.post(name: Self.changed, object: nil)
    }
    private func publish(force: Bool = false) {
        guard force || Date().timeIntervalSince(lastSave) >= 0.5 else { return }
        insertions.queueChanged()
        if let root = Self.root {
            let file = root.appendingPathComponent("queue.json")
            let snapshot = snapshotJobsForDisk()
            io.async {
                do {
                    let data = try JSONEncoder().encode(snapshot)
                    try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                } catch {
                    DispatchQueue.main.async {
                        NativeShellStore.shared?.show("Не удалось сохранить очередь: \(error.localizedDescription)")
                    }
                }
            }
        }
        notifyChanged()
    }
    nonisolated func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        DispatchQueue.main.async {
            guard let id = downloadTask.taskDescription, let i = self.index(for: downloadTask),
                  self.jobs[i].receiving, totalBytesWritten >= 0 else { return }
            if let http = downloadTask.response as? HTTPURLResponse, !(200...299).contains(http.statusCode) { return }
            if totalBytesExpectedToWrite > NativeDownloadJob.maximumBytes || totalBytesWritten > NativeDownloadJob.maximumBytes {
                self.tasks.removeValue(forKey: id)?.cancel()
                self.started[id] = nil
                self.jobs[i].finish(.failure(NativeDownloadJob.ReceiptError.size))
                self.publish(force: true)
                return
            }
            if self.started[id] == nil { self.started[id] = .now }
            let prevBytes = self.jobs[i].receivedBytes
            let sizeChanged = totalBytesExpectedToWrite > 0 && self.jobs[i].expectedBytes != totalBytesExpectedToWrite
            self.jobs[i].receivedBytes = totalBytesWritten
            if totalBytesExpectedToWrite > 0 { self.jobs[i].expectedBytes = totalBytesExpectedToWrite }
            self.jobs[i].state = .downloading
            self.jobs[i].error = nil
            let expected = max(1, self.jobs[i].expectedBytes)
            let deltaFraction = Double(totalBytesWritten - prevBytes) / Double(expected)
            guard sizeChanged || totalBytesWritten == expected || deltaFraction >= 0.02 || Date().timeIntervalSince(self.lastSave) >= 0.5 else { return }
            if self.occupiedBytes() > self.cacheBudget {
                self.jobs[i].finish(.failure(self.failure("Превышен лимит кэша")))
                self.tasks.removeValue(forKey: id)?.cancel()
                self.started[id] = nil
                self.publish(force: true)
                return
            }
            self.publish()
        }
    }
    nonisolated func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        let staged = Result { () throws -> URL in
            guard let root = Self.root else { throw NativeDownloadsState.Failure(message: "Общая папка MORA недоступна") }
            let file = root.appendingPathComponent(UUID().uuidString + ".partial")
            try FileManager.default.moveItem(at: location, to: file)
            return file
        }
        DispatchQueue.main.async {
            let temporaryFile = try? staged.get()
            defer { if let temporaryFile { try? FileManager.default.removeItem(at: temporaryFile) } }
            guard let id = downloadTask.taskDescription, let index = self.index(for: downloadTask),
                  self.jobs[index].canRestore else { return }
            let job = self.jobs[index]
            // A completed task must not shadow a retry, even when its
            // didCompleteWithError callback arrives after the replacement.
            self.tasks[id] = nil
            self.started[id] = nil
            do {
                let file = try staged.get()
                guard let response = downloadTask.response as? HTTPURLResponse else {
                    throw self.failure("Не удалось проверить ответ сервиса")
                }
                if !(200...299).contains(response.statusCode) {
                    if self.scheduleRetry(downloadTask, index: index, error: nil) { return }
                    throw self.failure(Self.httpError(response.statusCode))
                }
                let bytes = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                try NativeDownloadJob.validateReceipt(status: response.statusCode, bytes: Int64(bytes),
                                                      length: response.value(forHTTPHeaderField: "Content-Length"),
                                                      range: response.value(forHTTPHeaderField: "Content-Range"),
                                                      mediaType: response.value(forHTTPHeaderField: "Content-Type"),
                                                      encoding: response.value(forHTTPHeaderField: "Content-Encoding"))
                guard Int64(bytes) <= self.cacheBudget else { throw self.failure("Превышен лимит кэша") }
                self.evictOldestIfNeeded(protecting: self.currentPinnedSet().union([job.trackId]),
                                         reserveBytes: Int64(bytes), replacing: id)
                guard Int64(bytes) + self.occupiedBytes(excluding: id) <= self.cacheBudget else { throw self.failure("Превышен лимит кэша") }
                guard let i = self.jobs.firstIndex(where: { $0.id == id }) else { return }
                let destination = file.deletingLastPathComponent().appendingPathComponent(id + ".media")
                try FileManager.default.setAttributes(NativePreparationFiles.attributes, ofItemAtPath: file.path)
                try FileManager.default.moveItem(at: file, to: destination)
                let previous = self.jobs[i]
                self.jobs[i].finish(.success(Int64(bytes)))
                do { try self.save() } catch {
                    self.jobs[i] = previous
                    try? FileManager.default.removeItem(at: destination)
                    throw error
                }
                self.readyFiles[previous.trackId] = destination
                self.notifyChanged()
            } catch {
                guard let i = self.jobs.firstIndex(where: { $0.id == id }) else { return }
                self.jobs[i].finish(.failure(error))
                self.publish(force: true)
            }
        }
    }
    private func scheduleRetry(_ task: URLSessionTask, index: Int, error: Error?) -> Bool {
        let response = task.response as? HTTPURLResponse
        guard jobs[index].receiving, let request = task.originalRequest, (request.httpMethod ?? "GET") == "GET",
              let delay = NativeDownloadJob.retryInterval(attempts: jobs[index].attempts, status: response?.statusCode, error: error,
                                                         retryAfter: NativeHTTPRetryAfter.seconds(response?.value(forHTTPHeaderField: "Retry-After"))) else {
            return false
        }
        let id = jobs[index].id
        let retry = session.downloadTask(with: request)
        retry.priority = task.priority
        retry.taskDescription = id
        retry.earliestBeginDate = Date().addingTimeInterval(delay)
        tasks[id] = retry
        jobs[index].attempts += 1
        jobs[index].receivedBytes = 0
        jobs[index].state = .queued
        if response?.statusCode == 429 { jobs[index].error = "Сервис ограничил загрузки. Повторим позже" }
        else if let status = response?.statusCode, status >= 500 { jobs[index].error = "Сервис недоступен. Повторим автоматически" }
        else { jobs[index].error = "Нет связи. Повторим автоматически" }
        retry.resume()
        publish(force: true)
        return true
    }

    private static func httpError(_ status: Int) -> String {
        switch status {
        case 401, 403, 404, 410: return "Ссылка недоступна. Нажмите «Повторить», чтобы обновить её"
        case 429: return "Сервис ограничил загрузки. Попробуйте позже"
        case 500...599: return "Сервис временно недоступен. Попробуйте позже"
        default: return "Сервис отклонил загрузку"
        }
    }
    private static func friendlyDownloadError(_ error: Error) -> String {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain {
            switch ns.code {
            case NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate,
                 NSURLErrorServerCertificateHasUnknownRoot, NSURLErrorServerCertificateNotYetValid:
                return "Не удалось проверить защищённое соединение"
            case NSURLErrorNotConnectedToInternet: return "Нет подключения к интернету"
            case NSURLErrorTimedOut: return "Превышено время ожидания загрузки"
            case NSURLErrorNetworkConnectionLost, NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed, NSURLErrorCannotConnectToHost:
                return "Потеряно соединение при загрузке"
            default: break
            }
        }
        if ns.domain == NSCocoaErrorDomain && ns.code == NSFileWriteOutOfSpaceError { return "Недостаточно места на устройстве" }
        return "Не удалось скачать трек. Повторите попытку"
    }
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        DispatchQueue.main.async {
            guard let id = task.taskDescription, let i = self.index(for: task) else { return }
            self.tasks[id] = nil
            self.started[id] = nil
            if self.jobs[i].state == .paused {
                self.jobs[i].finish(.failure(self.failure("Загрузка прервана. Нажмите «Повторить»")))
                self.publish(force: true)
                return
            }
            guard self.jobs[i].receiving else { return }
            if self.scheduleRetry(task, index: i, error: error) { return }
            let status = (task.response as? HTTPURLResponse)?.statusCode
            if let ns = error as NSError?, ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled {
                self.jobs[i].state = .cancelled
                self.jobs[i].error = nil
            } else {
                let message: String
                if let status, !(200...299).contains(status) { message = Self.httpError(status) }
                else if let error { message = Self.friendlyDownloadError(error) }
                else { message = "Не удалось сохранить файл загрузки" }
                self.jobs[i].finish(.failure(self.failure(message)))
            }
            self.publish(force: true)
        }
    }
    nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        DispatchQueue.main.async {
            let handler = self.completion
            self.completion = nil
            // Drain snapshots in the same order as the delegate events without
            // blocking the UI or taking a handler registered for a later batch.
            self.io.async { DispatchQueue.main.async { handler?() } }
        }
    }
}
