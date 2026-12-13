import SwiftUI

struct NativeDownloadsView: View {
    private struct AnalysisStatus: Equatable {
        var total = 0
        var done = 0
        var running = 0
        var queued = 0
        var error = 0
        var isWorking: Bool { running > 0 || queued > 0 }
    }

    @EnvironmentObject private var store: NativeShellStore
    @ObservedObject private var themeManager = MoraThemeManager.shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var downloads = NativeDownloadsState()
    @State private var analysis: AnalysisStatus?
    @State private var section = "music"
    @State private var analyzingBatch = false
    @State private var error: String?
    @State private var actionError: String?
    @State private var busy = false
    @State private var refreshing = false
    @State private var pollEpoch = 0
    @State private var confirmation: Confirmation?
    private enum Confirmation: Identifiable {
        case clear, remove(NativeTrack), cancel(NativeDownloadsState.Job)
        var id: String {
            switch self { case .clear: return "clear"; case .remove(let track): return "remove:" + track.id; case .cancel(let job): return "cancel:" + job.identity }
        }
    }
    private var pinned: [NativeTrack] { downloads.downloaded(in: store.library, byId: store.byId) }
    private var own: [NativeTrack] { NativeDownloadsState.own(in: store.library) }

    var body: some View {
        let saved = section == "music" ? pinned : []
        let files = section == "music" ? own : []
        List {
            MoraSwipePicker(choices: [("music", "Музыка"), ("jobs", "Очередь"), ("space", "Хранилище")], selection: $section)
                .listRowBackground(Color.clear).listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets())
            if let error = actionError ?? error {
                Section {
                    Text(error).foregroundStyle(.red)
                    Button("Повторить") { actionError = nil; Task { await refresh() } }
                }.listRowBackground(Color.moraSurface)
            }
            if section == "music" {
                if !downloads.active.isEmpty {
                    Button { section = "jobs" } label: {
                        Label("В очереди · \(downloads.active.count)", systemImage: "arrow.down.circle")
                    }.listRowBackground(Color.clear)
                }
                Section {
                    Button { perform { try await downloadLiked() } } label: {
                        Label("Скачать всё любимое", systemImage: "heart.fill")
                    }
                    .disabled(busy)
                    .accessibilityIdentifier("native-downloads-liked")
                    Button { perform { try await downloadWaveForTrip() } } label: {
                        Label("Волна в дорогу · 20 треков", systemImage: "waveform.badge.plus")
                    }
                    .disabled(busy)
                    .accessibilityIdentifier("native-downloads-wave")
                } footer: { Text("Скачанные треки играют без интернета. Настройка Wi-Fi применяется к системным фоновым загрузкам.") }
                    .listRowBackground(Color.moraSurface)
                Section {
                    if saved.isEmpty {
                        Text(files.isEmpty ? "Пока пусто. В меню трека или результата поиска выберите «Скачать»." : "Скачанных из сети пока нет — свои файлы ниже.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(Array(saved.enumerated()), id: \.element.id) { index, track in
                        HStack {
                            NativeTrackRow(track: track) { store.play(saved, at: index, type: "library", label: "Загрузки") }
                            Button(role: .destructive) { confirmation = .remove(track) } label: {
                                Image(systemName: "trash").frame(width: 44, height: 44)
                            }
                            .buttonStyle(.borderless)
                            .disabled(busy)
                            .accessibilityLabel("Удалить загрузку: " + track.title)
                        }
                    }
                } header: { Text("Скачано · \(saved.count)") }
                    .listRowBackground(Color.clear).listRowSeparator(.hidden)
                if !files.isEmpty {
                    Section {
                        ForEach(Array(files.enumerated()), id: \.element.id) { index, track in
                            NativeTrackRow(track: track) { store.play(files, at: index, type: "library", label: "Свои файлы") }
                        }
                    } header: { Text("Свои файлы · \(files.count)") }
                    footer: { Text("Файлы из «Файлов» и импорта сохранены внутри приложения. Убрать трек из медиатеки можно в его меню.") }
                        .listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
            } else if section == "jobs" {
                if downloads.active.isEmpty {
                    ContentUnavailableView("Очередь пуста", systemImage: "arrow.down.to.line")
                        .listRowBackground(Color.clear)
                }
                if !downloads.active.isEmpty {
                    Section("Скачивается") {
                        ForEach(downloads.active, id: \.identity) { job in jobRow(job) }
                    }.listRowBackground(Color.moraSurface)
                }
            } else {
                if let usage = downloads.usage {
                    Section {
                        VStack(alignment: .leading, spacing: 4) {
                            LabeledContent("Скачанное", value: NativeDownloadsState.space(usage.pinnedBytes + downloads.nativeBytes))
                            Text("Не удаляется автоматически").font(.caption).foregroundStyle(.secondary)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            LabeledContent("Кэш прослушанного", value: NativeDownloadsState.space(usage.cacheBytes))
                            Text("Старое удаляется само, когда превышен предел. Текущий и следующий трек защищены.")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Picker("Предел кэша", selection: Binding(
                            get: { Int((usage.limitBytes / (1024 * 1024)).rounded()) },
                            set: { value in perform { _ = try await NativeServerApp.request("PUT", "/api/downloads/settings", body: ["cacheLimitMb": value]) } })) {
                            ForEach(cacheLimits(usage), id: \.self) { value in Text(NativeDownloadsState.space(Double(value) * 1024 * 1024)).tag(value) }
                        }.disabled(busy)
                        Button("Очистить кэш", role: .destructive) { confirmation = .clear }
                            .disabled(busy)
                            .accessibilityIdentifier("native-downloads-clear-cache")
                    } header: { Text("Место на диске") }
                    footer: { if let free = usage.freeBytes { Text("Свободно на диске: " + NativeDownloadsState.space(free)) } }
                        .listRowBackground(Color.moraSurface)
                } else if error == nil { ProgressView("Загрузка сведений о месте на диске…").listRowBackground(Color.clear) }
                if let analysis, analysis.total > 0 {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Label("Анализ аудио и BPM", systemImage: "waveform.and.magnifyingglass")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(Color.moraTextPrimary)
                                Spacer()
                                Text("\(analysis.done) / \(analysis.total)")
                                    .font(.caption.monospacedDigit().weight(.bold))
                                    .foregroundStyle(Color.moraMint)
                            }
                            ProgressView(value: Double(min(analysis.done, analysis.total)), total: Double(max(1, analysis.total)))
                                .tint(.moraMint)
                            HStack(spacing: 10) {
                                Text(analysis.isWorking
                                     ? "Анализируется… В работе: \(analysis.running + analysis.queued)"
                                     : (analysis.done >= analysis.total ? "Все треки проанализированы" : "Осталось проанализировать: \(max(0, analysis.total - analysis.done))"))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                Spacer()
                                if analysis.done < analysis.total || analysis.isWorking {
                                    Button {
                                        Task { await startBatchAnalysis() }
                                    } label: {
                                        HStack(spacing: 4) {
                                            if analyzingBatch { ProgressView().controlSize(.mini) }
                                            Text("Проанализировать всё")
                                                .font(.caption.weight(.semibold))
                                        }
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(.moraMint)
                                    .foregroundStyle(Color.moraOnMint)
                                    .disabled(analyzingBatch || busy)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                    } header: { Text("Анализ для AutoMix") }
                        .listRowBackground(Color.moraSurface)
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Color.moraBackground)
        .tint(Color.moraMint)
        .navigationTitle("Загрузки")
        .animation(reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.87), value: section)
        .toolbar {
            if busy { ToolbarItem(placement: .topBarTrailing) { ProgressView() } }
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: downloads.active.count)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: saved.count)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: downloads.usage != nil)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: error)
        .accessibilityIdentifier("native-downloads-screen")
        .refreshable { await refresh() }
        .task(id: "\(pollEpoch)|\(scenePhase == .active)") {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await refresh()
                if downloads.active.isEmpty && analysis?.isWorking != true { break }
                do { try await Task.sleep(for: .seconds(2)) } catch { break }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NativeDownloadManager.changed)) { _ in
            let wasEmpty = downloads.active.isEmpty
            updateNative()
            if wasEmpty && !downloads.active.isEmpty { pollEpoch &+= 1 }
        }
        .confirmationDialog(
            confirmationTitle,
            isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }),
            titleVisibility: .visible,
            presenting: confirmation
        ) { action in
            switch action {
            case .clear:
                Button("Очистить", role: .destructive) { perform { try await clearCache() } }
                Button("Отмена", role: .cancel) {}
            case .remove(let track):
                Button("Удалить", role: .destructive) { perform { try await remove(track) } }
                Button("Отмена", role: .cancel) {}
            case .cancel(let job):
                Button("Отменить загрузку", role: .destructive) { perform { try await act(job, "cancel") } }
                Button("Продолжить", role: .cancel) {}
            }
        } message: { action in
            switch action {
            case .clear:
                Text("Скачанное и свои файлы сохранятся. Текущий и следующий трек защищены.")
            case .remove(let track):
                Text("«\(track.title)» останется в медиатеке. Для сетевого трека может понадобиться интернет.")
            case .cancel(let job):
                Text(job.title)
            }
        }
    }

    private var confirmationTitle: String {
        switch confirmation {
        case .clear: return "Очистить кэш?"
        case .remove: return "Удалить загрузку?"
        case .cancel: return "Отменить загрузку?"
        case nil: return ""
        }
    }

    private func cacheLimits(_ usage: NativeDownloadsState.Usage) -> [Int] {
        Array(Set([512, 1024, 2048, 5120, 10240, 20480, Int((usage.limitBytes / (1024 * 1024)).rounded())])).sorted()
    }
    private func jobRow(_ job: NativeDownloadsState.Job) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(job.title.isEmpty ? "Трек" : job.title).font(.headline)
            Text(job.status + (job.state == "downloading" ? " · \(Int(job.progress * 100))%" : ""))
                .font(.subheadline).foregroundStyle(job.state == "failed" ? Color.red : Color.secondary)
            if job.state == "downloading" {
                ProgressView(value: job.progress)
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: job.progress)
                    .accessibilityValue("\(Int(job.progress * 100))%")
            }
            if job.totalBytes > 0 {
                Text("\(NativeDownloadsState.space(job.bytes)) / \(NativeDownloadsState.space(job.totalBytes))" +
                     (job.eta.map { " · осталось " + NativePlayerTime.text($0) } ?? ""))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            HStack {
                if job.canPause { Button("Пауза", systemImage: "pause") { perform { try await act(job, "pause") } }.disabled(busy) }
                if job.canRetry {
                    Button(job.state == "paused" ? "Продолжить" : "Повторить", systemImage: "arrow.clockwise") {
                        perform { try await act(job, job.state == "paused" ? "resume" : "retry") }
                    }.disabled(busy)
                }
                Spacer()
                Button("Отменить", systemImage: "xmark", role: .destructive) { confirmation = .cancel(job) }.disabled(busy)
            }.buttonStyle(.borderless)
        }.padding(.vertical, 6).accessibilityIdentifier("native-download-job-" + job.identity)
    }
    @MainActor private func updateNative() {
        do { try downloads.receiveNative(NativeDownloadManager.shared.list()) }
        catch { self.error = error.localizedDescription }
    }
    @MainActor private func refresh() async {
        guard !refreshing, !busy else { return }
        refreshing = true; defer { refreshing = false }
        updateNative()
        do {
            let response = try await NativeServerApp.request("GET", "/api/downloads")
            try Task.checkCancellation()
            try downloads.receive(response); error = nil
        } catch is CancellationError {} catch { self.error = error.localizedDescription }
        if let st = try? await NativeServerApp.request("GET", "/api/analysis/status") {
            let next = AnalysisStatus(
                total: (st["total"] as? NSNumber)?.intValue ?? 0,
                done: (st["done"] as? NSNumber)?.intValue ?? 0,
                running: (st["running"] as? NSNumber)?.intValue ?? 0,
                queued: (st["queued"] as? NSNumber)?.intValue ?? 0,
                error: (st["error"] as? NSNumber)?.intValue ?? 0
            )
            analysis = next
        }
    }
    @MainActor private func startBatchAnalysis() async {
        guard !analyzingBatch else { return }
        analyzingBatch = true
        defer { analyzingBatch = false }
        do {
            let res = try await NativeServerApp.request("POST", "/api/analysis/batch", body: ["mode": "missing"])
            let scheduled = (res["scheduled"] as? NSNumber)?.intValue ?? 0
            store.show(scheduled > 0 ? "Запущен анализ треков: \(scheduled)" : "Новых треков для анализа нет")
            pollEpoch &+= 1
            await refresh()
        } catch {
            actionError = error.localizedDescription
        }
    }
    @MainActor private func perform(_ work: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        Task { @MainActor in
            var failure: String?
            do { try await work() } catch { failure = error.localizedDescription }
            busy = false; updateNative(); store.refreshLibrary(); await refresh()
            actionError = failure
        }
    }
    @MainActor private func act(_ job: NativeDownloadsState.Job, _ action: String) async throws {
        if job.native {
            if job.canRetry && action != "cancel" && !NativeDownloadManager.shared.hasTask(job.id) {
                guard let id = job.trackId else { throw NativeDownloadsState.Failure(message: "Трек загрузки не найден") }
                try await add(id)
                if NativeDownloadManager.shared.jobs.contains(where: { $0.id == job.id && $0.state != .cancelled }) {
                    try NativeDownloadManager.shared.action(job.id, "cancel")
                }
            } else { try NativeDownloadManager.shared.action(job.id, action) }
        } else {
            _ = try await NativeServerApp.request("POST", "/api/downloads/\(NativeDownloadsState.component(job.id))/\(action)", body: [:])
        }
    }
    @MainActor private func downloadLiked() async throws {
        let available = Set(pinned.map(\.id))
        let ids = store.library.filter { $0.liked && $0.sourceKind == "remote" && !available.contains($0.id) }.map(\.id)
        let usage = ids.isEmpty ? nil : try await fetchUsage()
        var failed = 0
        var lastError = ""
        for id in ids {
            do { try await add(id, cachedUsage: usage) } catch { failed += 1; lastError = error.localizedDescription }
        }
        if failed > 0 { throw NativeDownloadsState.Failure(message: "Не удалось добавить загрузки: \(failed). \(lastError)") }
        store.show(ids.isEmpty ? "Эти треки уже на iPhone или не скачиваются" : "Добавлено загрузок: \(ids.count)")
    }
    @MainActor private func downloadWaveForTrip() async throws {
        var candidateIds: [String] = []
        var seen = Set<String>()
        func appendId(_ id: String) {
            guard !id.isEmpty, seen.insert(id).inserted else { return }
            candidateIds.append(id)
        }

        let qc = NativeQueueController.shared
        if qc.isWave {
            for entry in qc.entries.dropFirst(qc.index + 1) {
                appendId(entry.trackId)
            }
        }
        if let waveRes = try? await NativeServerApp.request("POST", "/api/wave/next", body: ["count": 20, "offline": false]),
           let picks = waveRes["picks"] as? [[String: Any]] {
            for pick in picks {
                if let id = pick["id"] as? String { appendId(id) }
            }
        }
        if store.ui.wave.yandex && !store.offline && candidateIds.count < 20 {
            if let yRes = try? await NativeServerApp.request("POST", "/api/providers/yandex/wave", body: ["count": 10]),
               let items = yRes["items"] as? [[String: Any]] {
                for item in items {
                    guard candidateIds.count < 20 else { break }
                    if let id = item["trackId"] as? String, !id.isEmpty {
                        appendId(id)
                    } else if let track = item["track"] as? [String: Any],
                              let imp = try? await NativeServerApp.request("POST", "/api/providers/yandex/import", body: ["track": track]),
                              let id = imp["trackId"] as? String {
                        appendId(id)
                    }
                }
            }
        }

        let alreadyDownloaded = Set(pinned.map(\.id))
            .union(Set(downloads.active.compactMap(\.trackId)))
        let targets = Array(candidateIds.filter { id in
            guard !alreadyDownloaded.contains(id) else { return false }
            if let track = store.byId[id] { return track.ok && !track.offline }
            return true
        }.prefix(20))

        let usage = targets.isEmpty ? nil : try? await fetchUsage()
        var added = 0
        for id in targets {
            do {
                try await add(id, cachedUsage: usage)
                added += 1
            } catch {
                if (try? await NativeServerApp.request("POST", "/api/downloads", body: ["trackId": id])) != nil {
                    added += 1
                }
            }
        }
        store.show(added > 0 ? "В загрузку добавлено треков: \(added)" : "Треки волны уже скачаны")
    }
    @MainActor private func fetchUsage() async throws -> NativeDownloadsState.Usage {
        let responseUsage = try await NativeServerApp.request("GET", "/api/downloads")
        guard let raw = responseUsage["usage"] as? [String: Any] else {
            throw NativeDownloadsState.Failure(message: "Не удалось проверить место для загрузки")
        }
        return try NativeDownloadsState.Usage(raw)
    }
    @MainActor private func add(_ id: String, cachedUsage: NativeDownloadsState.Usage? = nil) async throws {
        let response = try await NativeServerApp.request("POST", "/api/mobile/native-sources", body: [
            "entries": [["trackId": id, "entryId": UUID().uuidString, "file": 0]], "previousId": id])
        guard let items = response["items"] as? [[String: Any]], let item = items.first,
              let source = item["source"] as? [String: Any] else { throw NativeDownloadsState.Failure(message: "Источник загрузки недоступен") }
        let restored = !((source["substitutes"] as? [String])?.isEmpty ?? true)
        guard ["direct", "yandex"].contains(source["kind"] as? String ?? ""), !restored else {
            // A restored file is verified (format and duration) by the server downloader.
            _ = try await NativeServerApp.request("POST", "/api/downloads", body: ["trackId": id]); return
        }
        let usage: NativeDownloadsState.Usage
        if let cachedUsage { usage = cachedUsage }
        else { usage = try await fetchUsage() }
        let request = try await NativeMediaLoader(http: NativeMediaHTTP.sharedHTTPS).backgroundRequest(source, ticket: NativePreparationTicket())
        _ = try NativeDownloadManager.shared.add(trackId: id, title: item["title"] as? String ?? "Трек", artist: item["artist"] as? String ?? "",
            album: store.byId[id]?.album ?? "", duration: (item["duration"] as? NSNumber)?.doubleValue ?? 0,
            request: request, limit: Int64(min(1e12, usage.availableForNative)))
    }
    @MainActor private func remove(_ track: NativeTrack) async throws {
        try NativeDownloadManager.shared.remove(track.id)
        if store.byId[track.id] != nil {
            _ = try await NativeServerApp.request("DELETE", "/api/tracks/\(NativeDownloadsState.component(track.id))/download")
        }
    }
    @MainActor private func clearCache() async throws {
        let result = try await NativeServerApp.request("POST", "/api/downloads/clear-cache", body: [:])
        let removed = (result["removed"] as? NSNumber)?.intValue ?? 0
        store.show(removed > 0 ? "Удалено файлов: \(removed)" : "Нечего очищать")
    }
}
