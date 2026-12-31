import Foundation

/// Stage 4: Native queue, wave refill, and playback orchestration in Swift using NativeServerApp
/// and NativeMixHost directly, without depending on the WebView audio controller.
@MainActor final class NativeQueueController {
    struct Entry: Equatable {
        let entryId: String
        let trackId: String
        var yandexId: String? = nil
        var yandexSessionId: String? = nil
        var yandexBatchId: String? = nil
        var yandexOwner = 0
    }
    struct Context: Equatable {
        let type: String
        let id: String?
        let label: String
    }

    struct RecentTrack: Equatable, Identifiable, Codable {
        var id: String { trackId }
        let trackId: String
        let title: String
        let artist: String
        let cover: String?
        let playedAt: Double
    }

    static let shared = NativeQueueController()

    private static let recentHistoryKey = "mora.recentPlayedTracks.v1"
    private static let yandexQueueKey = "mora.yandexWaveQueue.v1"
    private static let yandexSessionKey = "mora.yandexWaveSession.v1"
    private static let yandexBatchKey = "mora.yandexWaveBatch.v1"
    private static let waveTimeout: TimeInterval = 4
    private var downloadsQueue: Bool { context.type == "library" && context.id == "downloads" }
    private var downloadsOnly: Bool { downloadsQueue || waveOfflineOnly || waveFallbackActive || (NativeShellStore.shared?.offline ?? waveOffline) }

    #if DEBUG
    var waveFixture: ((String, [String: Any]) async throws -> [String: Any]?)?
    #endif

    // The embedded server aborts cancelled requests. A live NWPath alone says
    // nothing about the rotor, manifest or provider actually responding.
    private func waveRequest(_ path: String, _ body: [String: Any], timeout: TimeInterval = 4) async throws -> [String: Any] {
        let send: @MainActor () async throws -> [String: Any] = {
            #if DEBUG
            if let fixture = self.waveFixture, let result = try await fixture(path, body) { return result }
            #endif
            return try await NativeServerApp.request("POST", path, body: body, timeout: timeout)
        }
        guard path == "/api/providers/yandex/wave" || path == "/api/wave/next" else { return try await send() }
        return try await withThrowingTaskGroup(of: [String: Any].self) { group in
            group.addTask { try await send() }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            guard let result = try await group.next() else { throw CancellationError() }
            return result
        }
    }

    private static func manifestTimedOut(_ error: Error) -> Bool {
        (error as? NativeServer.RequestFailure)?.timedOut == true || (error as? URLError)?.code == .timedOut
    }

    private func sources(_ batch: [Entry], previous: String, localOnly: Bool, verified: [String]? = nil,
                         urgent: Bool = false, wave: Bool? = nil) async throws -> [String: Any] {
        let native = verified ?? downloadedIds(for: batch.map(\.trackId))
        let available = Set(native)
        let store = NativeShellStore.shared
        let offline = localOnly || batch.allSatisfy { available.contains($0.trackId) || store?.byId[$0.trackId]?.offline == true }
        // Queue IDs identify the song. The attached file belongs to the chosen
        // recording, which may change while the manifest is being assembled.
        let recordings = Dictionary(batch.map { ($0.trackId, recordingID($0.trackId)) },
                                    uniquingKeysWith: { first, _ in first })
        var files = native.compactMap { recordings[$0] }
        // The audible download may have no library row, even when the new tail is online.
        if !available.contains(previous), store?.byId[previous] == nil,
           NativeDownloadManager.shared.localFile(previous) != nil { files.append(previous) }
        let body: [String: Any] = [
            "entries": batch.enumerated().map { file, entry in
                ["entryId": entry.entryId, "trackId": entry.trackId, "file": file] as [String: Any]
            },
            "previousId": previous, "nativeFiles": files, "offlineOnly": offline
        ]
        var manifest: [String: Any]
        do {
            manifest = try await waveRequest("/api/mobile/native-sources", body,
                                             timeout: offline || urgent ? 0.75 : (wave ?? isWave) ? 2 : 30)
        } catch {
            guard !native.isEmpty, !Task.isCancelled, !NativeShellStore.isCancelled(error) else { throw error }
            // A failed manifest says nothing about PCM already held by the host.
            // Do not synthesize a local tail that would displace the prepared head.
            if !offline, let head = batch.first, !available.contains(head.trackId),
               hasPreparedSuccessor() || (isWave && Self.manifestTimedOut(error)) { throw error }
            manifest = [:]
        }
        try Task.checkCancellation()
        // A stale row cannot substitute a different recording or start a network load offline.
        let rows = manifest["items"] as? [[String: Any]] ?? []
        let byEntry = Dictionary(rows.compactMap { row in (row["entryId"] as? String).map { ($0, row) } },
                                 uniquingKeysWith: { first, _ in first })
        manifest["items"] = batch.compactMap { entry -> [String: Any]? in
            guard let recording = recordings[entry.trackId], recording == recordingID(entry.trackId) else { return nil }
            if let row = byEntry[entry.entryId], row["trackId"] as? String == entry.trackId,
               (row["recordingId"] as? String ?? recording) == recording,
               let source = row["source"] as? [String: Any], let kind = source["kind"] as? String,
               kind != "unavailable", (!offline && !available.contains(entry.trackId) || kind == "upload"),
               kind != "upload" || (source["trackId"] as? String ?? entry.trackId) == recording {
                return row
            }
            guard available.contains(entry.trackId),
                  let job = NativeDownloadManager.shared.jobs.first(where: { $0.trackId == recording && $0.state == .done }) else { return nil }
            let metadata = store?.byId[entry.trackId]
            return ["trackId": entry.trackId, "entryId": entry.entryId, "title": metadata?.title ?? job.title,
                    "artist": metadata?.artist ?? job.artist, "duration": job.duration, "mixingAllowed": false,
                    "source": ["kind": "upload", "trackId": recording]]
        }
        return manifest
    }

    /// The mini player also needs metadata before a restored file has been opened.
    func downloadedTrack(_ id: String) -> NativeTrack? {
        let manager = NativeDownloadManager.shared
        guard let job = manager.jobs.first(where: { $0.trackId == id && $0.state == .done }),
              manager.localFile(id) != nil else { return nil }
        return NativeTrack(["id": id, "title": job.title, "artist": job.artist, "album": job.album,
                            "duration": job.duration, "offline": true])
    }

    private var queueSnapshot = NativePreparationTicket()
    private(set) var entriesRevision: UInt = 0
    private(set) var entries: [Entry] = [] {
        didSet {
            entriesRevision &+= 1
            invalidateQueueSnapshot()
        }
    }
    private var originalOrder: [String]?
    private(set) var index: Int = 0
    private(set) var context = Context(type: "library", id: nil, label: "Медиатека")
    private(set) var shuffle = false
    private(set) var repeatMode = "off" { didSet { invalidateQueueSnapshot() } } // off | all | one
    private(set) var automixEnabled = true
    private(set) var waveSource: String? // own | yandex | online | nil
    private var pendingStation: (source: String, original: String?, restore: () -> Void)?
    private(set) var waveLoading = false {
        didSet { if !waveLoading { pendingStation = nil } }
    }
    private(set) var waveError: String?
    private(set) var recentHistory: [RecentTrack] = []

    private var sessionId: String?
    private var revision = 0
    private var startingRevision: Int?
    private var selectionValidity: NativePreparationTicket?
    private var selectionEntryId: String?
    private var leavingWave = false
    private var hostIndex = 0
    private var waveOffline = false
    private var waveOfflineOnly = false
    private var refillFailure: NativeServer.RequestFailure?
    private(set) var waveRequestId = 0 {
        didSet {
            // The superseded caller will skip its defer once the request ID
            // changes. Roll back its tentative station *before* the next caller
            // snapshots it. A host that already advanced owns the new state.
            if let pendingStation {
                if pendingStation.original == currentEntry?.entryId { pendingStation.restore() }
                waveLoading = false
            }
            if let refillFailure, waveError == refillFailure.message { waveError = nil }
            refillFailure = nil
            cancelCatalogLookup()
            cancelDownloadSettings()
            cancelSelection()
            retuneTask?.cancel()
            retuneTask = nil
            cancelSkip()
            waveRecoveryTask?.cancel()
            waveRecoveryTask = nil
            stalledWaveTask?.task.cancel()
            stalledWaveTask = nil
            fallbackTask?.cancel()
            fallbackTask = nil
            invalidateQueueSnapshot()
        }
    }
    private var recoveryBoundary: String?
    // The playing download can outlive a successful replacement of the upcoming queue.
    var upcomingLabel: String {
        guard let source = waveSource, recoveryBoundary != nil || waveFallbackActive else { return context.label }
        return waveContext(for: source, offlineFallback: waveFallbackActive).label
    }
    private enum FallbackReason: String {
        case path, mediaStall = "media_stall", preparation = "preparation_timeout"
        case empty = "empty_window", rotor, unavailable
    }
    private struct FallbackAttempt {
        let id = String(UUID().uuidString.prefix(12))
        let reason: FallbackReason
        let mediaProgress: Bool?
        let previousEntry: String?
        var confirmed = false
    }
    private var fallbackAttempt: FallbackAttempt?
    private var retriedPreparationEntry: String?

    private func beginFallback(_ reason: FallbackReason, mediaProgress: Bool? = nil) {
        waveFallbackActive = true
        fallbackAttempt = waveOfflineOnly ? nil : FallbackAttempt(reason: reason, mediaProgress: mediaProgress,
                                                                 previousEntry: currentEntry?.entryId)
    }

    /// A provider refusal, rate limit or empty recommendation is not a path
    /// failure. A real media stall, a lost transport or an offline path still
    /// permits the downloaded queue. A local JS deadline cannot evict live PCM.
    private func preservePlayback(after error: Error) -> Bool {
        if NativeShellStore.isCancelled(error) { return true }
        if let failure = error as? NativeServer.RequestFailure {
            if failure.status == 401 || failure.status == 403 || failure.status == 429 { return true }
            if NativeShellStore.shared?.offline ?? waveOffline { return false }
            if failure.providerCode == "offline" || failure.providerCode == "connection" { return false }
            if failure.timedOut || failure.providerCode == "timeout" { return ownsHostEntry }
            return failure.status != nil
        }
        let ns = error as NSError
        return ns.domain == "NativeWave" && ns.code == 1
    }

    private func beginFallback(after error: Error) {
        if let stall = error as? NativeMediaStall { beginFallback(.mediaStall, mediaProgress: stall.mediaProgress) }
        else if let timeout = error as? NativePreparationTimeout { beginFallback(.preparation, mediaProgress: timeout.mediaProgress) }
        else if (error as? NativeServer.RequestFailure)?.timedOut == true { beginFallback(.preparation) }
        else { beginFallback(.rotor) }
    }

    /// The host has actually selected a downloaded song. Never log an uncommitted attempt.
    private func confirmFallback(_ state: [String: Any]) {
        guard waveFallbackActive, let attempt = fallbackAttempt, !attempt.confirmed,
              let entry = currentEntry, entry.entryId != attempt.previousEntry, state["playing"] as? Bool == true,
              state["entryId"] as? String == entry.entryId else { return }
        fallbackAttempt?.confirmed = true
        let ready = max(0, (state["count"] as? Int ?? 0) - (state["index"] as? Int ?? 0) - 1)
        var fields: [String: Any] = ["id": attempt.id, "reason": attempt.reason.rawValue, "ready": ready,
                                     "remaining": max(0, entries.count - index - 1)]
        if let progress = attempt.mediaProgress { fields["mediaProgress"] = progress }
        MoraPlaybackJournal.record("native.wave.fallback", fields)
        if let source = waveSource { context = waveContext(for: source, offlineFallback: true) }
        let notice: String
        switch attempt.reason {
        case .path: notice = "Сеть недоступна. Играют скачанные треки"
        case .mediaStall: notice = "Аудио не загружается. Играют скачанные треки"
        case .preparation: notice = "Подготовка задерживается. Играют скачанные треки"
        case .rotor, .unavailable, .empty: notice = "Продолжение пока недоступно. Играют скачанные треки"
        }
        NativeShellStore.shared?.show(notice)
        onStateChange?()
    }
    private var waveFallbackActive = false
    private var nextWaveAttemptAt: TimeInterval = 0
    private var activePlayRecord: Task<Int?, Never>?
    private var activePlayEntry: Entry?
    private var activePlaySerial: UInt64?
    private var yandexAccountRevision = 0
    private var yandexLinked = false
    private var yandexSessionId: String?
    private var yandexBatchId: String?
    private var yandexWaveNeedsFresh = false
    private var yandexStationSeed: String?
    struct WaveBasis: Equatable, Codable {
        let title: String
        let seed: String?
        let track: Bool
        let source: String
        let contextID: String?
    }
    private static let basisKey = "mora.wave.activeBasis.v1"
    private var retuneTask: Task<Void, Never>?
    var waveBasis: WaveBasis? {
        guard let source = waveSource, let name = artistStationName, !name.isEmpty else { return nil }
        let track = yandexStationSeed?.hasPrefix("track:") == true || (source == "own" && context.id != name)
        return WaveBasis(title: name, seed: yandexStationSeed, track: track, source: source, contextID: context.id)
    }

    /// Applying filters is an explicit selection. Keep the audible item and its queue until the new pick starts.
    func retuneWave(source: String, basis: WaveBasis?) {
        guard source == waveSource, !waveLoading, let current = currentEntry,
              basis == nil || basis?.source == source else { return }
        waveRequestId &+= 1
        artistStationName = basis?.title
        yandexStationSeed = basis?.seed
        if source == "yandex" {
            yandexSessionId = nil
            yandexBatchId = nil
            yandexQueueIds = []
            yandexWaveNeedsFresh = true
            nextWaveAttemptAt = 0
            UserDefaults.standard.removeObject(forKey: Self.yandexSessionKey)
            UserDefaults.standard.removeObject(forKey: Self.yandexBatchKey)
        }
        if let basis, basis.track && source == "own" {
            context = Context(type: "wave", id: basis.contextID, label: "Волна · " + basis.title)
        } else {
            context = waveContext(for: source, offlineFallback: waveFallbackActive)
        }
        waveError = nil
        saveQueueState()
        onStateChange?()
        let host = NativeMixHost.shared
        guard host.active, host.snapshot["entryId"] as? String == current.entryId else { return }
        let request = waveRequestId, validity = queueSnapshot
        retuneTask = Task { @MainActor in
            defer {
                if request == waveRequestId {
                    retuneTask = nil
                    scheduleWaveRecovery()
                }
            }
            let offline = waveOfflineOnly || (NativeShellStore.shared?.offline ?? waveOffline)
            let exclude: Set<String> = [current.trackId]
            do {
                let picks: [Entry]
                var rotor: [String: Any]?
                if source == "yandex" {
                    guard !offline else { return }
                    var body = yandexStartBody(basis?.seed)
                    if current.yandexOwner == yandexAccountRevision, let id = current.yandexId { body["queue"] = [id] }
                    let response = try await waveRequest("/api/providers/yandex/wave", body)
                    try Task.checkCancellation()
                    rotor = response
                    picks = await collectYandexWaveEntries(from: response, limit: 4, excluding: exclude)
                } else if source == "online", !offline {
                    picks = try await fetchOnlineRadioEntries(count: 3, excluding: exclude, seedArtist: basis?.title, retuning: true)
                } else {
                    let seed = basis?.track == true ? basis?.contextID : nil
                    let response = try await waveRequest("/api/wave/next", [
                        "count": 4, "offline": offline, "currentId": seed ?? current.trackId, "exclude": Array(exclude)
                    ])
                    let rows = response["picks"] as? [[String: Any]] ?? []
                    picks = rows.compactMap { row in
                        guard let id = row["id"] as? String, !exclude.contains(id), !offline || isDownloaded(id) else { return nil }
                        return Entry(entryId: UUID().uuidString, trackId: id)
                    }
                }
                guard !validity.cancelled, currentEntry == current, host.snapshot["entryId"] as? String == current.entryId else { return }
                guard !picks.isEmpty else { throw URLError(.resourceUnavailable) }
                try await startAt(index + 1, paused: host.snapshot["playing"] as? Bool != true,
                                  retunedWave: picks, validity: validity, rotor: rotor)
            } catch {
                guard !validity.cancelled, currentEntry == current, !NativeShellStore.isCancelled(error) else { return }
                refreshUpcomingTransitions()
                NativeShellStore.shared?.show("Настройки сохранены. Пока не удалось подобрать другой трек.")
            }
        }
    }

    private var artistStationName: String?
    private var yandexQueueIds: [String] = []
    private var toppingUpWave: Int?
    private var syncTask: Task<Void, Never>?
    private var windowContinuation: (job: String, offset: Int)?
    private(set) var restoredPosition: Double = 0
    private var didRestoreQueue = false
    private var restoringQueue = false
    private var recordingRevision = 0
    private var lastFailedJob: String?
    private var downloadSettingsTask: Task<[String: Any]?, Never>?
    private var rescuedEndedEntryId: String?
    private var waveRecoveryTask: Task<Void, Never>?
    private var stalledWaveTask: (interrupted: Bool, task: Task<Void, Never>)?

    var onStateChange: (() -> Void)?

    private init() {
        if let data = UserDefaults.standard.data(forKey: Self.recentHistoryKey),
           let decoded = try? JSONDecoder().decode([RecentTrack].self, from: data) {
            recentHistory = Array(decoded.prefix(6))
        }
        yandexQueueIds = Array((UserDefaults.standard.stringArray(forKey: Self.yandexQueueKey) ?? []).suffix(60))
        yandexSessionId = UserDefaults.standard.string(forKey: Self.yandexSessionKey)
        yandexBatchId = UserDefaults.standard.string(forKey: Self.yandexBatchKey)
        // The rotor can advance even after the renderer exhausts its prepared window.
        NativeMixHost.shared.canRemoteNext = { [weak self] entryId in
            guard let self, self.currentEntry?.entryId == entryId else { return false }
            return self.handlesWaveNext && (self.repeatsWaveTrack || self.entries.indices.contains(self.index + 1) || self.canRetryWave)
        }
        NativeMixHost.shared.onRemoteNext = { [weak self] in
            guard let self, self.handlesNext else { return false }
            try? await self.command("nexttrack")
            return true
        }
        NativeMixHost.shared.canRemotePrevious = { [weak self] entryId in
            guard let self else { return nil }
            let at = self.currentEntry?.entryId == entryId ? self.index : self.entries.firstIndex { $0.entryId == entryId }
            return at.map { self.adjacentIndex(from: $0, forward: false) != nil || self.previousRecent(before: $0) != nil }
        }
        NativeMixHost.shared.onRemotePrevious = { [weak self] in
            guard let self, self.ownsHostEntry else { return false }
            try? await self.command("previoustrack")
            return true
        }
        NativeMixHost.shared.onRemoteRetry = { [weak self] in
            do { try await self?.command("play") }
            catch { if !NativeShellStore.isCancelled(error) { NativeShellStore.shared?.show(error.localizedDescription) } }
        }
    }

