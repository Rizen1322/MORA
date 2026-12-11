import Foundation
import Combine

@MainActor
final class LocalImportProgress: ObservableObject {
    struct State {
        let total: Int
        var completed = 0
        var isCancelling = false
    }

    @Published fileprivate(set) var state: State?
}

@MainActor
final class LocalLibrary: ObservableObject {
    @Published private(set) var tracks: [LocalTrack] = []
    @Published private(set) var importing = false
    @Published var error: String?
    private(set) var likedTracks: [LocalTrack] = []
    let importProgress = LocalImportProgress()
    let directory: URL
    private let archive: LocalLibraryArchive
    private var storageAvailable = true
    private var indices: [UUID: Int] = [:]
    private var importTask: Task<Void, Never>?

    init(directory: URL = URL.applicationSupportDirectory.appendingPathComponent("MORA", isDirectory: true)) {
        self.directory = directory
        archive = LocalLibraryArchive(directory: directory)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let loaded = try archive.load()
            publish(loaded, rebuildIndex: true)
        } catch {
            storageAvailable = false
            self.error = "Не удалось открыть медиатеку. Существующие файлы сохранены. \(error.localizedDescription)"
            return
        }
        do { try LocalImportBatch.discardInterrupted(in: directory, tracks: tracks) }
        catch { self.error = "Не удалось завершить очистку прерванного импорта: \(error.localizedDescription)" }
    }

    func url(for track: LocalTrack) -> URL { directory.appendingPathComponent(track.fileName) }
    func artworkURL(for track: LocalTrack) -> URL? { track.artworkName.map { directory.appendingPathComponent($0) } }
    func track(id: UUID) -> LocalTrack? { indices[id].map { tracks[$0] } }
    func isLiked(id: UUID) -> Bool { track(id: id)?.liked == true }

    func toggleLike(_ track: LocalTrack) {
        guard let index = indices[track.id], storageAvailable else { return }
        var updated = tracks
        updated[index].liked.toggle()
        do {
            try archive.save(updated)
            publish(updated)
        } catch { self.error = error.localizedDescription }
    }

    func startImport(_ urls: [URL]) {
        guard !urls.isEmpty, !importing, storageAvailable else { return }
        importing = true
        importProgress.state = .init(total: urls.count)
        importTask = Task { await runImport(urls) }
    }

    func cancelImport() {
        importProgress.state?.isCancelling = true
        importTask?.cancel()
    }

    private func runImport(_ urls: [URL]) async {
        defer {
            importTask = nil
            importProgress.state = nil
            importing = false
        }
        let batch: LocalImportBatch
        do { batch = try LocalImportBatch(library: directory) }
        catch {
            self.error = "Не удалось начать импорт: \(error.localizedDescription)"
            return
        }
        var prepared: [LocalTrack] = []
        var failures: [String] = []
        for url in urls {
            if Task.isCancelled { break }
            do { prepared.append(try await LocalAudioImport.copy(from: url, into: batch.staging)) }
            catch {
                if Task.isCancelled || error is CancellationError { break }
                failures.append("\(url.lastPathComponent): \(error.localizedDescription)")
            }
            importProgress.state?.completed += 1
        }
        if !prepared.isEmpty {
            do {
                let updated = try batch.commit(prepared, existing: tracks)
                publish(updated, rebuildIndex: true)
            } catch {
                failures.append("Не удалось сохранить импорт: \(error.localizedDescription)")
            }
        }
        do { try batch.discard(referenced: Set(tracks.flatMap(LocalImportBatch.fileNames))) }
        catch { failures.append("Не удалось очистить временные файлы: \(error.localizedDescription)") }
        if !failures.isEmpty { error = failures.joined(separator: "\n") }
    }

    private func publish(_ updated: [LocalTrack], rebuildIndex: Bool = false) {
        if rebuildIndex {
            indices = Dictionary(updated.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { first, _ in first })
        }
        likedTracks = updated.filter(\.liked)
        tracks = updated
    }
}