    var currentEntry: Entry? { entries.indices.contains(index) ? entries[index] : nil }
    var isWave: Bool { waveSource != nil || ["wave", "yandex-wave", "online-radio"].contains(context.type) }
    var handlesWaveNext: Bool { repeatsWaveTrack || waveSource == "yandex" }
    var handlesNext: Bool { handlesWaveNext || (repeatMode != "one" && ownsHostEntry) }
    private var ownsHostEntry: Bool {
        guard let entry = currentEntry else { return false }
        return NativeMixHost.shared.snapshot["entryId"] as? String == entry.entryId
    }
    var repeatsWaveTrack: Bool { isWave && (repeatMode == "one" || (repeatMode == "all" && entries.count == 1)) }

    private var canRetryWave: Bool {
        !waveOfflineOnly && !(NativeShellStore.shared?.offline ?? waveOffline)
            && ProcessInfo.processInfo.systemUptime >= nextWaveAttemptAt
    }

    private func deferWaveRetry() {
        nextWaveAttemptAt = ProcessInfo.processInfo.systemUptime + 12
    }

    private func scheduleWaveRecovery() {
        // Repeated host snapshots must not keep pushing the same retry into the future.
        guard waveRecoveryTask == nil, refillFailure?.status != 401, refillFailure?.status != 403 else { return }
        let host = NativeMixHost.shared
        guard waveSource != nil, waveFallbackActive, !waveOfflineOnly, !waveLoading,
              !(NativeShellStore.shared?.offline ?? waveOffline),
              host.snapshot["canContinueWave"] as? Bool == true else { return }
        let request = waveRequestId
        let delay = max(1, nextWaveAttemptAt - ProcessInfo.processInfo.systemUptime)
        waveRecoveryTask = Task { @MainActor in
            do { try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) } catch { return }
            guard request == waveRequestId else { return }
            self.waveRecoveryTask = nil
            await self.topUpWaveIfNeeded(force: true)
        }
    }

    func recentPreviousTracks(limit: Int = 5) -> [RecentTrack] {
        let currentTrackId = currentEntry?.trackId
        return Array(recentHistory.filter { $0.trackId != currentTrackId }.prefix(max(0, limit)))
    }

    func playRecentTrack(_ trackId: String) async throws {
        guard !trackId.isEmpty else { return }
        let entry = Entry(entryId: UUID().uuidString, trackId: trackId)
        if entries.isEmpty {
            try await playEntries([entry], at: 0, context: Context(type: "history", id: nil, label: "Недавно играли"))
            return
        }
        waveRequestId &+= 1
        let insertAt = min(entries.count, max(0, index) + 1)
        var next = entries
        next.insert(entry, at: insertAt)
        var order = originalOrder
        if let current = currentEntry, let i = order?.firstIndex(of: current.entryId) {
            order?.insert(entry.entryId, at: i + 1)
        }
        let proposal = Replacement(entries: next, index: insertAt, context: context, order: order,
                                   shuffle: shuffle, keepWave: true)
        try await startAt(insertAt, paused: false, validity: queueSnapshot, replacement: proposal)
    }

    func play(trackIds: [String], at startIndex: Int, context: Context, startPaused: Bool = false, keepWave: Bool = false, startPosition: Double = 0) async throws {
        let queue = trackIds.map { Entry(entryId: UUID().uuidString, trackId: $0) }
        try await playEntries(queue, at: startIndex, context: context, startPaused: startPaused, keepWave: keepWave, startPosition: startPosition)
    }

    // Search, Home, albums and radio all resolve a provider ID before play().
    // The queue owns that interval too. A cancelled provider may still reply.
    private var catalogLookup: (id: UUID, yandex: Bool, retuning: Bool, cancel: () -> Void)?
    private var catalogTail: (anchor: String, yandex: Bool, task: Task<Void, Never>)?
    private var pendingRadioAnchor: String?

    private func cancelCatalogLookup() {
        catalogLookup?.cancel()
        catalogLookup = nil
    }

    private func cancelCatalogTail() {
        catalogTail?.task.cancel()
        if pendingRadioAnchor == catalogTail?.anchor { pendingRadioAnchor = nil }
        catalogTail = nil
    }

    func resolveCatalogSelection<Value>(yandex: Bool, retuning: Bool = false,
                                         prepare: @escaping @MainActor () async throws -> Value) async throws -> Value? {
        guard !Task.isCancelled else { return nil }
        // A background filter refresh cannot supersede an explicit tap.
        if retuning && (catalogLookup != nil || selectionValidity != nil || pendingSkip != nil || waveLoading) { return nil }
        if waveLoading || retuneTask != nil || selectionValidity != nil || pendingSkip != nil {
            waveRequestId &+= 1
            waveLoading = false
            onStateChange?()
        }
        cancelCatalogLookup()
        let id = UUID(), anchor = currentEntry?.entryId
        let control = NativeMixHost.shared.snapshot["controlRevision"] as? Int
        let lookup = Task { @MainActor in
            try Task.checkCancellation()
            return try await prepare()
        }
        catalogLookup = (id, yandex, retuning, { lookup.cancel() })
        defer { if catalogLookup?.id == id { catalogLookup = nil } }
        let result = await withTaskCancellationHandler(operation: { await lookup.result }, onCancel: { lookup.cancel() })
        guard !Task.isCancelled, catalogLookup?.id == id, currentEntry?.entryId == anchor,
              retuning || !pausedSince(control) else { return nil }
        return try result.get()
    }

    private func localCatalogSelection(_ row: [String: Any], provider: String) -> String? {
        guard row["playable"] as? Bool != false, let store = NativeShellStore.shared else { return nil }
        let external = (row["externalId"] ?? row["id"]) as? String ?? ""
        let indexed = external.isEmpty ? nil : store.librarySnapshot?.remoteIndex["\(provider):\(external)"]
        guard let id = indexed ?? (row["libraryTrackId"] as? String), !id.isEmpty,
              id.utf8.count <= 512, let track = store.byId[id] ?? downloadedTrack(id),
              track.binding == nil else { return nil }
        if let path = store.librarySnapshot?.offlinePaths[id], track.ok,
           NativeMediaLoader.sharedFile(path, root: NativeServerApp.root) != nil { return id }
        return NativeDownloadManager.shared.localFile(id) == nil ? nil : id
    }

    /// Resolve only the tapped row on the critical path. The following batches
    /// belong to that exact queue entry, even for a replay of the same song.
    func playCatalogQueue(_ ordered: [[String: Any]], defaultProvider: String, context: Context,
                          shuffle: Bool? = nil, replacing: Entry? = nil,
                          refresh: (@MainActor () async -> Void)? = nil,
                          prepare: @escaping @MainActor ([String: Any], String, Bool) async throws -> String) async throws {
        guard let first = ordered.first, replacing == nil || replacing == currentEntry else { return }
        func provider(_ row: [String: Any]) -> String {
            (row["audioProvider"] as? String) ?? (row["provider"] as? String) ?? defaultProvider
        }
        let source = provider(first)
        guard let firstId = try await resolveCatalogSelection(yandex: source == "yandex", retuning: replacing != nil, prepare: {
            if replacing == nil, let local = self.localCatalogSelection(first, provider: source) { return local }
            return try await prepare(first, source, true)
        }) else { return }
        var paused = false
        if let replacing {
            let host = NativeMixHost.shared
            guard currentEntry == replacing, firstId != replacing.trackId, host.active,
                  host.snapshot["entryId"] as? String == replacing.entryId else { return }
            paused = host.snapshot["playing"] as? Bool != true
        }
        let entry = Entry(entryId: UUID().uuidString, trackId: firstId)
        // Refill must not race the ordered radio results and interleave
        // recommendations with them before the first batch even arrives.
        if context.type == "online-radio", ordered.count > 1 { pendingRadioAnchor = entry.entryId }
        defer {
            if pendingRadioAnchor == entry.entryId && catalogTail?.anchor != entry.entryId { pendingRadioAnchor = nil }
        }
        try await playEntries([entry], at: 0, context: context, startPaused: paused,
                              requestedShuffle: shuffle, catalogTap: replacing == nil)
        guard currentEntry == entry, ordered.count > 1 else { return }
        let task = Task { @MainActor in
            @MainActor func ownsTail() -> Bool {
                !Task.isCancelled && self.catalogTail?.anchor == entry.entryId &&
                    self.context == context && self.entries.contains { $0.entryId == entry.entryId }
            }
            defer {
                if self.catalogTail?.anchor == entry.entryId {
                    self.catalogTail = nil
                    if self.pendingRadioAnchor == entry.entryId {
                        self.pendingRadioAnchor = nil
                        Task { @MainActor in await self.topUpWaveIfNeeded() }
                    }
                }
            }
            var remaining = ordered.dropFirst()
            var count = 2
            while !remaining.isEmpty, ownsTail() {
                var ids: [String] = []
                for item in remaining.prefix(count) {
                    guard ownsTail() else { return }
                    if let id = try? await prepare(item, provider(item), false) { ids.append(id) }
                }
                remaining = remaining.dropFirst(count)
                count = 4
                guard ownsTail() else { return }
                if ids.isEmpty { continue }
                await refresh?()
                guard ownsTail() else { return }
                try? await self.enqueue(trackIds: ids, next: false)
            }
        }
        catalogTail = (entry.entryId, ordered.dropFirst().contains { provider($0) == "yandex" }, task)
    }

    func reloadRecording(for trackId: String, playing: Bool) async throws {
        if currentEntry?.trackId == trackId {
            try await startAt(index, paused: !playing)
        } else if entries.dropFirst(index + 1).contains(where: { $0.trackId == trackId }) {
            refreshUpcomingRecordings()
        }
    }

    func refreshUpcomingRecordings() {
        recordingRevision &+= 1
        invalidateQueueSnapshot()
        refreshUpcomingTransitions()
    }

    /// A failed selection must leave Next and feedback attached to the music still playing.
    /// Call only if the caller still owns the request and its original entry.
    private func stationRollback(for chosen: String) -> () -> Void {
        let account = yandexAccountRevision
        let source = (waveSource, waveOfflineOnly, waveFallbackActive, waveOffline, nextWaveAttemptAt, recoveryBoundary, fallbackAttempt)
        let station = (artistStationName, yandexStationSeed, yandexSessionId, yandexBatchId, yandexQueueIds, yandexWaveNeedsFresh)
        let restore = { [weak self] in
            guard let self else { return }
            (self.waveSource, self.waveOfflineOnly, self.waveFallbackActive, self.waveOffline,
             self.nextWaveAttemptAt, self.recoveryBoundary, self.fallbackAttempt) = source
            (self.artistStationName, self.yandexStationSeed, self.yandexSessionId, self.yandexBatchId,
             self.yandexQueueIds, self.yandexWaveNeedsFresh) = station
            if account != self.yandexAccountRevision { self.forgetYandexCursor() }
        }
        pendingStation = (chosen, currentEntry?.entryId, restore)
        return restore
    }

    private func pausedSince(_ revision: Int?) -> Bool {
        guard let revision else { return false }
        let state = NativeMixHost.shared.snapshot
        return state["controlRevision"] as? Int != revision && state["playing"] as? Bool != true
    }

    /// An album tap can spend several seconds resolving the first item. Until the host
    /// accepts it, the visible queue, background save and any subsequent rollback
    /// must all refer to the last confirmed selection.
    private struct Replacement {
        let entries: [Entry]
        let index: Int
        let context: Context
        let order: [String]?
        let shuffle: Bool
        let keepWave: Bool
    }

    private static func source(for contextType: String) -> String? {
        switch contextType {
        case "yandex-wave": return "yandex"
        case "online-radio": return "online"
        case "wave": return "own"
        default: return nil
        }
    }

    private func commit(_ next: Replacement) {
        if let catalogTail, !next.entries.contains(where: { $0.entryId == catalogTail.anchor }) { cancelCatalogTail() }
        recoveryBoundary = nil
        if !next.keepWave {
            fallbackAttempt = nil
            waveSource = Self.source(for: next.context.type)
            waveOfflineOnly = false
            waveFallbackActive = false
            yandexSessionId = nil
            yandexBatchId = nil
            yandexStationSeed = nil
            artistStationName = nil
            yandexQueueIds = []
            waveError = nil
        }
        entries = next.entries
        index = next.index
        context = next.context
        originalOrder = next.order
        shuffle = next.shuffle
    }

    private func playEntries(_ items: [Entry], at startIndex: Int, context: Context, startPaused: Bool = false,
                             keepWave: Bool = false, startPosition: Double = 0, requestedShuffle: Bool? = nil,
                             rotor: [String: Any]? = nil, catalogTap: Bool = false) async throws {
        guard !items.isEmpty else { return }
        if !keepWave {
            waveRequestId &+= 1
            waveLoading = false
        }
        var queue = items
        var targetIndex = max(0, min(queue.count - 1, startIndex))
        var order: [String]?
        let shuffled = context.type != "handoff" && (requestedShuffle ?? shuffle)
        if shuffled && queue.count > 1 {
            let first = queue[targetIndex]
            var rest = queue.enumerated().filter { $0.offset != targetIndex }.map(\.element)
            rest.shuffle()
            order = queue.map(\.entryId)
            queue = [first] + rest
            targetIndex = 0
        }
        let next = Replacement(entries: queue, index: targetIndex, context: context,
                               order: order, shuffle: shuffled, keepWave: keepWave)
        let attempt = revision &+ 1
        let request = waveRequestId
        do {
            try await startAt(targetIndex, paused: startPaused, startPosition: max(0, startPosition), replacement: next, rotor: rotor, catalogTap: catalogTap)
        } catch {
            guard revision == attempt, waveRequestId == request else { return }
            if !keepWave {
                syncFromHost(NativeMixHost.shared.snapshot)
                refreshUpcomingTransitions()
                scheduleWaveRecovery()
            }
            onStateChange?()
            throw error
        }
    }

    func enqueue(trackIds: [String], next: Bool) async throws {
        guard !trackIds.isEmpty else { return }
        if entries.isEmpty {
            try await play(trackIds: trackIds, at: 0, context: Context(type: "queue", id: nil, label: "Очередь"))
            return
        }
        let added = trackIds.map { Entry(entryId: UUID().uuidString, trackId: $0) }
        if next {
            cancelSkip()
            let insertAt = min(entries.count, index + 1)
            entries.insert(contentsOf: added, at: insertAt)
            if let current = currentEntry, let anchor = originalOrder?.firstIndex(of: current.entryId) {
                originalOrder?.insert(contentsOf: added.map(\.entryId), at: anchor + 1)
            }
        } else {
            entries.append(contentsOf: added)
        }
        saveCurrentPosition()
        onStateChange?()
        scheduleSync(preservePendingSkip: !next)
    }

    func editQueue(action: String, entryId: String, after: String? = nil) async throws {
        guard let from = entries.firstIndex(where: { $0.entryId == entryId }) else {
            throw NSError(domain: "NativeQueue", code: 1, userInfo: [NSLocalizedDescriptionKey: "Трека уже нет в очереди"])
        }
        if action == "jump" { cancelCatalogLookup() }
        cancelSkip()
        switch action {
        case "remove", "dislike":
            if action == "dislike" {
                guard from > index, let store = NativeShellStore.shared else { return }
                let entry = entries[from]
                store.react(id: entry.trackId, value: -1, queueEntry: entry)
            }
            // A delayed jump follows its entry across reordering, never across removal.
            if selectionEntryId == entryId { cancelSelection() }
            if from == index {
                let nextIdx = from + 1 < entries.count ? from : (entries.count > 1 ? from - 1 : -1)
                entries.remove(at: from)
                if nextIdx >= 0, entries.indices.contains(nextIdx) {
                    index = nextIdx
                    try await startAt(index, paused: false)
                } else {
                    index = 0
                    stopPlayback()
                }
            } else {
                entries.remove(at: from)
                if from < index { index = max(0, index - 1) }
                saveCurrentPosition()
                onStateChange?()
                scheduleSync()
            }
        case "jump":
            // startAt commits the index by entryId only when the host accepts the selection.
            try await startAt(from, paused: false)
        case "next":
            let target = min(entries.count - 1, index + 1)
            if from > target {
                let item = entries.remove(at: from)
                entries.insert(item, at: target)
                if let current = currentEntry { moveOriginal(entryId, after: current.entryId) }
                saveCurrentPosition()
                onStateChange?()
                scheduleSync()
            }
        case "move":
            guard let after, let afterIdx = entries.firstIndex(where: { $0.entryId == after }) else {
                throw NSError(domain: "NativeQueue", code: 2, userInfo: [NSLocalizedDescriptionKey: "Очередь изменилась, попробуйте ещё раз"])
            }
            if afterIdx != from {
                let item = entries.remove(at: from)
                let insertAt = from < afterIdx ? afterIdx : afterIdx + 1
                entries.insert(item, at: min(entries.count, insertAt))
                if from == index { index = min(entries.count - 1, insertAt) }
                else if from < index && insertAt >= index { index = max(0, index - 1) }
                else if from > index && insertAt <= index { index = min(entries.count - 1, index + 1) }
                moveOriginal(entryId, after: after)
                saveCurrentPosition()
                onStateChange?()
                scheduleSync()
            }
        default:
            throw NSError(domain: "NativeQueue", code: 3, userInfo: [NSLocalizedDescriptionKey: "Неизвестное действие с очередью"])
        }
    }

    // A burst has one destination. Appending recommendations must not invalidate it.
    private var pendingSkip: (target: Int, validity: NativePreparationTicket, task: Task<Void, Error>)?

    private func cancelSelection() {
        guard let selectionValidity else { return }
        selectionValidity.cancel()
        self.selectionValidity = nil
        selectionEntryId = nil
        leavingWave = false
        startingRevision = nil
        NativeMixHost.shared.cancelWaitingSkip()
    }

    private func cancelSkip() {
        guard let pendingSkip else { return }
        pendingSkip.validity.cancel()
        pendingSkip.task.cancel()
        NativeMixHost.shared.cancelWaitingSkip()
        self.pendingSkip = nil
        startingRevision = nil
    }

    private func adjacentIndex(from at: Int, forward: Bool) -> Int? {
        let cached = NativeMixHost.shared.snapshot[forward ? "nextEntryId" : "previousEntryId"] as? String
        var target = at
        for _ in 1..<entries.count {
            target += forward ? 1 : -1
            if !entries.indices.contains(target) {
                guard repeatMode == "all" else { break }
                target = forward ? 0 : entries.count - 1
            }
            let entry = entries[target]
            if entry.entryId == cached || !downloadsOnly || isDownloaded(entry.trackId) { return target }
        }
        return nil
    }

    // At the start, the most recent song is often the one we just backed out of.
    private func previousRecent(before at: Int) -> RecentTrack? {
        guard at == 0, repeatMode == "off" else { return nil }
        return recentPreviousTracks().first { track in
            !entries.contains { $0.trackId == track.trackId } && (!downloadsOnly || isDownloaded(track.trackId))
        }
    }

    private func goBack(from anchor: String, to target: Int, validity: NativePreparationTicket) async throws {
        let host = NativeMixHost.shared, state = host.snapshot
        guard startingRevision == nil, state["entryId"] as? String == anchor else { return }
        // After a cold selection the retained PCM may actually be the *next* song.
        // Use it only for the exact occurrence in the logical (possibly shuffled) queue.
        let retained = entries.indices.contains(target) && entries[target].entryId == state["previousEntryId"] as? String
        if target == index || (retained && (state["position"] as? Double ?? 0) <= 3) {
            let result = try await hostReply { host.command("previoustrack", source: "native", validity: validity, completion: $0) }
            syncFromHost(result)
            return
        }
        let paused = state["playing"] as? Bool != true
        if target >= 0 {
            try await startAt(target, paused: paused, validity: validity)
        } else if let previous = previousRecent(before: index) {
            let entry = Entry(entryId: UUID().uuidString, trackId: previous.trackId)
            entries.insert(entry, at: 0)
            index = 1
            defer {
                if entries.first == entry, currentEntry?.entryId == anchor {
                    entries.removeFirst()
                    index = 0
                }
            }
            try await startAt(0, paused: paused, validity: validity)
        }
    }

    private func skip(_ action: String) async throws {
        if retuneTask != nil {
            waveRequestId &+= 1
            startingRevision = nil
        }
        let host = NativeMixHost.shared
        let request = waveRequestId
        let controlAtTap = host.snapshot["controlRevision"] as? Int
        let overlapping = pendingSkip != nil
        let base = pendingSkip?.target ?? index
        let restart = !overlapping && action == "previoustrack" && (host.snapshot["position"] as? Double ?? 0) > 3
        let target: Int
        if restart {
            target = index
        } else if action == "previoustrack" {
            if base >= entries.count { target = base - 1 }
            else if base >= 0, let previous = adjacentIndex(from: base, forward: false) { target = previous }
            else if base == 0, index == 0, previousRecent(before: base) != nil { target = -1 }
            else { return }
        } else if base < 0 {
            cancelSkip()
            return
        } else if handlesWaveNext {
            // Bound speculative rotor requests if the connection is much slower than the taps.
            target = min(base + 1, entries.count - 1 + NativeMixTimeline.maxPendingSkips)
        } else {
            guard let next = adjacentIndex(from: base, forward: true) else { return }
            target = next
        }
        cancelSkip()
        let validity = NativePreparationTicket()
        let task = Task<Void, Error> { @MainActor [self] in
            // A single tap takes the immediate path. Only settle an overlapping burst.
            if overlapping { try await Task.sleep(nanoseconds: 80_000_000) }
            guard !validity.cancelled, !pausedSince(controlAtTap), let anchor = currentEntry?.entryId else { return }
            if target == index && !restart { return }
            if action == "previoustrack", target < entries.count {
                try await goBack(from: anchor, to: target, validity: validity)
                return
            }
            if !handlesWaveNext, !overlapping, entries.indices.contains(target),
               host.snapshot["nextEntryId"] as? String == entries[target].entryId {
                let result = try await hostReply { host.command("nexttrack", source: "native", validity: validity, completion: $0) }
                syncFromHost(result)
                return
            }
            while target >= entries.count {
                let count = entries.count
                if toppingUpWave == request {
                    while toppingUpWave == request { try await Task.sleep(nanoseconds: 30_000_000) }
                } else if fallbackTask == nil {
                    // A later tap still needs this same rotor page.
                    await Task { @MainActor in
                        if !validity.cancelled { await topUpWaveIfNeeded(force: true) }
                    }.value
                }
                if !validity.cancelled, let fallbackTask { await fallbackTask.value }
                guard !validity.cancelled, !pausedSince(controlAtTap), currentEntry?.entryId == anchor else { return }
                if entries.count <= count { break }
            }
            let destination = min(target, entries.count - 1)
            guard destination != index, entries.indices.contains(destination) else {
                if let refillFailure, request == waveRequestId { throw refillFailure }
                throw NSError(domain: "NativeWave", code: 3, userInfo: [NSLocalizedDescriptionKey:
                    "Нет следующего трека Яндекса. Повторите попытку."])
            }
            let state = host.snapshot
            let target = entries[destination].entryId
            let rev = revision
            let control = state["controlRevision"] as? Int
            let paused = state["playing"] as? Bool != true && state["ended"] as? Bool != true
            var attempt = rev
            do {
                if startingRevision == nil, state["playing"] as? Bool == true, state["entryId"] as? String == anchor {
                    let ready = try await hostReply {
                        NativeMixHost.shared.skipPrepared(from: anchor, to: target, validity: validity, completion: $0)
                    }
                    guard !validity.cancelled, request == waveRequestId, rev == revision, currentEntry?.entryId == anchor,
                          entries.indices.contains(destination), entries[destination].entryId == target else { return }
                    if ready["entryId"] as? String == target {
                        syncFromHost(ready)
                        return
                    }
                    guard NativeMixTimeline.currentHostUpdate(state, latest: NativeMixHost.shared.snapshot) else { return }
                }
                attempt &+= 1
                try await startAt(destination, paused: paused, validity: validity)
            } catch {
                let stall = error as? NativeMediaStall
                let timeout = error as? NativePreparationTimeout
                guard stall != nil || timeout != nil || NativeMediaHTTP.Failure.isConnectionLoss(error) ||
                    (error as? NativeServer.RequestFailure)?.timedOut == true else { throw error }
                // A manual cold skip can be the first real media request. Only
                // its still-current, unpaused owner may consume this fallback.
                guard !Task.isCancelled, !validity.cancelled, request == waveRequestId, revision == attempt,
                      NativeMixTimeline.currentHostUpdate(state, latest: host.snapshot),
                      currentEntry?.entryId == anchor, !pausedSince(control) else { return }
                guard isWave, !paused, !waveOfflineOnly, !waveFallbackActive else { throw error }
                if hasPreparedSuccessor() {
                    let ready = try await hostReply { NativeMixHost.shared.skipPrepared(from: anchor, to: target, validity: validity, completion: $0) }
                    guard !validity.cancelled, request == waveRequestId, revision == attempt, currentEntry?.entryId == anchor else { return }
                    guard ready["entryId"] as? String == target else { throw error }
                    syncFromHost(ready)
                    return
                }
                switchToDownloads(stall != nil ? .mediaStall : .preparation,
                                  mediaProgress: stall?.mediaProgress ?? timeout?.mediaProgress, skip: validity)
                if let fallbackTask { await fallbackTask.value }
                guard !Task.isCancelled, !validity.cancelled, request == waveRequestId, revision == attempt,
                      NativeMixTimeline.currentHostUpdate(state, latest: host.snapshot),
                      currentEntry?.entryId == anchor, !pausedSince(control) else { return }
                guard waveFallbackActive, entries.indices.contains(index + 1) else { throw error }
                try await startAt(index + 1, paused: false, validity: validity)
            }
        }
        pendingSkip = (target, validity, task)
        defer { if pendingSkip?.validity === validity { pendingSkip = nil } }
        do { try await task.value }
        catch { if !validity.cancelled { throw error } }
    }

    func command(_ action: String, seekTime: Double? = nil, expectedEntry: String? = nil) async throws {
        let host = NativeMixHost.shared
        let snapshot = host.snapshot
        let seeking = action == "seek" || action == "seekto"
        if seeking {
            guard let seekTime, seekTime.isFinite else { throw CancellationError() }
            if let expectedEntry {
                guard !expectedEntry.isEmpty, expectedEntry == currentEntry?.entryId,
                      !host.active || snapshot["entryId"] as? String == expectedEntry else { throw CancellationError() }
            }
        }
        let wantsToPlay = action == "play" || (action == "toggle" && snapshot["playing"] as? Bool != true)
        if action == "nexttrack" || action == "previoustrack" || seeking ||
            (catalogLookup?.retuning != true && (action == "pause" || (action == "toggle" && !wantsToPlay))) {
            cancelCatalogLookup()
        }
        if wantsToPlay, !host.active || snapshot["failed"] as? Bool == true || snapshot["preparing"] as? Bool == true {
            if startingRevision == nil, entries.indices.contains(index) {
                if snapshot["failed"] as? Bool == true, snapshot["entryId"] as? String == currentEntry?.entryId,
                   let position = snapshot["position"] as? Double, position.isFinite, position >= 0 {
                    restoredPosition = position
                }
                try await resumeQueuedPlayback()
            }
            return
        }
        if action == "toggle" {
            if host.active {
                let playing = host.snapshot["playing"] as? Bool == true
                if playing { saveCurrentPosition() }
                _ = try await hostReply { host.command(playing ? "pause" : "play", source: "native", completion: $0) }
            }
            return
        }
        guard host.active else {
            if seeking, let seekTime {
                restoredPosition = max(0, seekTime)
                saveQueueState(position: restoredPosition)
                onStateChange?()
            }
            return
        }
        if (action == "previoustrack" && ownsHostEntry) || (action == "nexttrack" && handlesNext) {
            try await skip(action)
            return
        }
        if action == "pause" { saveCurrentPosition() }
        let reply = try await hostReply {
            host.command(seeking ? "seekto" : action, time: seekTime, source: "native",
                         expectedEntry: seeking ? expectedEntry : nil, completion: $0)
        }
        if seeking, let entry = reply["entryId"] as? String, entry == currentEntry?.entryId,
           let position = reply["position"] as? Double, position.isFinite {
            // A growing asset can clamp the target to the PCM decoded so far.
            saveQueueState(position: max(0, position))
        }
    }

    private func resumeQueuedPlayback() async throws {
        guard let entry = currentEntry else { return }
        let request = waveRequestId
        let offline = NativeShellStore.shared?.offline ?? waveOffline
        if !isWave || !offline || isDownloaded(entry.trackId) {
            do {
                try await startAt(index, paused: false, startPosition: restoredPosition)
                return
            } catch {
                guard isWave, !waveOfflineOnly, !preservePlayback(after: error) else { throw error }
                guard request == waveRequestId, currentEntry?.entryId == entry.entryId else { return }
            }
        }
        let picks = await fetchOfflineWaveTrackIds(count: 4, excluding: [entry.trackId])
        guard request == waveRequestId, currentEntry?.entryId == entry.entryId else { return }
        guard !picks.isEmpty else {
            throw NSError(domain: "NativeWave", code: 2, userInfo: [NSLocalizedDescriptionKey: "Нет доступных скачанных треков для офлайн-волны"])
        }
        beginFallback(offline ? .path : .unavailable)
        deferWaveRetry()
        try await playWaveDownloads(picks)
        scheduleWaveRecovery()
    }

    private func playWaveDownloads(_ picks: [String]) async throws {
        let request = waveRequestId
        let candidates = picks.map { Entry(entryId: UUID().uuidString, trackId: $0) }
        let context = waveContext(for: waveSource ?? "yandex", offlineFallback: true)
        for offset in candidates.indices {
            guard request == waveRequestId else { return }
            do {
                try await playEntries(candidates, at: offset, context: context, keepWave: true)
                return
            } catch {
                if NativeShellStore.isCancelled(error) || offset + 1 == candidates.count { throw error }
            }
        }
    }

    func setAutomixStyle(_ style: String) async throws {
        guard ["auto", "smooth", "tight", "off"].contains(style) else {
            throw NSError(domain: "NativeQueue", code: 6, userInfo: [NSLocalizedDescriptionKey: "Неизвестный стиль AutoMix"])
        }
        try await saveMixMode(enabled: style != "off", style: style == "off" ? nil : style)
    }

    func saveMixMode(enabled: Bool, style: String? = nil) async throws {
        // Only patch these keys. A simultaneous settings edit must retain its duration and profile.
        var patch: [String: Any] = ["enabled": enabled]
        if let style { patch["style"] = style }
        if !enabled { patch["crossfadeEnabled"] = true }
        _ = try await NativeServerApp.request("PUT", "/api/settings", body: ["automix": patch])
        automixEnabled = enabled
        NotificationCenter.default.post(name: Notification.Name("MoraMixModeChanged"), object: enabled)
        // The live renderer accepts EQ and volume, but transitions are compiled into the queue.
        refreshUpcomingTransitions()
        onStateChange?()
    }

    func restoreSavedQueueIfNeeded() async {
        guard !didRestoreQueue, !restoringQueue, entries.isEmpty, !NativeMixHost.shared.active else { return }
        restoringQueue = true
        defer { restoringQueue = false }
        let revision = self.revision
        guard let saved = try? await NativeServerApp.request("GET", "/api/queue?native=1", body: nil),
              entries.isEmpty, !NativeMixHost.shared.active, self.revision == revision else { return }
        didRestoreQueue = true
        guard let rawItems = saved["items"] as? [[String: Any]], !rawItems.isEmpty else { return }

        let byId = NativeShellStore.shared?.byId ?? [:]
        let manager = NativeDownloadManager.shared
        let completed = Set(manager.jobs.lazy.filter { $0.state == .done }.map(\.trackId))
        let rawIndex = (saved["index"] as? NSNumber)?.intValue ?? 0
        var restored: [Entry] = []
        var mappedIndex = 0
        var restoredActiveTrack = false
        for (offset, item) in rawItems.enumerated() {
            guard let tid = item["trackId"] as? String, !tid.isEmpty,
                  byId[tid] != nil || (completed.contains(tid) && manager.localFile(tid) != nil) else { continue }
            if offset <= rawIndex { mappedIndex = restored.count }
            if offset == rawIndex { restoredActiveTrack = true }
            let eid = (item["entryId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? UUID().uuidString
            restored.append(Entry(entryId: eid, trackId: tid))
        }
        guard !restored.isEmpty else { return }

        let ctxRaw = saved["context"] as? [String: Any]
        let ctxType = ctxRaw?["type"] as? String ?? "library"
        let ctxId = ctxRaw?["id"] as? String
        let ctxLabel = ctxRaw?["label"] as? String ?? "Медиатека"
        let restoredPos = max(0.0, (saved["position"] as? NSNumber)?.doubleValue ?? 0)

        entries = restored
        index = max(0, min(restored.count - 1, mappedIndex))
        context = Context(type: ctxType, id: ctxId, label: ctxLabel)
        shuffle = saved["shuffle"] as? Bool == true
        if shuffle {
            originalOrder = NativeMixTimeline.restoredOrder(saved["unshuffledEntryIds"] as? [String] ?? [], available: entries.map(\.entryId))
        }
        if let rep = saved["repeat"] as? String, ["off", "all", "one"].contains(rep) {
            repeatMode = rep
        }
        restoredPosition = restoredActiveTrack ? restoredPos : 0
        waveOfflineOnly = saved["waveOfflineOnly"] as? Bool == true
        waveSource = Self.source(for: ctxType)
        if let source = waveSource, let id = ctxId, id != source {
            if let raw = UserDefaults.standard.data(forKey: Self.basisKey),
               let basis = try? JSONDecoder().decode(WaveBasis.self, from: raw),
               basis.source == source, basis.contextID == id {
                artistStationName = basis.title
                yandexStationSeed = basis.seed
            } else if ctxLabel.contains(id) {
                artistStationName = id
            }
        }
        waveFallbackActive = isWave && (ctxLabel.hasSuffix("(офлайн)") || ctxLabel.hasSuffix("· Офлайн"))
        onStateChange?()
    }

    func saveCurrentPosition() {
        guard !entries.isEmpty else { return }
        let pos: Double
        if NativeMixHost.shared.active {
            pos = max(0.0, (NativeMixHost.shared.snapshot["position"] as? NSNumber)?.doubleValue ?? 0)
        } else {
            pos = max(0.0, restoredPosition)
        }
        saveQueueState(position: pos)
    }

    private func moveOriginal(_ entryId: String, after: String) {
        guard let originalOrder else { return }
        var order = NativeMixTimeline.restoredOrder(originalOrder, available: entries.map(\.entryId))
        order.removeAll { $0 == entryId }
        guard let anchor = order.firstIndex(of: after) else { return }
        order.insert(entryId, at: anchor + 1)
        self.originalOrder = order
    }

    func setMode(_ mode: String) async throws {
        switch mode {
        case "shuffle":
            cancelSkip()
            shuffle.toggle()
            if shuffle, entries.count > 1, let cur = currentEntry {
                originalOrder = entries.map(\.entryId)
                var rest = entries.filter { $0.entryId != cur.entryId }
                rest.shuffle()
                entries = [cur] + rest
                index = 0
            } else if !shuffle {
                if let originalOrder, let cur = currentEntry {
                    let byEntry = Dictionary(entries.map { ($0.entryId, $0) }, uniquingKeysWith: { first, _ in first })
                    entries = NativeMixTimeline.restoredOrder(originalOrder, available: entries.map(\.entryId)).compactMap { byEntry[$0] }
                    index = entries.firstIndex(where: { $0.entryId == cur.entryId }) ?? 0
                }
                self.originalOrder = nil
            }
            saveCurrentPosition()
            onStateChange?()
            scheduleSync()
        case "repeat":
            cancelSkip()
            repeatMode = repeatMode == "off" ? "all" : repeatMode == "all" ? "one" : "off"
            saveCurrentPosition()
            onStateChange?()
            scheduleSync()
        case "automix":
            let settings = try await NativeServerApp.request("GET", "/api/settings", body: nil)
            let automix = settings["automix"] as? [String: Any]
            try await saveMixMode(enabled: !(automix?["enabled"] as? Bool ?? true))
        default:
            throw NSError(domain: "NativeQueue", code: 4, userInfo: [NSLocalizedDescriptionKey: "Неизвестный режим воспроизведения"])
        }
    }

    func startYandexTrackWave(_ externalId: String?, title: String) async throws {
        let parts = externalId?.split(separator: ":", omittingEmptySubsequences: false) ?? []
        guard NativeShellStore.shared?.offline != true, let base = parts.first, parts.count <= 2,
              parts.allSatisfy({ (1...24).contains($0.utf8.count) && $0.utf8.allSatisfy { (48...57).contains($0) } }) else {
            throw NSError(domain: "NativeWave", code: 4, userInfo: [NSLocalizedDescriptionKey: "Для волны нужен доступ к треку Яндекса"])
        }
        try await startWave(source: "yandex", offline: false, trackSeed: "track:\(base)", trackTitle: title)
    }

    func startTrackWave(_ id: String, title: String) async throws {
        guard let store = NativeShellStore.shared, currentEntry?.trackId == id else { return }
        if store.byId[id]?.provider == "yandex" || currentEntry?.yandexId != nil {
            let key = store.librarySnapshot?.remoteIndex.first { $0.value == id && $0.key.hasPrefix("yandex:") }?.key
            let external = currentEntry?.yandexId ?? key.map { String($0.dropFirst(7)) }
            try await startYandexTrackWave(external, title: title)
            return
        }
        waveRequestId &+= 1
        let request = waveRequestId
        waveLoading = true
        waveError = nil
        defer {
            if request == waveRequestId { waveLoading = false; onStateChange?() }
        }
        let control = NativeMixHost.shared.snapshot["controlRevision"] as? Int
        let response = try await NativeServerApp.request("POST", "/api/wave/next",
            body: ["currentId": id, "exclude": [id], "count": 6, "offline": store.offline])
        guard request == waveRequestId, !pausedSince(control), currentEntry?.trackId == id else { return }
        let picks = (response["picks"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String }.filter { $0 != id }
        guard !picks.isEmpty else {
            throw NSError(domain: "NativeWave", code: 5, userInfo: [NSLocalizedDescriptionKey: "В медиатеке нет похожих треков"])
        }
        let restoreStation = stationRollback(for: "own")
        let oldEntry = currentEntry?.entryId
        defer { if request == waveRequestId, oldEntry == currentEntry?.entryId { restoreStation() } }
        waveSource = "own"
        waveFallbackActive = false
        waveOfflineOnly = false
        waveOffline = store.offline
        artistStationName = title
        yandexStationSeed = nil
        try await play(trackIds: picks, at: 0, context: Context(type: "wave", id: id, label: "Волна · \(title)"), keepWave: true)
    }

    /// Do not send the former user's rotor cursor or feedback under a new
    /// credential. The audio host owns its current file, position and prepared
    /// successors independently of these account-specific values.
    func yandexAccountChanged(linked: Bool) {
        if catalogLookup?.yandex == true { cancelCatalogLookup() }
        if catalogTail?.yandex == true { cancelCatalogTail() }
        let loadingYandex = pendingStation?.source == "yandex"
        if loadingYandex || (waveSource == "yandex" && !leavingWave && pendingStation == nil) {
            waveRequestId &+= 1
            waveLoading = false
            waveError = nil
        }
        yandexAccountRevision &+= 1
        yandexLinked = linked
        let activeYandex = context.type == "yandex-wave"
        forgetYandexCursor()
        let defaults = UserDefaults.standard
        for key in [Self.yandexSessionKey, Self.yandexBatchKey, Self.yandexQueueKey] {
            defaults.removeObject(forKey: key)
        }
        if activeYandex {
            saveCurrentPosition()
            onStateChange?()
            scheduleWaveRecovery()
        }
    }

    private func forgetYandexCursor() {
        yandexSessionId = nil
        yandexBatchId = nil
        yandexQueueIds = []
        yandexWaveNeedsFresh = true
        guard waveSource == "yandex" else { return }
        nextWaveAttemptAt = 0
        yandexStationSeed = nil
        artistStationName = nil
        waveError = nil
        if yandexLinked {
            context = waveContext(for: "yandex", offlineFallback: waveFallbackActive)
        } else {
            waveSource = nil
            waveOfflineOnly = false
            waveFallbackActive = false
            recoveryBoundary = nil
            fallbackAttempt = nil
            context = Context(type: "queue", id: nil, label: "Очередь")
        }
    }

    private func yandexStartBody(_ trackSeed: String?) -> [String: Any] {
        var startBody: [String: Any] = [
            "count": 4,
            "queue": Array(yandexQueueIds.suffix(40)),
            "fresh": yandexWaveNeedsFresh,
        ]
        if let trackSeed {
            startBody["seed"] = trackSeed
            startBody["fresh"] = true
            startBody["queue"] = [String]()
        } else if yandexStationSeed != nil {
            startBody["fresh"] = true
        } else if !yandexWaveNeedsFresh, let yandexSessionId, !yandexSessionId.isEmpty {
            startBody["session"] = yandexSessionId
            if let yandexBatchId, !yandexBatchId.isEmpty { startBody["batchId"] = yandexBatchId }
        }
        return startBody
    }

    private func rememberYandexStart(_ waveEntries: [Entry], response: [String: Any]) {
        yandexWaveNeedsFresh = false
        yandexSessionId = response["sessionId"] as? String ?? response["session"] as? String ?? waveEntries.first?.yandexSessionId
        yandexBatchId = response["batchId"] as? String
        if let sid = yandexSessionId, !sid.isEmpty {
            sendYandexFeedback(sessionId: sid, batchId: nil, event: ["type": "radioStarted", "from": yandexFeedbackFrom])
        }
        if yandexStationSeed == nil {
            UserDefaults.standard.set(yandexSessionId, forKey: Self.yandexSessionKey)
            UserDefaults.standard.set(yandexBatchId, forKey: Self.yandexBatchKey)
        }
        rememberYandexEntries(waveEntries)
    }

    func previewYandexStart() async -> String? {
        guard !waveLoading, waveSource != "yandex" else { return nil }
        var body = yandexStartBody(nil)
        body["warmOnly"] = true
        let request = waveRequestId
        let result = try? await NativeServerApp.request("POST", "/api/providers/yandex/wave", body: body, timeout: 4)
        guard !Task.isCancelled, request == waveRequestId else { return nil }
        return (result?["items"] as? [[String: Any]])?.first?["yandexId"] as? String
    }

    private func startYandexWave(seed trackSeed: String?, title trackTitle: String?, request reqId: Int,
                                 control: Int?) async throws {
        func userPaused() -> Bool { pausedSince(control) }
        do {
            let startBody = yandexStartBody(trackSeed)
            let res = try await waveRequest("/api/providers/yandex/wave", startBody)
            guard reqId == waveRequestId, !Task.isCancelled, !userPaused() else { return }
            let waveEntries = await collectYandexWaveEntries(from: res, limit: 4, excluding: [], session: startBody["session"] as? String)
            guard reqId == waveRequestId, !Task.isCancelled, !userPaused() else { return }
            guard !waveEntries.isEmpty else {
                throw NSError(domain: "NativeWave", code: 1, userInfo: [NSLocalizedDescriptionKey: "Яндекс Музыка не вернула треки"])
            }
            yandexStationSeed = trackSeed
            artistStationName = trackTitle
            waveSource = "yandex"
            waveOfflineOnly = false
            waveFallbackActive = false
            waveOffline = false
            try await playEntries(waveEntries, at: 0, context: waveContext(for: "yandex", offlineFallback: false),
                                  keepWave: true, rotor: res)
        } catch {
            guard reqId == waveRequestId, !Task.isCancelled, !userPaused(), !NativeShellStore.isCancelled(error) else { return }
            if preservePlayback(after: error) {
                waveError = error.localizedDescription
                throw error
            }
            let fallback = await fetchOfflineWaveTrackIds(count: 4, source: "yandex")
            guard reqId == waveRequestId, !Task.isCancelled, !userPaused() else { return }
            if !fallback.isEmpty {
                yandexStationSeed = trackSeed
                artistStationName = trackTitle
                yandexWaveNeedsFresh = true
                waveSource = "yandex"
                waveOfflineOnly = false
                beginFallback(after: error)
                deferWaveRetry()
                waveOffline = NativeShellStore.shared?.offline ?? true
                try await playWaveDownloads(fallback)
                return
            }
            waveError = error.localizedDescription
            throw error
        }
    }

    func startWave(source: String, offline: Bool, offlineOnly: Bool = false, trackSeed: String? = nil, trackTitle: String? = nil) async throws {
        let chosen = (source == "yandex" || source == "online") ? source : "own"
        let useOffline = offlineOnly || offline
        cancelCatalogLookup()
        if !waveLoading, waveError == nil, trackSeed == nil, waveSource == chosen, artistStationName == nil, waveOfflineOnly == offlineOnly, (NativeMixHost.shared.active || !entries.isEmpty) {
            if offlineOnly {
                if NativeMixHost.shared.snapshot["playing"] as? Bool != true { try await command("play") }
            } else { try await command("toggle") }
            return
        }
        waveRequestId &+= 1
        let reqId = waveRequestId
        let oldEntry = currentEntry?.entryId
        let restoreStation = stationRollback(for: chosen)
        let previousError = waveError
        let previousControl = NativeMixHost.shared.snapshot["controlRevision"] as? Int
        func userPaused() -> Bool { pausedSince(previousControl) }
        nextWaveAttemptAt = 0
        waveLoading = true
        waveError = nil
        onStateChange?()
        defer {
            if reqId == waveRequestId {
                if currentEntry?.entryId == oldEntry {
                    restoreStation()
                    if userPaused() { waveError = previousError }
                    refreshUpcomingTransitions()
                }
                waveLoading = false
                onStateChange?()
                if isWave, !waveOfflineOnly, !waveFallbackActive, NativeShellStore.shared?.offline == true {
                    switchToDownloads(.path)
                } else {
                    scheduleWaveRecovery()
                }
            }
        }

        if chosen != "yandex" {
            yandexStationSeed = nil
            artistStationName = nil
        }
        if useOffline {
            let picks = await fetchOfflineWaveTrackIds(count: 4, source: chosen)
            guard reqId == waveRequestId, !userPaused() else { return }
            guard !picks.isEmpty else {
                waveError = "Нет скачанных треков для офлайн-волны"
                throw NSError(domain: "NativeWave", code: 2, userInfo: [NSLocalizedDescriptionKey: waveError!])
            }
            waveSource = chosen
            waveOfflineOnly = offlineOnly
            beginFallback(.path)
            yandexStationSeed = trackSeed
            artistStationName = trackTitle
            waveOffline = true
            if chosen == "yandex" { try await playWaveDownloads(picks) }
            else { try await play(trackIds: picks, at: 0, context: waveContext(for: chosen, offlineFallback: true), keepWave: true) }
            return
        }

        if chosen == "yandex" {
            try await startYandexWave(seed: trackSeed, title: trackTitle, request: reqId, control: previousControl)
            return
        }

        if chosen == "online" {
            do {
                let radioEntries = try await fetchOnlineRadioEntries(count: 3, excluding: [])
                guard reqId == waveRequestId, !userPaused() else { return }
                waveSource = "online"
                waveOfflineOnly = false
                waveFallbackActive = false
                waveOffline = false
                try await playEntries(radioEntries, at: 0, context: waveContext(for: "online", offlineFallback: false), keepWave: true)
                return
            } catch {
                guard reqId == waveRequestId, !userPaused(), !NativeShellStore.isCancelled(error) else { return }
                let fallback = await fetchOfflineWaveTrackIds(count: 4, source: chosen)
                guard reqId == waveRequestId, !userPaused() else { return }
                if !fallback.isEmpty {
                    waveSource = "online"
                    waveOfflineOnly = false
                    deferWaveRetry()
                    beginFallback(after: error)
                    waveOffline = NativeShellStore.shared?.offline ?? true
                    try await play(trackIds: fallback, at: 0, context: waveContext(for: "online", offlineFallback: true), keepWave: true)
                    return
                }
                waveSource = nil
                waveFallbackActive = false
                waveError = error.localizedDescription
                throw error
            }
        }

        do {
            let res = try await waveRequest("/api/wave/next", ["count": 4, "offline": false])
            guard reqId == waveRequestId, !userPaused() else { return }
            let picks = (res["picks"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String }
            guard !picks.isEmpty else {
                waveSource = nil
                waveFallbackActive = false
                waveError = "Добавьте треки в медиатеку, чтобы запустить волну"
                throw NSError(domain: "NativeWave", code: 2, userInfo: [NSLocalizedDescriptionKey: waveError!])
            }
            waveSource = "own"
            waveOfflineOnly = false
            waveFallbackActive = false
            waveOffline = false
            try await play(trackIds: picks, at: 0, context: waveContext(for: "own", offlineFallback: false), keepWave: true)
        } catch {
            guard reqId == waveRequestId, !userPaused(), !NativeShellStore.isCancelled(error) else { return }
            let local = await fetchOfflineWaveTrackIds(count: 4, source: chosen)
            guard reqId == waveRequestId, !userPaused() else { return }
            if !local.isEmpty {
                waveSource = chosen
                waveOfflineOnly = false
                beginFallback(after: error)
                waveOffline = offline
                waveError = nil
                deferWaveRetry()
                try await playWaveDownloads(local)
                return
            }
            waveSource = nil
            waveFallbackActive = false
            waveError = error.localizedDescription
            throw error
        }
    }

    func handleNetworkChange(offline: Bool) {
        let changed = offline != waveOffline
        waveOffline = offline
        if offline { cancelDownloadSettings() }
        if changed, !isWave, startingRevision == nil, NativeMixHost.shared.active {
            scheduleSync(preservePendingSkip: true)
        }
        guard changed, !leavingWave, !waveOfflineOnly, !waveLoading, isWave, NativeMixHost.shared.active, waveSource != nil else { return }
        waveRequestId &+= 1
        let state = NativeMixHost.shared.snapshot
        if state["streamInterrupted"] as? Bool == true {
            monitorWaveStall(state)
            return
        }
        if offline {
            if !waveFallbackActive { switchToDownloads(.path) }
            else { scheduleSync(preservePendingSkip: true) }
        } else if waveFallbackActive {
            nextWaveAttemptAt = ProcessInfo.processInfo.systemUptime + 2
            scheduleWaveRecovery()
        } else {
            nextWaveAttemptAt = 0
            refreshUpcomingTransitions()
        }
    }

    private func hasPreparedSuccessor() -> Bool {
        let state = NativeMixHost.shared.snapshot
        guard state["failed"] as? Bool != true, state["entryId"] as? String == currentEntry?.entryId,
              entries.indices.contains(index + 1) else { return false }
        return state["nextEntryId"] as? String == entries[index + 1].entryId
    }

    private var fallbackTask: Task<Void, Never>?
    private func switchToDownloads(_ reason: FallbackReason, mediaProgress: Bool? = nil,
                                   skip: NativePreparationTicket? = nil, whileStalled: (() -> Bool)? = nil) {
        guard let source = waveSource, !waveFallbackActive, !waveOfflineOnly,
              !waveLoading, fallbackTask == nil, !hasPreparedSuccessor() else { return }
        let request = waveRequestId
        let anchor = currentEntry?.entryId
        let validity = queueSnapshot
        let attempt = revision
        let state = NativeMixHost.shared.snapshot
        let control = state["controlRevision"] as? Int
        fallbackTask = Task { @MainActor in
            defer { if waveRequestId == request { fallbackTask = nil } }
            let picks = await fetchOfflineWaveTrackIds(count: 4, excluding: Set(entries.prefix(index + 1).map(\.trackId)))
            if let skip, skip.cancelled || !NativeMixTimeline.currentHostUpdate(state, latest: NativeMixHost.shared.snapshot) { return }
            guard waveRequestId == request, source == waveSource, anchor == currentEntry?.entryId,
                  revision == attempt, !pausedSince(control), !validity.cancelled, !Task.isCancelled, !hasPreparedSuccessor(),
                  !waveFallbackActive, startingRevision == nil, whileStalled?() != false else { return }
            guard !picks.isEmpty else {
                if entries.count <= index + 1 {
                    deferWaveRetry()
                    waveError = "Слабая связь и нет доступных загрузок"
                    onStateChange?()
                }
                return
            }
            // The station did not change. Replacing entries invalidates the old preparation
            // ticket while the user's in-flight Next remains associated with this station.
            recoveryBoundary = nil
            beginFallback(reason, mediaProgress: mediaProgress)
            deferWaveRetry()
            entries = Array(entries.prefix(index + 1)) + picks.map { Entry(entryId: UUID().uuidString, trackId: $0) }
            originalOrder = nil
            waveError = nil
            saveCurrentPosition()
            onStateChange?()
            if whileStalled == nil { scheduleSync(preservePendingSkip: true) }
            scheduleWaveRecovery()
        }
    }

    // A connected path can still deliver too little audio. The renderer then runs
    // out of decoded frames in the middle of a song, without ever reaching EOF.
    private func monitorWaveStall(_ event: [String: Any]) {
        let host = NativeMixHost.shared
        let interrupted = event["streamInterrupted"] as? Bool == true
        let atEnd = event["waitingForPreparation"] as? Bool == true
        func blocked(_ state: [String: Any]) -> Bool {
            if interrupted { return state["failed"] as? Bool == true && state["streamInterrupted"] as? Bool == true }
            guard state["canContinueWave"] as? Bool == true else { return false }
            if atEnd { return state["waitingForPreparation"] as? Bool == true }
            return state["playing"] as? Bool == true && state["streamStarved"] as? Bool == true
        }
        guard isWave, !waveLoading, !waveOfflineOnly, let anchor = currentEntry?.entryId, event["entryId"] as? String == anchor,
              blocked(event), blocked(host.snapshot) else {
            stalledWaveTask?.task.cancel()
            stalledWaveTask = nil
            return
        }
        if let stalledWaveTask {
            guard interrupted && !stalledWaveTask.interrupted else { return }
            stalledWaveTask.task.cancel()
        }
        let request = waveRequestId
        let rev = revision
        let task = Task { @MainActor in
            // Retry an ongoing stall after an unsuccessful manual selection. Terminal
            // failures are reported only once, even when the player polls the same state.
            defer { if !interrupted && !Task.isCancelled { stalledWaveTask = nil } }
            // Repeated ticks must not reset the deadline. A lost stream is already terminal.
            if !interrupted {
                do { try await Task.sleep(for: .seconds(Self.waveTimeout)) } catch { return }
            }
            @MainActor func current() -> Bool {
                let state = host.snapshot
                return !Task.isCancelled && request == waveRequestId && revision == rev &&
                    startingRevision == nil && currentEntry?.entryId == anchor &&
                    NativeMixTimeline.currentHostUpdate(event, latest: state) && blocked(state)
            }
            guard current() else { return }
            if !hasPreparedSuccessor(), !waveFallbackActive {
                switchToDownloads(atEnd ? .preparation : .mediaStall, mediaProgress: !atEnd, whileStalled: current)
                if let fallbackTask { await fallbackTask.value }
            }
            guard current(), entries.indices.contains(index + 1) else { return }
            if hasPreparedSuccessor(), !atEnd {
                let target = entries[index + 1].entryId
                if let ready = try? await hostReply({ host.skipPrepared(from: anchor, to: target, completion: $0) }),
                   ready["entryId"] as? String == target {
                    syncFromHost(ready)
                    return
                }
            }
            guard current(), waveFallbackActive else { return }
            for target in entries.indices.dropFirst(index + 1) {
                guard !Task.isCancelled, request == waveRequestId, currentEntry?.entryId == anchor,
                      NativeMixTimeline.currentHostUpdate(event, latest: host.snapshot), blocked(host.snapshot) else { return }
                if (try? await startAt(target, paused: false, validity: queueSnapshot)) == true { return }
            }
        }
        stalledWaveTask = (interrupted, task)
    }

    private func recordingID(_ trackId: String) -> String {
        NativeShellStore.shared?.byId[trackId]?.binding ?? trackId
    }

    private func isDownloaded(_ trackId: String) -> Bool {
        NativeShellStore.shared?.byId[trackId]?.offline == true || NativeDownloadManager.shared.localFile(recordingID(trackId)) != nil
    }

    private func pruneUndownloadedFuture() {
        guard index + 1 < entries.count else { return }
        let keptHead = Array(entries.prefix(index + 1))
        let downloadedTail = entries.dropFirst(index + 1).filter { isDownloaded($0.trackId) }
        guard downloadedTail.count != entries.count - keptHead.count else { return }
        entries = keptHead + downloadedTail
    }

    private func rescueEndedWave() async {
        let host = NativeMixHost.shared
        let snapshot = host.snapshot
        guard isWave, !waveLoading, startingRevision == nil,
              snapshot["ended"] as? Bool == true, snapshot["waitingForPreparation"] as? Bool != true,
              snapshot["canContinueWave"] as? Bool == true else { return }
        if isWave, !waveFallbackActive, entries.indices.contains(index + 1) {
            let request = waveRequestId
            do {
                if try await startAt(index + 1, paused: false) { return }
            } catch {
                guard request == waveRequestId, !NativeShellStore.isCancelled(error) else { return }
                deferWaveRetry()
                if preservePlayback(after: error) {
                    waveError = error.localizedDescription
                    onStateChange?()
                    return
                }
                if let stall = error as? NativeMediaStall { switchToDownloads(.mediaStall, mediaProgress: stall.mediaProgress) }
                else { switchToDownloads(.unavailable) }
                return
            }
            guard request == waveRequestId, startingRevision == nil else { return }
        }
        if isWave, !waveFallbackActive, !waveOfflineOnly,
           !(NativeShellStore.shared?.offline ?? waveOffline) {
            await topUpWaveIfNeeded(force: true)
            return
        }
        let request = waveRequestId
        pruneUndownloadedFuture()
        if index + 1 >= entries.count {
            let fallback = await fetchOfflineWaveTrackIds(count: 3, excluding: Set(entries.map(\.trackId)))
            let snapshot = host.snapshot
            guard request == waveRequestId, snapshot["ended"] as? Bool == true,
                  snapshot["waitingForPreparation"] as? Bool != true else { return }
            if index + 1 >= entries.count, !fallback.isEmpty {
                entries.append(contentsOf: fallback.map { Entry(entryId: UUID().uuidString, trackId: $0) })
            }
        }
        guard index + 1 < entries.count, startingRevision == nil,
              NativeMixHost.shared.snapshot["canContinueWave"] as? Bool == true else { return }
        if let source = waveSource {
            if !waveFallbackActive { beginFallback(.path) }
            context = waveContext(for: source, offlineFallback: true)
        }
        onStateChange?()
        _ = try? await startAt(index + 1, paused: false)
        if request == waveRequestId { scheduleWaveRecovery() }
    }

    func startArtistRadio(artist: String, source: String? = nil, tracks: [NativeTrack]) async throws {
        let chosen = (source == "yandex" || source == "online" || source == "own")
            ? source!
            : (NativeShellStore.shared.map { ($0.waveSource ?? $0.ui.wave.preferred).rawValue } ?? "own")
        waveRequestId &+= 1
        let request = waveRequestId
        let restoreStation = stationRollback(for: chosen)
        let oldEntry = currentEntry?.entryId
        let control = NativeMixHost.shared.snapshot["controlRevision"] as? Int
        waveLoading = true
        waveError = nil
        yandexSessionId = nil
        yandexBatchId = nil
        yandexStationSeed = nil
        yandexQueueIds = []
        artistStationName = artist
        onStateChange?()
        defer {
            if request == waveRequestId {
                if currentEntry?.entryId == oldEntry {
                    restoreStation()
                    refreshUpcomingTransitions()
                }
                waveLoading = false
                onStateChange?()
                scheduleWaveRecovery()
            }
        }

        let store = NativeShellStore.shared
        let isOffline = store?.offline ?? false
        let needle = NativeSearchText.normalize(artist)

        if isOffline {
            let offlineMatches = tracks.filter {
                (chosen != "yandex" || $0.provider == "yandex") && $0.ok && $0.reaction >= 0 && ($0.offline || isDownloaded($0.id)) && NativeSearchText.normalize($0.artist).contains(needle)
            }
            let picks: [String]
            if !offlineMatches.isEmpty {
                picks = Array(offlineMatches.shuffled().prefix(6).map(\.id))
            } else {
                picks = await fetchOfflineWaveTrackIds(count: 4, source: chosen)
            }
            guard request == waveRequestId, !pausedSince(control) else { return }
            guard !picks.isEmpty else {
                waveSource = nil
                waveFallbackActive = false
                artistStationName = nil
                throw NSError(domain: "NativeWave", code: 3, userInfo: [NSLocalizedDescriptionKey: "Нет скачанных треков для радио исполнителя"])
            }
            waveSource = chosen
            waveOfflineOnly = false
            beginFallback(.path)
            waveOffline = true
            try await play(trackIds: picks, at: 0, context: waveContext(for: chosen, offlineFallback: true), keepWave: true)
            return
        }

        if chosen == "yandex" {
            let artistId: String?
            do { artistId = try await resolveYandexArtistId(artist: artist) }
            catch {
                guard request == waveRequestId, !Task.isCancelled, !pausedSince(control), !NativeShellStore.isCancelled(error) else { return }
                waveError = error.localizedDescription
                throw error
            }
            guard request == waveRequestId, !Task.isCancelled, !pausedSince(control) else { return }
            guard let artistId else {
                throw NSError(domain: "NativeWave", code: 3, userInfo: [NSLocalizedDescriptionKey: "Яндекс не нашёл исполнителя"])
            }
            nextWaveAttemptAt = 0
            try await startYandexWave(seed: "artist:\(artistId)", title: artist, request: request, control: control)
            return
        }

        if chosen == "online" {
            if let radioEntries = try? await fetchOnlineRadioEntries(count: 3, excluding: [], seedArtist: artist),
               !radioEntries.isEmpty {
                guard request == waveRequestId, !pausedSince(control) else { return }
                waveSource = "online"
                waveOfflineOnly = false
                waveFallbackActive = false
                waveOffline = false
                try await playEntries(radioEntries, at: 0, context: waveContext(for: "online", offlineFallback: false), keepWave: true)
                return
            }
            guard request == waveRequestId, !pausedSince(control) else { return }
            // Never label a local-library recommendation as an online artist station.
            let local = tracks.filter {
                $0.ok && $0.reaction >= 0 && NativeSearchText.normalize($0.artist).contains(needle) && isDownloaded($0.id)
            }
            guard !local.isEmpty else {
                throw NSError(domain: "NativeWave", code: 10, userInfo: [NSLocalizedDescriptionKey: "Онлайн-радио исполнителя недоступно"])
            }
            waveSource = chosen
            waveOfflineOnly = false
            beginFallback(.rotor)
            deferWaveRetry()
            try await playWaveDownloads(local.prefix(4).map(\.id))
            return
        }

        let matching = tracks.filter { $0.ok && $0.reaction >= 0 && NativeSearchText.normalize($0.artist).contains(needle) }
        var ids = Array(matching.shuffled().prefix(2).map(\.id))
        var waveBody: [String: Any] = ["session": ids, "count": 4, "exclude": ids]
        if let first = ids.first { waveBody["currentId"] = first }
        let res = try? await NativeServerApp.request("POST", "/api/wave/next", body: waveBody)
        guard request == waveRequestId, !pausedSince(control) else { return }
        let picks = (res?["picks"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String }
        ids.append(contentsOf: picks.filter { !ids.contains($0) })
        guard !ids.isEmpty else {
            waveSource = nil
            artistStationName = nil
            throw NSError(domain: "NativeWave", code: 3, userInfo: [NSLocalizedDescriptionKey: "Недостаточно треков для радио исполнителя"])
        }
        waveSource = chosen
        waveOfflineOnly = false
        waveFallbackActive = false
        try await play(trackIds: ids, at: 0, context: waveContext(for: chosen, offlineFallback: false), keepWave: true)
    }

    private func resolveYandexArtistId(artist: String) async throws -> String? {
        let response: [String: Any]
        if let yandex = NativeShellStore.shared?.catalog.yandex {
            // Fallback is for builds without the native client, not a second
            // attempt after an account refusal, rate limit or empty result.
            response = try await yandex.search(artist, page: 0, type: "artist")
        } else {
            let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
            guard let encoded = artist.addingPercentEncoding(withAllowedCharacters: allowed), !encoded.isEmpty else { return nil }
            response = try await NativeServerApp.request("GET", "/api/catalog/yandex/search?q=\(encoded)&type=artist")
        }
        guard let artists = response["artists"] as? [[String: Any]], let firstId = artists.first?["id"] as? String,
              (1...24).contains(firstId.utf8.count), firstId.utf8.allSatisfy({ (48...57).contains($0) }) else { return nil }
        return firstId
    }

    func remapTracks(_ mapping: [String: String]) {
        let remap = { (e: Entry) in Entry(entryId: e.entryId, trackId: mapping[e.trackId] ?? e.trackId, yandexId: e.yandexId, yandexSessionId: e.yandexSessionId, yandexBatchId: e.yandexBatchId, yandexOwner: e.yandexOwner) }
        entries = entries.map(remap)
        var changedRecent = false
        recentHistory = recentHistory.map { item in
            guard let mapped = mapping[item.trackId], mapped != item.trackId else { return item }
            changedRecent = true
            return RecentTrack(trackId: mapped, title: item.title, artist: item.artist, cover: item.cover, playedAt: item.playedAt)
        }
        if changedRecent { persistRecentHistory() }
        onStateChange?()
    }

    private func finishWaveRecoveryIfNeeded() {
        guard let boundary = recoveryBoundary, boundary != currentEntry?.entryId else { return }
        recoveryBoundary = nil
        if let source = waveSource, !waveFallbackActive {
            context = waveContext(for: source, offlineFallback: false)
            if let attempt = fallbackAttempt, attempt.confirmed {
                MoraPlaybackJournal.record("native.wave.recovery", ["id": attempt.id, "remaining": max(0, entries.count - index - 1)])
            }
            fallbackAttempt = nil
        }
    }

    func syncFromHost(_ snapshot: [String: Any]) {
        guard startingRevision == nil, snapshot["active"] as? Bool == true,
              NativeMixTimeline.currentHostUpdate(snapshot, latest: NativeMixHost.shared.snapshot),
              let idx = snapshot["index"] as? Int, let eid = snapshot["entryId"] as? String,
              let found = entries.firstIndex(where: { $0.entryId == eid }) else { return }
        let previousHostIndex = hostIndex
        hostIndex = idx
        let movedInQueue = found != index
        if movedInQueue || idx != previousHostIndex {
            if movedInQueue { rescuedEndedEntryId = nil }
            let automatic = idx == previousHostIndex + 1 && snapshot["manualAdvance"] as? Bool != true
            finishPlay(reason: automatic ? "transition" : "skip")
            index = found
            finishWaveRecoveryIfNeeded()
            if let entry = currentEntry { beginPlay(entry) }
            saveCurrentPosition()
            onStateChange?()
            if movedInQueue { extendQueue(preservePendingSkip: true) }
        } else {
            if snapshot["lostFuture"] as? Bool == true { refreshUpcomingTransitions() }
            else { continueQueueIfNeeded(snapshot) }
        }
        confirmFallback(snapshot)
        monitorWaveStall(snapshot)
        if isWave, retuneTask == nil, !waveFallbackActive, !waveOfflineOnly,
           let preparation = snapshot["preparation"] as? [String: Any],
           preparation["running"] as? Bool == false,
           let job = preparation["jobId"] as? String, job != lastFailedJob,
           preparation["state"] as? String != "cancelled",
           (NativeMixHost.shared.snapshot["preparation"] as? [String: Any])?["jobId"] as? String == job,
           preparation["reason"] as? String == "connection" ||
               ((preparation["failedCount"] as? Int ?? 0) > 0 && snapshot["count"] as? Int == idx + 1) {
            lastFailedJob = job
            deferWaveRetry()
            let reason = preparation["reason"] as? String
            let progress = preparation["mediaProgress"] as? Bool
            if reason == "preparation_timeout", progress == true, retriedPreparationEntry != eid, !hasPreparedSuccessor() {
                retriedPreparationEntry = eid
                refreshUpcomingTransitions()
            } else if reason == "preparation_timeout" {
                switchToDownloads(.preparation, mediaProgress: progress)
            } else if reason == "connection", progress != nil {
                switchToDownloads(.mediaStall, mediaProgress: progress)
            } else {
                switchToDownloads(.unavailable)
            }
            let rev = revision, request = waveRequestId
            if !waveFallbackActive && entries.indices.contains(index + 1) {
                Task { @MainActor [weak self] in
                    do { try await Task.sleep(nanoseconds: 12_000_000_000) } catch { return }
                    guard let self, self.revision == rev, self.waveRequestId == request,
                          self.currentEntry?.entryId == eid, self.canRetryWave,
                          let current = NativeMixHost.shared.snapshot["preparation"] as? [String: Any],
                          current["jobId"] as? String == job else { return }
                    self.refreshUpcomingTransitions()
                }
            }
        }
        if isWave && entries.count - 1 - index <= 2 {
            Task { @MainActor in await topUpWaveIfNeeded() }
        }
        if waveRecoveryTask == nil, toppingUpWave == nil, waveFallbackActive {
            scheduleWaveRecovery()
        }
        // A failed handoff can leave the host at EOF with no preparation job.
        // Retry the next downloaded entry once using the same path as a manual skip.
        if !isWave, rescuedEndedEntryId != eid,
           let target = NativeMixTimeline.recoveryTarget(snapshot, current: index, count: entries.count, repeatMode: repeatMode),
           isDownloaded(entries[target].trackId) {
            let ticket = queueSnapshot
            rescuedEndedEntryId = eid
            Task { @MainActor in
                let state = NativeMixHost.shared.snapshot
                guard !ticket.cancelled, startingRevision == nil, currentEntry?.entryId == eid,
                      state["entryId"] as? String == eid,
                      NativeMixTimeline.recoveryTarget(state, current: index, count: entries.count, repeatMode: repeatMode) == target else { return }
                if (try? await startAt(target, paused: false)) != true, currentEntry?.entryId == eid {
                    rescuedEndedEntryId = eid
                }
            }
        }
        if isWave && !waveLoading && snapshot["ended"] as? Bool == true
            && snapshot["canContinueWave"] as? Bool == true
            && snapshot["playing"] as? Bool != true
            && snapshot["waitingForPreparation"] as? Bool != true
            && rescuedEndedEntryId != eid {
            rescuedEndedEntryId = eid
            Task { @MainActor in await self.rescueEndedWave() }
        }
    }

    /// Wave settings changed: the next launch must build a fresh queue with them.
    func resetForNewSettings() -> Bool {
        let resetPlayback = isWave || waveLoading
        pendingStation = nil
        waveSource = nil
        waveOfflineOnly = false
        waveFallbackActive = false
        rescuedEndedEntryId = nil
        yandexSessionId = nil
        yandexBatchId = nil
        yandexWaveNeedsFresh = true
        yandexStationSeed = nil
        artistStationName = nil
        UserDefaults.standard.removeObject(forKey: Self.yandexSessionKey)
        UserDefaults.standard.removeObject(forKey: Self.yandexBatchKey)
        waveError = nil
        guard resetPlayback else { return false }
        restoredPosition = 0
        entries = []
        index = 0
        originalOrder = nil
        context = Context(type: "library", id: nil, label: "Медиатека")
        stopPlayback()
        return true
    }

    // MARK: - Private

    private func invalidateQueueSnapshot() {
        queueSnapshot.cancel()
        queueSnapshot = NativePreparationTicket()
    }

    /// A warm, explicit selection has sound settings on the current audio host.
    /// Never queue a local tap behind a busy provider or an unrelated manifest.
    /// Cold starts still read the user's persisted sound configuration first.
    private func readySelection(_ entry: Entry, native: Bool, eligible: Bool, localOnly: Bool) -> [String: Any]? {
        guard eligible, sessionId != nil, NativeMixHost.shared.active,
              NativeMixHost.shared.snapshot["entryId"] as? String != nil else { return nil }
        let store = NativeShellStore.shared
        guard let track = store?.byId[entry.trackId] ?? downloadedTrack(entry.trackId),
              (track.ok || native), track.binding == nil else { return nil }
        var source = ["kind": "upload", "trackId": entry.trackId]
        if let path = store?.librarySnapshot?.offlinePaths[entry.trackId],
           NativeMediaLoader.sharedFile(path, root: NativeServerApp.root) != nil {
            source["serverPath"] = path
        } else if !native { return nil }
        // The subsequent queue manifest supplies the actual provider mixing
        // policy and analysis. Do not grant analysis rights from a file flag.
        var item: [String: Any] = ["entryId": entry.entryId, "trackId": track.id,
            "title": track.title, "artist": track.artist, "album": track.album,
            "duration": track.duration, "genre": track.genre, "mixingAllowed": false,
            "source": source]
        if !localOnly, let cover = track.cover, cover.hasPrefix("https://") { item["coverUrl"] = cover }
        return item
    }

    @discardableResult
    private func startAt(_ targetIndex: Int, paused: Bool, startPosition: Double = 0,
                         retunedWave: [Entry] = [], validity: NativePreparationTicket? = nil,
                         replacement: Replacement? = nil, rotor: [String: Any]? = nil, catalogTap: Bool = false) async throws -> Bool {
        let candidates = replacement?.entries ?? entries
        guard validity?.cancelled != true, !retunedWave.isEmpty || candidates.indices.contains(targetIndex) else { return false }
        if let pendingSkip, pendingSkip.validity !== validity { cancelSkip() }
        // Supersede an in-flight decoder before spending time resolving the new
        // manifest. Borrowed skip and queue tickets are owned by their callers.
        cancelSelection()
        let owner = validity ?? NativePreparationTicket()
        let entry = retunedWave.first ?? candidates[targetIndex]
        let startsWave = replacement?.keepWave != false && isWave
        if validity == nil {
            selectionValidity = owner
            selectionEntryId = entry.entryId
            leavingWave = replacement?.keepWave == false
        }
        rescuedEndedEntryId = nil
        let station = waveRequestId
        revision &+= 1
        let rev = revision
        startingRevision = rev
        syncTask?.cancel()
        windowContinuation = nil
        let waveTimeout = startsWave ? Self.waveTimeout : nil
        let host = NativeMixHost.shared
        let prior = host.snapshot
        let heardToEnd = prior["ended"] as? Bool == true && prior["entryId"] as? String == activePlayEntry?.entryId
        let skipAnchor = pendingSkip?.validity === owner ? host.snapshot : nil
        func canPrepare() -> Bool {
            guard !owner.cancelled, rev == revision, station == waveRequestId else { return false }
            // Autoplay may have moved while a cold Next waited for its manifest.
            if let skipAnchor { return NativeMixTimeline.currentHostUpdate(skipAnchor, latest: host.snapshot) }
            return true
        }
        defer {
            if selectionValidity === owner {
                selectionValidity = nil
                selectionEntryId = nil
                leavingWave = false
            }
            if startingRevision == rev {
                startingRevision = nil
                let state = host.snapshot
                if state["streamInterrupted"] as? Bool == true { monitorWaveStall(state) }
                else if let skipAnchor, !owner.cancelled, !NativeMixTimeline.currentHostUpdate(skipAnchor, latest: state) {
                    syncFromHost(state)
                }
            }
        }
        let control = host.snapshot["controlRevision"] as? Int
        func respectPause() throws {
            try Task.checkCancellation()
            if validity?.cancelled == true { throw CancellationError() }
            if retunedWave.isEmpty, !paused, pausedSince(control) { throw CancellationError() }
        }
        let started = ProcessInfo.processInfo.systemUptime
        let recording = recordingID(entry.trackId)
        let nativeFiles = downloadedIds(for: [entry.trackId])
        let target = replacement?.context ?? context
        let downloads = target.type == "library" && target.id == "downloads"
        let fallback = startsWave && waveFallbackActive && retunedWave.isEmpty
        let localOnly = downloads || fallback || (startsWave && waveOfflineOnly) || (NativeShellStore.shared?.offline ?? waveOffline)
        let ready = readySelection(entry, native: !nativeFiles.isEmpty,
                                   eligible: catalogTap || target.type == "liked" || downloads || fallback, localOnly: localOnly)
        let offlineOnly = ready != nil || localOnly || !nativeFiles.isEmpty || NativeShellStore.shared?.byId[entry.trackId]?.offline == true
        let manifest: [String: Any]
        if let ready {
            manifest = ["items": [ready]]
        } else {
            if !offlineOnly, let store = NativeShellStore.shared {
                // Library selections have no rotor ID. Resolve the matching URL alongside the manifest.
                var external = entry.yandexId
                if external == nil, let track = store.byId[entry.trackId], track.provider == "yandex", track.binding == nil,
                   let key = store.librarySnapshot?.remoteIndex.first(where: { $0.value == track.id && $0.key.hasPrefix("yandex:") })?.key {
                    external = String(key.dropFirst(7))
                }
                if let external { store.primeYandex([["externalId": external]], tapped: true, probe: false) }
            }
            manifest = try await sources([entry], previous: entry.trackId, localOnly: offlineOnly, verified: nativeFiles, wave: startsWave)
        }
        guard canPrepare() else { return false }
        try respectPause()
        let resolvedAt = ProcessInfo.processInfo.systemUptime
        guard let item = (manifest["items"] as? [[String: Any]])?.first else {
            throw NSError(domain: "NativeQueue", code: 5, userInfo: [NSLocalizedDescriptionKey: "Источник трека недоступен"])
        }

        NativePlaybackHooks.install(host)
        if sessionId == nil || !host.active {
            let begun = try await hostReply { host.begin($0) }
            guard rev == revision, station == waveRequestId else { return false }
            sessionId = begun["id"] as? String
        }
        guard let sid = sessionId, rev == revision, station == waveRequestId else { return false }
        let resolved = try await resolveUploadSources([item], sessionId: sid)
        guard canPrepare() else { return false }
        try respectPause()
        guard recording == recordingID(entry.trackId) else { throw CancellationError() }
        guard let preparedItem = resolved.first else {
            throw NSError(domain: "NativeQueue", code: 5, userInfo: [NSLocalizedDescriptionKey: "Файл трека недоступен"])
        }
        var config: [String: Any] = ["sampleRate": 48000.0, "position": max(0.0, startPosition), "paused": paused, "gainDb": 0.0]
        if !retunedWave.isEmpty {
            guard host.active, host.snapshot["entryId"] as? String == currentEntry?.entryId else { return false }
            config["paused"] = host.snapshot["canContinueWave"] as? Bool != true
        }
        if startsWave { config["waveStart"] = true }
        if ready != nil { config["carrySound"] = true }
        if let sound = manifest["sound"] as? [String: Any] {
            config["tone"] = sound["tone"]
            config["playback"] = sound["playback"]
        }
        let state: [String: Any]
        do {
            do {
                state = try await hostReply { host.prepareStart(id: sid, item: preparedItem, config: config, networkTimeout: waveTimeout ?? 25, validity: owner, completion: $0) }
            } catch {
                guard canPrepare(), sessionId == sid else { return false }
                guard !startsWave, !offlineOnly, !NativeShellStore.isCancelled(error),
                      var source = preparedItem["source"] as? [String: Any],
                      source["kind"] as? String == "yandex",
                      NativeMediaHTTP.Failure.isConnectionLoss(error) else { throw error }
                // Retry the same queue entry with fresh download info. The first deadline can
                // expire before a substitute finishes decoding or a FLAC download starts.
                source.removeValue(forKey: "substitutes")
                if source["quality"] as? String != "economy" { source["quality"] = "high" }
                var original = preparedItem
                original["source"] = source
                try respectPause()
                state = try await hostReply { host.prepareStart(id: sid, item: original, config: config, networkTimeout: 25, validity: owner, completion: $0) }
            }
        } catch {
            guard rev == revision, station == waveRequestId, sessionId == sid else { return false }
            if host.snapshot["preparing"] as? Bool == true, host.snapshot["count"] as? Int == 0 {
                sessionId = nil
                _ = try? await hostReply { host.stop($0) }
                guard rev == revision, station == waveRequestId else { return false }
            }
            throw error
        }
        guard !owner.cancelled, rev == revision, station == waveRequestId else { return false }
        startingRevision = nil
        if let replacement { commit(replacement) }
        if ready != nil || waveSource == "yandex" || (preparedItem["source"] as? [String: Any])?["kind"] as? String == "yandex" {
            MoraPlaybackJournal.record(ready != nil ? "native.download.prepared" : "native.yandex.prepared", [
                "resolveMs": Int((resolvedAt - started) * 1000),
                "prepareMs": Int((ProcessInfo.processInfo.systemUptime - resolvedAt) * 1000)
            ])
        }
        hostIndex = state["index"] as? Int ?? 0
        if !retunedWave.isEmpty {
            entries = Array(entries.prefix(targetIndex)) + retunedWave
            originalOrder = nil
            if waveFallbackActive, !localOnly {
                waveFallbackActive = false
                recoveryBoundary = currentEntry?.entryId
            }
        }
        if let confirmedIndex = entries.firstIndex(where: { $0.entryId == entry.entryId }) { index = confirmedIndex }
        restoredPosition = 0
        finishWaveRecoveryIfNeeded()
        confirmFallback(host.snapshot)

        finishPlay(reason: heardToEnd ? "finished" : "skip")
        // Only an accepted entry may advance the provider cursor. Submit
        // radioStarted before this session's trackStarted, including retunes.
        if let rotor {
            if yandexStationSeed != nil { yandexQueueIds = [] }
            rememberYandexStart(retunedWave.isEmpty ? candidates : retunedWave, response: rotor)
        }
        beginPlay(entry)
        saveQueueState(position: max(0.0, startPosition))
        onStateChange?()
        scheduleSync()
        if isWave { Task { @MainActor in await topUpWaveIfNeeded() } }
        Task { @MainActor in await prefetchUpcomingIfNeeded() }
        return true
    }

    func refreshUpcomingTransitions() {
        if NativeMixHost.shared.active { scheduleSync(preservePendingSkip: true) }
    }

    // A longer Wave tail does not invalidate the song currently being downloaded.
    // Hand off the extension when this job finishes, retaining its prepared PCM.
    private func extendQueue(preservePendingSkip: Bool = false) {
        let state = NativeMixHost.shared.snapshot
        if waveSource == "yandex", !waveFallbackActive, !repeatsWaveTrack,
           state["entryId"] as? String == currentEntry?.entryId,
           let count = state["count"] as? Int, count > hostIndex,
           let preparation = state["preparation"] as? [String: Any], preparation["running"] as? Bool == true,
           let job = preparation["jobId"] as? String, entries.indices.contains(index + count - hostIndex),
           preparation["loadingEntryId"] as? String == entries[index + count - hostIndex].entryId {
            windowContinuation = (job, 0)
            return
        }
        scheduleSync(preservePendingSkip: preservePendingSkip)
    }

    private func scheduleSync(offset: Int = 0, preservePendingSkip: Bool = false) {
        windowContinuation = nil
        syncTask?.cancel()
        syncTask = Task { @MainActor in
            await syncQueue(offset: offset, preservePendingSkip: preservePendingSkip)
        }
    }

    private func continueQueueIfNeeded(_ snapshot: [String: Any]) {
        guard let continuation = windowContinuation,
              let preparation = snapshot["preparation"] as? [String: Any], preparation["jobId"] as? String == continuation.job,
              preparation["running"] as? Bool == false, let count = snapshot["count"] as? Int,
              continuation.offset == 0 || count <= hostIndex + 1 else { return }
        scheduleSync(offset: continuation.offset, preservePendingSkip: true)
    }

    // prepareQueue accepts a manifest before downloading anything and discards
    // the existing tail. Stage the first remote song before giving up that tail.
    private func stageRecovery(_ item: [String: Any], session: String,
                               validity: NativePreparationTicket) async throws -> [String: Any] {
        guard let source = item["source"] as? [String: Any] else { throw URLError(.badServerResponse) }
        if source["kind"] as? String == "local" { return item }
        let folder = FileManager.default.temporaryDirectory
        let url = folder.appendingPathComponent(UUID().uuidString + ".media")
        let ticket = NativePreparationTicket()
        let deadline = Task {
            try await Task.sleep(nanoseconds: 9_000_000_000)
            ticket.cancel()
        }
        defer { deadline.cancel(); try? FileManager.default.removeItem(at: url) }
        let loader = NativeMediaLoader(http: NativeMediaHTTP.sharedHTTPS)
        let file = try await loader.load(source, to: url, folder: folder, ticket: ticket)
        guard !ticket.cancelled, !validity.cancelled, !Task.isCancelled else { throw CancellationError() }
        let pcm = folder.appendingPathComponent(UUID().uuidString + ".f32le")
        try await Task.detached(priority: .utility) {
            defer { try? FileManager.default.removeItem(at: pcm) }
            let frames = try NativePCMDecoder.decode(file, to: pcm, sampleRate: 48000,
                                                     cancelled: { ticket.cancelled || validity.cancelled })
            guard frames > 0 else { throw URLError(.cannotDecodeContentData) }
        }.value
        guard !ticket.cancelled, !validity.cancelled, !Task.isCancelled else { throw CancellationError() }
        let result = try await hostReply { NativeMixHost.shared.sourceFromDownload(id: session, file: file, completion: $0) }
        guard let key = result["key"] as? Int else { throw URLError(.cannotOpenFile) }
        var staged = item
        staged["source"] = ["kind": "local", "file": key]
        staged["file"] = key
        return staged
    }

    private func syncQueue(offset: Int, preservePendingSkip: Bool, waveRecovery: [Entry] = []) async {
        guard !Task.isCancelled, startingRevision == nil, let sid = sessionId, let current = currentEntry else { return }
        let host = NativeMixHost.shared
        let rev = revision
        let request = waveRequestId
        let queueSnapshot = self.queueSnapshot
        let from = hostIndex + 1
        let anchor = index
        let recoveringWave = !waveRecovery.isEmpty
        var queue = entries
        if recoveringWave {
            let head = entries.prefix(anchor + 1)
            let played = Set(head.suffix(40).map(\.trackId))
            queue = Array(head) + waveRecovery.filter { !played.contains($0.trackId) }
            guard queue.count > anchor + 1 else { return }
        }
        let loopsCurrent = repeatMode == "one" || (repeatMode == "all" && queue.count == 1)
        let wraps = repeatMode == "all"
        func isCurrent() -> Bool {
            !Task.isCancelled && !queueSnapshot.cancelled && rev == revision && (!recoveringWave || request == waveRequestId) &&
                currentEntry?.entryId == current.entryId && hostIndex + 1 == from
        }

        var items: [[String: Any]] = []
        var previousMeta: [String: Any] = ["entryId": current.entryId, "trackId": current.trackId, "duration": 0.0, "mixingAllowed": false]
        var settingsMeta: [String: Any] = ["enabled": automixEnabled]
        var nextOffset = offset
        var hasMore = false
        do {
            repeat {
                let window = NativeMixTimeline.queueWindow(count: queue.count, current: anchor, repeats: wraps, offset: nextOffset)
                let batch = loopsCurrent ? [current] : window.indices.map { queue[$0] }
                nextOffset = window.endOffset
                hasMore = !loopsCurrent && window.hasMore
                guard !batch.isEmpty else { break }
                let manifest: [String: Any]
                do {
                    manifest = try await sources(batch, previous: current.trackId, localOnly: downloadsOnly && !recoveringWave)
                } catch {
                    // A slow tail manifest is not proof that the next song is unavailable.
                    // Keep confirmed PCM, otherwise try just the next row once before fallback.
                    guard isCurrent(), !recoveringWave, !downloadsOnly, batch.count > 1, Self.manifestTimedOut(error)
                    else { throw error }
                    if hasPreparedSuccessor() { return }
                    guard isWave else { throw error }
                    manifest = try await sources([batch[0]], previous: current.trackId, localOnly: false, urgent: true)
                    nextOffset -= batch.count - 1
                    hasMore = true
                }
                guard isCurrent() else { return }
                items = try await resolveUploadSources(manifest["items"] as? [[String: Any]] ?? [], sessionId: sid)
                guard isCurrent() else { return }
                if let previous = manifest["previous"] as? [String: Any], previous["trackId"] as? String == current.trackId {
                    previousMeta.merge(previous) { _, new in new }
                }
                if let settings = manifest["settings"] as? [String: Any] {
                    settingsMeta = settings
                    if let enabled = settings["enabled"] as? Bool { automixEnabled = enabled }
                }
            } while items.isEmpty && hasMore
        } catch {
            if recoveringWave || hasPreparedSuccessor() { return }
            if isCurrent(), isWave, !waveFallbackActive, !waveOfflineOnly, !NativeShellStore.isCancelled(error) {
                deferWaveRetry()
                if preservePlayback(after: error) {
                    waveError = error.localizedDescription
                    onStateChange?()
                    return
                }
                switchToDownloads(Self.manifestTimedOut(error) ? .preparation : .unavailable)
            } else if isCurrent(), !NativeShellStore.isCancelled(error) {
                NativeShellStore.shared?.show(error.localizedDescription)
            }
            return
        }
        guard isCurrent() else { return }
        if recoveringWave {
            // The manifest omits unavailable recordings. Keep the queue aligned with the host.
            let playable = Set(items.compactMap { $0["entryId"] as? String })
            queue = Array(queue.prefix(anchor + 1)) + queue.dropFirst(anchor + 1).filter { playable.contains($0.entryId) }
            guard !loopsCurrent, let first = items.first, queue.indices.contains(anchor + 1),
                  first["entryId"] as? String == queue[anchor + 1].entryId,
                  host.snapshot["canContinueWave"] as? Bool == true,
                  !(NativeShellStore.shared?.offline ?? waveOffline),
                  let staged = try? await stageRecovery(first, session: sid, validity: queueSnapshot),
                  isCurrent(), host.snapshot["canContinueWave"] as? Bool == true,
                  !(NativeShellStore.shared?.offline ?? waveOffline) else { return }
            items[0] = staged
            syncTask?.cancel()
            windowContinuation = nil
        }
        if items.isEmpty, isWave, !waveFallbackActive, !waveOfflineOnly, index + 1 < entries.count {
            deferWaveRetry()
            switchToDownloads(.empty)
            return
        }
        if !loopsCurrent && (recoveringWave || recoveryBoundary == current.entryId) {
            // Reserve and asynchronously upgraded transitions must both wait for EOF.
            previousMeta["mixingAllowed"] = false
            previousMeta["endOfTrackOnly"] = current.entryId
        }
        var hostManifest: [String: Any] = [
            "from": from,
            "recordingRevision": recordingRevision,
            "queueEntryId": current.entryId,
            "queueHasMore": hasMore,
            "queueWraps": wraps && !loopsCurrent,
            "preservePendingSkip": preservePendingSkip,
            "items": loopsCurrent ? [] : items,
            "loopItems": loopsCurrent ? items : [],
            "replaceFuture": true,
            "previous": previousMeta,
            "settings": settingsMeta,
        ]
        if isWave, (!waveFallbackActive || recoveringWave), !waveOfflineOnly {
            hostManifest["networkStartTimeout"] = Self.waveTimeout
        }
        if recoveringWave || waveFallbackActive || !isWave { hostManifest["continueEndedWave"] = true }
        guard let state = try? await hostReply({ host.prepareQueue(id: sid, manifest: hostManifest, validity: queueSnapshot, completion: $0) }),
              isCurrent() else { return }
        if waveSource == "yandex", !downloadsOnly, !loopsCurrent {
            // The producer already owns the first unprepared entry. Warm only the two behind it.
            let prepared = max(0, (state["count"] as? Int ?? from) - from)
            let upcoming = items.dropFirst(prepared + 1).prefix(2).compactMap { item -> [String: Any]? in
                guard let source = item["source"] as? [String: Any], source["kind"] as? String == "yandex",
                      (source["substitutes"] as? [String] ?? []).isEmpty else { return nil }
                return source
            }
            if !upcoming.isEmpty { NativeShellStore.shared?.primeYandex(upcoming, tapped: true, probe: false) }
        }
        if recoveringWave {
            // Keep the downloaded queue until the host accepts the replacement at this anchor.
            entries = queue
            originalOrder = nil
            waveFallbackActive = false
            yandexWaveNeedsFresh = false
            recoveryBoundary = current.entryId
            waveError = nil
            syncFromHost(host.snapshot)
            saveCurrentPosition()
            onStateChange?()
            Task { @MainActor in await prefetchUpcomingIfNeeded() }
        }
        if currentEntry?.entryId == current.entryId, hostIndex + 1 == from, hasMore,
           let preparation = state["preparation"] as? [String: Any],
           let job = preparation["jobId"] as? String {
            windowContinuation = (job, nextOffset)
            continueQueueIfNeeded(host.snapshot)
        }
    }

    private func waveContext(for source: String, offlineFallback: Bool) -> Context {
        if source == "own", let basis = waveBasis, basis.track, let id = basis.contextID {
            return Context(type: "wave", id: id, label: "Волна · " + basis.title + (offlineFallback ? " (офлайн)" : ""))
        }
        if let artist = artistStationName, !artist.isEmpty {
            let prefix = source == "online" ? "Радио" : source == "yandex" ? "Волна" : artist
            let label: String
            if source == "own" {
                label = offlineFallback ? "\(artist) (офлайн)" : "\(artist) и похожие"
            } else {
                label = offlineFallback ? "\(prefix) · \(artist) (офлайн)" : "\(prefix) · \(artist)"
            }
            let type = source == "yandex" ? "yandex-wave" : source == "online" ? "online-radio" : "wave"
            return Context(type: type, id: artist, label: label)
        }
        switch source {
        case "yandex":
            return Context(type: "yandex-wave", id: "yandex", label: offlineFallback ? "Моя волна · Яндекс (офлайн)" : "Моя волна · Яндекс")
        case "online":
            return Context(type: "online-radio", id: "online", label: offlineFallback ? "Онлайн-радио (офлайн)" : "Онлайн-радио")
        default:
            return Context(type: "wave", id: "own", label: offlineFallback ? "Моя волна · Офлайн" : "Моя волна")
        }
    }

    private func fetchOfflineWaveTrackIds(count: Int, excluding: Set<String> = [], source: String? = nil) async -> [String] {
        let limit = max(1, min(20, count))
        let store = NativeShellStore.shared
        let manager = NativeDownloadManager.shared
        let onlyYandex = (source ?? waveSource) == "yandex"
        func eligible(_ id: String) -> Bool {
            guard (store?.reaction(id) ?? 0) >= 0 else { return false }
            // No provider can be inferred for a native job awaiting library restore.
            guard onlyYandex, let track = store?.byId[id] else { return true }
            return track.provider == "yandex"
        }
        let ready = manager.jobs.filter { $0.state == .done && eligible($0.trackId) && recordingID($0.trackId) == $0.trackId }
        var verified = Set<String>()
        // Prefer fresh downloads. A single saved track can loop until service returns.
        for job in ready.shuffled() where !excluding.contains(job.trackId) {
            if manager.localFile(job.trackId) != nil { verified.insert(job.trackId) }
            if verified.count >= limit { break }
        }
        if verified.count < limit {
            let library = (store?.byId.values.filter { $0.offline && $0.ok && $0.reaction >= 0 && eligible($0.id) } ?? [])
            let candidates = library.filter { !excluding.contains($0.id) && !verified.contains($0.id) }
            let sample = (candidates.filter(\.pinned).shuffled() + candidates.filter { !$0.pinned }.shuffled()).prefix(60)
            let batch = sample.map { Entry(entryId: UUID().uuidString, trackId: $0.id) }
            if let first = batch.first, let manifest = try? await sources(batch, previous: first.trackId, localOnly: true) {
                for item in manifest["items"] as? [[String: Any]] ?? [] {
                    guard let id = item["trackId"] as? String, let source = item["source"] as? [String: Any],
                          source["kind"] as? String == "upload",
                          let path = source["serverPath"] as? String,
                          NativeMediaLoader.sharedFile(path, root: NativeServerApp.root) != nil else { continue }
                    verified.insert(id)
                    if verified.count >= limit { break }
                }
            }
        }
        if verified.isEmpty && !excluding.isEmpty {
            return await fetchOfflineWaveTrackIds(count: limit, excluding: [], source: source)
        }
        return Array(verified.shuffled().prefix(limit))
    }

    private func fetchOnlineRadioEntries(count: Int, excluding: Set<String>, seedArtist: String? = nil, retuning: Bool = false) async throws -> [Entry] {
        let deadline = ProcessInfo.processInfo.systemUptime + Self.waveTimeout
        func request(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> [String: Any] {
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            guard remaining > 0 else { throw URLError(.timedOut) }
            return try await NativeServerApp.request(method, path, body: body, timeout: remaining)
        }
        let store = NativeShellStore.shared
        var filters: NativeWaveState.Filters?
        if retuning {
            let settings = try await request("GET", "/api/settings")
            filters = NativeWaveState.Filters(settings["wave"] as? [String: Any] ?? [:])
        }
        let candidates = (store?.library ?? []).filter { $0.ok && $0.reaction >= 0 && !excluding.contains($0.id) }
        let liked = candidates.filter(\.liked)
        let recent = candidates.filter { $0.lastPlayedAt > 0 }.sorted { $0.lastPlayedAt > $1.lastPlayedAt }
        let seedTrack = currentEntry.flatMap { store?.byId[$0.trackId] }
            ?? liked.randomElement()
            ?? recent.prefix(12).randomElement()
            ?? candidates.randomElement()
            ?? store?.library.first(where: { $0.ok && $0.reaction >= 0 })

        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        let cleanSeedArtist = seedArtist.map {
            let artist = $0.trimmingCharacters(in: .whitespacesAndNewlines)
            return filters?.searchQuery(artist) ?? artist
        }
        var videoId: String?
        if let cleanSeedArtist, !cleanSeedArtist.isEmpty {
            let encodedArtist = cleanSeedArtist.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
            if !encodedArtist.isEmpty,
               let searchRes = try? await request("GET", "/api/search/ytmusic?q=\(encodedArtist)"),
               let firstPlayable = (searchRes["items"] as? [[String: Any]])?.first(where: { $0["playable"] as? Bool != false }) {
                videoId = firstPlayable["externalId"] as? String
            }
        }
        if videoId == nil, let seed = seedTrack {
            let queryText = "\(seed.artist) \(seed.title)".trimmingCharacters(in: .whitespacesAndNewlines)
            let encodedQuery = (filters?.searchQuery(queryText) ?? queryText).addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
            if !encodedQuery.isEmpty,
               let searchRes = try? await request("GET", "/api/search/ytmusic?q=\(encodedQuery)"),
               let firstPlayable = (searchRes["items"] as? [[String: Any]])?.first(where: { $0["playable"] as? Bool != false }) {
                videoId = firstPlayable["externalId"] as? String
            }
        }
        var radioItems: [[String: Any]] = []
        if let seedVideoId = videoId, !seedVideoId.isEmpty {
            let encodedId = seedVideoId.addingPercentEncoding(withAllowedCharacters: allowed) ?? seedVideoId
            if let radioRes = try? await request("GET", "/api/public/radio/\(encodedId)") {
                radioItems = radioRes["items"] as? [[String: Any]] ?? []
            }
        }
        if radioItems.isEmpty, let cleanSeedArtist, !cleanSeedArtist.isEmpty,
           let encodedArtist = cleanSeedArtist.addingPercentEncoding(withAllowedCharacters: allowed), !encodedArtist.isEmpty,
           let scRes = try? await request("GET", "/api/search/soundcloud?q=\(encodedArtist)") {
            radioItems = scRes["items"] as? [[String: Any]] ?? []
        }
        guard !radioItems.isEmpty else {
            throw NSError(domain: "NativeWave", code: 10, userInfo: [NSLocalizedDescriptionKey: "Не удалось найти основу для онлайн-радио"])
        }
        var picked: [Entry] = []
        var seenIds = excluding
        if let filters { radioItems = NativeWaveState.ranked(radioItems, filters: filters, library: store?.byId ?? [:]) }
        for item in radioItems {
            guard picked.count < count else { break }
            guard item["playable"] as? Bool != false else { continue }
            if let existingId = item["libraryTrackId"] as? String, !existingId.isEmpty {
                if seenIds.contains(existingId) || (store?.reaction(existingId) ?? 0) < 0 { continue }
                seenIds.insert(existingId)
                picked.append(Entry(entryId: UUID().uuidString, trackId: existingId))
                continue
            }
            guard let extId = item["externalId"] as? String, !extId.isEmpty else { continue }
            let provider = item["audioProvider"] as? String ?? (item["provider"] as? String) ?? "youtube"
            guard let prep = try? await request("POST", "/api/public/prepare", body: [
                "provider": provider,
                "externalId": extId,
                "progressive": true,
            ]), let tid = prep["trackId"] as? String, !tid.isEmpty else { continue }
            if seenIds.contains(tid) || (store?.reaction(tid) ?? 0) < 0 { continue }
            seenIds.insert(tid)
            picked.append(Entry(entryId: UUID().uuidString, trackId: tid))
        }
        guard !picked.isEmpty else {
            throw NSError(domain: "NativeWave", code: 11, userInfo: [NSLocalizedDescriptionKey: "Онлайн-радио не вернуло доступных треков"])
        }
        return picked
    }

    private func topUpWaveIfNeeded(force: Bool = false) async {
        let request = waveRequestId
        guard isWave, !waveLoading, retuneTask == nil, startingRevision == nil, toppingUpWave != request,
              pendingRadioAnchor == nil || !entries.contains(where: { $0.entryId == pendingRadioAnchor }),
              (force || entries.count - 1 - index <= 2) else { return }
        toppingUpWave = request
        defer {
            if toppingUpWave == request { toppingUpWave = nil }
            if waveRequestId == request { scheduleWaveRecovery() }
        }
        let existing = Set(entries.map(\.trackId))
        let isOffline = waveOfflineOnly || (NativeShellStore.shared?.offline ?? waveOffline)
        let source = waveSource
        let origin = currentEntry?.entryId
        let originIndex = index
        let beganOnDownloads = waveFallbackActive
        func isCurrent() -> Bool {
            guard request == waveRequestId, source == waveSource, beganOnDownloads || !waveFallbackActive else { return false }
            if currentEntry?.entryId == origin { return true }
            // The rotor cursor belongs to this station, even if the user has advanced mid-request.
            return source == "yandex" && !beganOnDownloads && !isOffline && index > originIndex &&
                entries.indices.contains(originIndex) && entries[originIndex].entryId == origin
        }
        func append(_ additions: [Entry]) {
            guard !additions.isEmpty else { return }
            entries.append(contentsOf: additions)
            saveQueueState()
            onStateChange?()
            let snap = NativeMixHost.shared.snapshot
            if snap["ended"] as? Bool == true && snap["canContinueWave"] as? Bool == true && index + 1 < entries.count {
                let anchor = currentEntry?.entryId
                Task { @MainActor in
                    guard isCurrent(), startingRevision == nil, currentEntry?.entryId == anchor,
                          NativeMixHost.shared.snapshot["canContinueWave"] as? Bool == true,
                          NativeMixHost.shared.snapshot["ended"] as? Bool == true else { return }
                    _ = try? await self.startAt(self.index + 1, paused: false)
                }
            } else {
                extendQueue()
            }
            Task { @MainActor in await prefetchUpcomingIfNeeded() }
        }

        // A cooldown is not an empty reply. Host ticks must neither send repeated
        // requests nor evict the queue just because a recent request is backing off.
        if !force, !isOffline, !waveFallbackActive, !canRetryWave { return }
        if waveFallbackActive, source != "yandex" {
            if !isOffline, force, canRetryWave, NativeMixHost.shared.snapshot["canContinueWave"] as? Bool == true {
                deferWaveRetry()
                let played = Set(entries.prefix(index + 1).map(\.trackId))
                var candidates: [Entry] = []
                if source == "online" {
                    candidates = (try? await fetchOnlineRadioEntries(count: 3, excluding: played, seedArtist: artistStationName)) ?? []
                } else {
                    var body: [String: Any] = ["count": 3, "offline": false, "exclude": Array(played.prefix(60))]
                    if let seed = waveBasis?.contextID ?? currentEntry?.trackId { body["currentId"] = seed }
                    let res = try? await waveRequest("/api/wave/next", body)
                    candidates = (res?["picks"] as? [[String: Any]] ?? []).compactMap { row in
                        guard let id = row["id"] as? String, !played.contains(id) else { return nil }
                        return Entry(entryId: UUID().uuidString, trackId: id)
                    }
                }
                guard isCurrent() else { return }
                if !candidates.isEmpty {
                    await syncQueue(offset: 0, preservePendingSkip: true, waveRecovery: candidates)
                    return
                }
            }
            if entries.count - 1 - index <= 2 {
                let local = await fetchOfflineWaveTrackIds(count: 3, excluding: existing)
                guard isCurrent() else { return }
                append(local.map { Entry(entryId: UUID().uuidString, trackId: $0) })
            }
            return
        }

        if source == "yandex" {
            let snapshot = NativeMixHost.shared.snapshot
            let recovering = waveFallbackActive && force && canRetryWave &&
                snapshot["canContinueWave"] as? Bool == true
            let awaitingRetry = refillFailure != nil && (!canRetryWave || refillFailure?.status == 401 || refillFailure?.status == 403)
            if !isOffline && !awaitingRetry && (!waveFallbackActive || recovering) && (force || canRetryWave) {
                deferWaveRetry()
                var yBody: [String: Any] = ["count": 3, "queue": Array(yandexQueueIds.suffix(40)), "fresh": yandexWaveNeedsFresh]
                if !yandexWaveNeedsFresh {
                    if let yandexSessionId { yBody["session"] = yandexSessionId }
                    if let yandexBatchId { yBody["batchId"] = yandexBatchId }
                }
                if let yandexStationSeed { yBody["seed"] = yandexStationSeed }
                do {
                    var res = try await waveRequest("/api/providers/yandex/wave", yBody)
                    guard isCurrent() else { return }
                    if let refillFailure, waveError == refillFailure.message { waveError = nil }
                    refillFailure = nil
                    let excluded = waveFallbackActive ? Set(entries.prefix(index + 1).suffix(40).map(\.trackId)) : existing
                    var newEntries = await collectYandexWaveEntries(from: res, limit: 3, excluding: excluded, session: yBody["session"] as? String)
                    guard isCurrent() else { return }
                    // A valid but fully filtered batch can supply a new cursor. Only advance
                    // that cursor once on demand or recovery. A downloaded tail is not a rotor result.
                    if force, newEntries.isEmpty, recovering || !entries.indices.contains(index + 1),
                       let sid = res["sessionId"] as? String ?? res["session"] as? String, !sid.isEmpty,
                       let batch = res["batchId"] as? String, !batch.isEmpty, batch != yBody["batchId"] as? String {
                        yBody["session"] = sid
                        yBody["batchId"] = batch
                        yBody["fresh"] = false
                        res = try await waveRequest("/api/providers/yandex/wave", yBody)
                        guard isCurrent() else { return }
                        newEntries = await collectYandexWaveEntries(from: res, limit: 3, excluding: excluded, session: yBody["session"] as? String)
                        guard isCurrent() else { return }
                    }
                    if recovering {
                        guard !newEntries.isEmpty else { return }
                        await syncQueue(offset: 0, preservePendingSkip: true, waveRecovery: newEntries)
                        guard isCurrent(), !waveFallbackActive else { return }
                    }
                    if let s = (res["sessionId"] as? String) ?? (res["session"] as? String) {
                        if !newEntries.isEmpty && s != yandexSessionId {
                            sendYandexFeedback(sessionId: s, batchId: nil, event: ["type": "radioStarted", "from": yandexFeedbackFrom])
                        }
                        yandexSessionId = s
                        if yandexStationSeed == nil { UserDefaults.standard.set(s, forKey: Self.yandexSessionKey) }
                    }
                    if let b = res["batchId"] as? String {
                        yandexBatchId = b
                        if yandexStationSeed == nil { UserDefaults.standard.set(b, forKey: Self.yandexBatchKey) }
                    }
                    rememberYandexEntries(newEntries)
                    if !newEntries.isEmpty {
                        if recovering {
                            return
                        } else {
                            waveError = nil
                            yandexWaveNeedsFresh = false
                            nextWaveAttemptAt = 0
                            if recoveryBoundary == nil { context = waveContext(for: "yandex", offlineFallback: false) }
                            append(newEntries)
                            return
                        }
                    }
                } catch {
                    guard isCurrent(), !NativeShellStore.isCancelled(error) else { return }
                    if let failure = error as? NativeServer.RequestFailure, preservePlayback(after: failure) {
                        refillFailure = failure
                        let delay = max(12, min(2_147_483_647, failure.retryAfterSeconds ?? 0))
                        nextWaveAttemptAt = ProcessInfo.processInfo.systemUptime + Double(delay)
                        if !waveFallbackActive, !entries.indices.contains(index + 1) {
                            waveError = failure.message
                            onStateChange?()
                        }
                    } else { refillFailure = nil }
                }
            }
            guard isCurrent() else { return }
            if !waveFallbackActive {
                if !isOffline, refillFailure != nil { return }
                if isOffline || entries.count <= index + 1 { switchToDownloads(isOffline ? .path : .rotor) }
                return
            }
            let previousCount = entries.count
            pruneUndownloadedFuture()
            if entries.count != previousCount {
                onStateChange?()
                scheduleSync()
            }
            guard entries.count - 1 - index <= 2 else { return }
            let fallback = await fetchOfflineWaveTrackIds(count: 3, excluding: existing)
            guard isCurrent() else { return }
            if !fallback.isEmpty {
                append(fallback.map { Entry(entryId: UUID().uuidString, trackId: $0) })
            } else if index + 1 >= entries.count && waveError == nil {
                waveError = "Нет доступных загрузок Яндекса"
                onStateChange?()
            }
            return
        }

        if source == "online" {
            if !isOffline,
               let radioEntries = try? await fetchOnlineRadioEntries(count: 2, excluding: existing, seedArtist: artistStationName),
               !radioEntries.isEmpty {
                guard isCurrent() else { return }
                waveFallbackActive = false
                waveOffline = false
                if recoveryBoundary == nil, context.type != "online-radio" {
                    context = waveContext(for: "online", offlineFallback: false)
                }
                append(radioEntries)
                return
            }
            guard isCurrent() else { return }
            if !isOffline { deferWaveRetry() }
            if index + 1 >= entries.count { switchToDownloads(isOffline ? .path : .rotor) }
            return
        }

        if isOffline {
            let fallback = await fetchOfflineWaveTrackIds(count: 3, excluding: existing)
            guard isCurrent() else { return }
            append(fallback.map { Entry(entryId: UUID().uuidString, trackId: $0) })
            return
        }

        var nextBody: [String: Any] = [
            "session": Array(entries.suffix(12).map(\.trackId)),
            "count": 3,
            "exclude": Array(existing.prefix(60)),
            "offline": false,
        ]
        if let currentId = currentEntry?.trackId { nextBody["currentId"] = currentId }
        if let basis = waveBasis, basis.track, let id = basis.contextID { nextBody["currentId"] = id }
        guard let res = try? await waveRequest("/api/wave/next", nextBody), isCurrent() else {
            guard isCurrent() else { return }
            deferWaveRetry()
            if index + 1 >= entries.count { switchToDownloads(.rotor) }
            return
        }
        let picks = (res["picks"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String }.filter { !existing.contains($0) }
        if picks.isEmpty { deferWaveRetry() }
        if picks.isEmpty && index + 1 >= entries.count { switchToDownloads(.empty) }
        append(picks.map { Entry(entryId: UUID().uuidString, trackId: $0) })
    }

    private func cancelDownloadSettings() {
        downloadSettingsTask?.cancel()
        downloadSettingsTask = nil
    }

    private func prefetchUpcomingIfNeeded() async {
        func eligible() -> Bool {
            !Task.isCancelled && !waveOfflineOnly && !waveFallbackActive && !(NativeShellStore.shared?.offline ?? waveOffline)
        }
        guard eligible() else { return }
        let manager = NativeDownloadManager.shared
        let request = waveRequestId
        if manager.settingsLoadedAt.map({ ProcessInfo.processInfo.systemUptime - $0 < 60 }) != true {
            // One reader per active queue. Its continuation takes the latest
            // window so a simultaneous refill needs no second fetch or worker.
            guard downloadSettingsTask == nil else { return }
            let revision = manager.settingsRevision
            let task = Task { @MainActor () -> [String: Any]? in
                guard !Task.isCancelled else { return nil }
                return try? await NativeServerApp.request("GET", "/api/settings", body: nil)
            }
            downloadSettingsTask = task
            let raw = await task.value
            guard request == waveRequestId, !task.isCancelled else { return }
            downloadSettingsTask = nil
            guard eligible() else { return }
            if revision == manager.settingsRevision {
                // Neither a failed request nor a partial response is a request
                // to turn off smart caching for the next minute.
                guard let downloads = raw?["downloads"] as? [String: Any], downloads["keepWave"] is NSNumber else { return }
                manager.applySettings(downloads)
            }
        }
        guard request == waveRequestId, eligible() else { return }
        let waveIds = isWave && manager.keepWave > 0 ? entries.dropFirst(index + 1).prefix(min(manager.keepWave, 10)).map(\.trackId) : []
        let likeIds = NativeShellStore.shared?.liked.prefix(max(0, manager.keepLikes)).map(\.id) ?? []
        await manager.syncSmartCache(waveTrackIds: waveIds, likedTrackIds: likeIds)
    }

    private func collectYandexWaveEntries(from res: [String: Any], limit: Int, excluding: Set<String>,
                                          session: String? = nil) async -> [Entry] {
        let owner = yandexAccountRevision, request = waveRequestId
        // Only the exact session sent in this request can be continued
        // when a response omits its ID. A new station has no such owner.
        let sid = (res["sessionId"] as? String) ?? (res["session"] as? String) ?? session
        let batchId = res["batchId"] as? String
        let items = res["items"] as? [[String: Any]] ?? []
        var picked: [Entry] = []
        var seen = Set<String>()
        for item in items {
            guard owner == yandexAccountRevision, request == waveRequestId, !Task.isCancelled else { return [] }
            guard picked.count < limit else { break }
            let yid = item["yandexId"] as? String
            let tid: String?
            if let existingId = item["trackId"] as? String, !existingId.isEmpty { tid = existingId }
            else if let track = item["track"] as? [String: Any],
                    let imp = try? await NativeServerApp.request("POST", "/api/providers/yandex/import", body: ["track": track], timeout: 2) {
                tid = imp["trackId"] as? String
            } else { tid = nil }
            if let tid, !excluding.contains(tid), seen.insert(tid).inserted, (NativeShellStore.shared?.reaction(tid) ?? 0) >= 0 {
                picked.append(Entry(entryId: UUID().uuidString, trackId: tid, yandexId: yid, yandexSessionId: sid, yandexBatchId: batchId, yandexOwner: owner))
            }
        }
        return picked
    }

    private var yandexFeedbackFrom: String {
        yandexStationSeed?.hasPrefix("artist:") == true ? "mobile-artist-radio" : "mobile-radio-user-onyourwave"
    }

    private func rememberYandexEntries(_ newEntries: [Entry]) {
        var added = false
        for id in newEntries.compactMap(\.yandexId) where !id.isEmpty && !yandexQueueIds.contains(id) {
            yandexQueueIds.append(id)
            added = true
        }
        if yandexQueueIds.count > 60 {
            yandexQueueIds = Array(yandexQueueIds.suffix(60))
            added = true
        }
        if added {
            UserDefaults.standard.set(yandexQueueIds, forKey: Self.yandexQueueKey)
        }
    }

    /// A bulk library action must not search the whole queue or schedule a
    /// task per unrelated track. Preserve current-entry and account precedence.
    func sendYandexLikeFeedback(_ ids: [String]) {
        guard waveSource == "yandex", !ids.isEmpty else { return }
        var wanted = Set(ids)
        var matched: [String: Entry] = [:]
        if let currentEntry, wanted.remove(currentEntry.trackId) != nil {
            matched[currentEntry.trackId] = currentEntry
        }
        for entry in entries {
            if wanted.isEmpty { break }
            if wanted.remove(entry.trackId) != nil { matched[entry.trackId] = entry }
        }
        for id in ids {
            guard let entry = matched.removeValue(forKey: id) else { continue }
            sendYandexReactionFeedback(trackId: id, value: 1, entry: entry)
        }
    }

    @MainActor func sendYandexReactionFeedback(trackId: String, value: Int, entry: Entry? = nil) {
        guard waveSource == "yandex", value == 1 || value == -1 else { return }
        let matched = entry ?? (currentEntry?.trackId == trackId ? currentEntry : entries.first(where: { $0.trackId == trackId }))
        guard let matched, matched.yandexOwner == yandexAccountRevision, let yid = matched.yandexId, !yid.isEmpty,
              let sid = matched.yandexSessionId ?? yandexSessionId, !sid.isEmpty else { return }
        sendYandexFeedback(sessionId: sid, batchId: matched.yandexBatchId, event: [
            "type": value == 1 ? "like" : "dislike",
            "trackId": yid,
            "from": yandexFeedbackFrom,
        ])
    }

    private func sendYandexFeedback(sessionId: String, batchId: String?, event: [String: Any]) {
        var body: [String: Any] = ["sessionId": sessionId, "event": event]
        if let batchId, !batchId.isEmpty { body["batchId"] = batchId } else { body["batchId"] = NSNull() }
        let owner = yandexAccountRevision
        Task {
            guard owner == yandexAccountRevision else { return }
            _ = try? await NativeServerApp.request("POST", "/api/providers/yandex/feedback", body: body)
        }
    }

    private func stopPlayback() {
        cancelCatalogTail()
        revision &+= 1
        startingRevision = nil
        syncTask?.cancel()
        windowContinuation = nil
        waveRequestId &+= 1
        waveLoading = false
        waveSource = nil
        waveOfflineOnly = false
        finishPlay(reason: "stop")
        sessionId = nil
        NativeMixHost.shared.stop { _ in }
        saveQueueState(position: 0)
        onStateChange?()
    }

    private func beginPlay(_ entry: Entry) {
        activePlaySerial = NativeMixHost.shared.playReceipt(for: entry.entryId)?.serial
        activePlayEntry = entry
        recordRecentTrack(entry.trackId)
        if entry.yandexOwner == yandexAccountRevision, let sid = entry.yandexSessionId, !sid.isEmpty, let yid = entry.yandexId, !yid.isEmpty {
            sendYandexFeedback(sessionId: sid, batchId: entry.yandexBatchId, event: ["type": "trackStarted", "trackId": yid, "from": yandexFeedbackFrom])
        }
        let tid = entry.trackId, ctx = context.type
        activePlayRecord = Task {
            let res = try? await NativeServerApp.request("POST", "/api/plays", body: ["trackId": tid, "context": ctx])
            return res?["id"] as? Int
        }
    }

    private func recordRecentTrack(_ trackId: String) {
        let track = NativeShellStore.shared?.byId[trackId]
        let existing = recentHistory.first(where: { $0.trackId == trackId })
        let title = track?.title ?? existing?.title ?? "Трек"
        let artist = track?.artist ?? existing?.artist ?? ""
        let cover = track?.cover ?? existing?.cover
        let item = RecentTrack(trackId: trackId, title: title, artist: artist, cover: cover, playedAt: Date().timeIntervalSince1970)
        recentHistory.removeAll { $0.trackId == trackId }
        recentHistory.insert(item, at: 0)
        if recentHistory.count > 6 {
            recentHistory = Array(recentHistory.prefix(6))
        }
        persistRecentHistory()
    }

    private func persistRecentHistory() {
        if let data = try? JSONEncoder().encode(recentHistory) {
            UserDefaults.standard.set(data, forKey: Self.recentHistoryKey)
        }
    }

    private func finishPlay(reason: String) {
        let finishedEntry = activePlayEntry
        let playedSec = activePlaySerial.flatMap { serial in
            finishedEntry.flatMap { NativeMixHost.shared.playReceipt(for: $0.entryId, serial: serial)?.seconds }
        } ?? 0
        activePlaySerial = nil
        activePlayEntry = nil
        if let finishedEntry, finishedEntry.yandexOwner == yandexAccountRevision, let sid = finishedEntry.yandexSessionId, !sid.isEmpty, let yid = finishedEntry.yandexId, !yid.isEmpty {
            let type: String?
            if reason == "skip" { type = "skip" }
            else if reason == "transition" || reason == "finished" || playedSec >= 30 { type = "trackFinished" }
            else { type = nil }
            if let type {
                sendYandexFeedback(sessionId: sid, batchId: finishedEntry.yandexBatchId, event: [
                    "type": type,
                    "trackId": yid,
                    "totalPlayedSeconds": Int(playedSec.rounded()),
                    "from": yandexFeedbackFrom,
                ])
            }
        }
        guard let record = activePlayRecord else { return }
        activePlayRecord = nil
        let ms = Int((playedSec * 1000).rounded())
        Task {
            guard let id = await record.value else { return }
            _ = try? await NativeServerApp.request("PATCH", "/api/plays/\(id)", body: ["playedMs": ms, "endReason": reason])
        }
    }

    private func saveQueueState(position: Double? = nil) {
        // The embedded store accepts at most 5,000 items. Keep the current entry
        // and its neighbours together; never attach its position to a clamped ID.
        let limit = 5_000
        let first = min(max(0, entries.count - limit), max(0, index - limit / 2))
        let window = entries.dropFirst(first).prefix(limit)
        let items: [[String: Any]] = window.map { [
            "entryId": $0.entryId,
            "trackId": $0.trackId,
            "origin": isWave ? "wave" : "user",
        ] }
        if let basis = waveBasis, let raw = try? JSONEncoder().encode(basis) {
            if UserDefaults.standard.data(forKey: Self.basisKey) != raw {
                UserDefaults.standard.set(raw, forKey: Self.basisKey)
            }
        } else if UserDefaults.standard.object(forKey: Self.basisKey) != nil {
            UserDefaults.standard.removeObject(forKey: Self.basisKey)
        }
        var ctx: [String: Any] = ["type": context.type, "label": upcomingLabel]
        if let cid = context.id { ctx["id"] = cid }
        let currentPos = position ?? (NativeMixHost.shared.active
            ? max(0.0, (NativeMixHost.shared.snapshot["position"] as? NSNumber)?.doubleValue ?? 0)
            : max(0.0, restoredPosition))
        var body: [String: Any] = [
            "items": items,
            "index": max(0, min(items.count - 1, index - first)),
            "position": currentPos,
            "context": ctx,
            "shuffle": shuffle,
            "repeat": repeatMode,
            "volume": 1.0,
            "waveOfflineOnly": waveOfflineOnly,
        ]
        if let originalOrder {
            body["unshuffledEntryIds"] = NativeMixTimeline.restoredOrder(originalOrder, available: window.map(\.entryId))
        }
        Task { _ = try? await NativeServerApp.request("PUT", "/api/queue", body: body) }
    }

    private func resolveUploadSources(_ items: [[String: Any]], sessionId sid: String) async throws -> [[String: Any]] {
        var out = items
        for i in out.indices {
            try Task.checkCancellation()
            if let tid = out[i]["trackId"] as? String, ((out[i]["duration"] as? NSNumber)?.doubleValue ?? 0) <= 0,
               let d = NativeShellStore.shared?.byId[tid]?.duration, d > 0 {
                out[i]["duration"] = d
            }
            guard let source = out[i]["source"] as? [String: Any], source["kind"] as? String == "upload" else { continue }
            let tid = source["trackId"] as? String ?? (out[i]["trackId"] as? String ?? "")
            let url: URL? = (source["serverPath"] as? String).flatMap { NativeMediaLoader.sharedFile($0, root: NativeServerApp.root) }
                ?? NativeDownloadManager.shared.localFile(tid)
            guard let url else { continue }
            let reply: [String: Any]
            do { reply = try await hostReply { NativeMixHost.shared.sourceFromDownload(id: sid, file: url, completion: $0) } }
            catch {
                if items.count == 1 { throw error }
                continue
            }
            guard let key = reply["key"] as? Int else { continue }
            out[i]["source"] = ["kind": "local", "file": key]
            out[i]["file"] = key
        }
        return out.filter { ($0["source"] as? [String: Any])?["kind"] as? String != "upload" }
    }

    private func downloadedIds(for trackIds: [String]) -> [String] {
        trackIds.filter { NativeDownloadManager.shared.localFile(recordingID($0)) != nil }
    }

    private func hostReply(_ call: (@escaping NativeMixHost.Reply) -> Void) async throws -> [String: Any] {
        try await withCheckedThrowingContinuation { continuation in
            call { continuation.resume(with: $0) }
        }
    }
}
