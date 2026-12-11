import Foundation

struct PlaybackBookmark: Codable, Equatable {
    var version = 1
    let queue: [UUID]
    let index: Int
    let position: Double

    func validate() throws {
        guard version == 1, queue.indices.contains(index), Self.validPosition(position) else {
            throw CocoaError(.fileReadCorruptFile)
        }
    }

    static func validPosition(_ position: Double) -> Bool {
        position.isFinite && position >= 0 && position <= 86400
    }
}

struct PlaybackBookmarkStore {
    private struct QueueArchive: Codable {
        let version: Int
        let revision: UUID
        let bookmark: PlaybackBookmark
    }
    private struct PositionArchive: Codable {
        let version: Int
        let revision: UUID
        let index: Int
        let position: Double
    }

    private let directory: URL
    init(directory: URL) { self.directory = directory }

    func load(onPositionError: (Error) -> Void = { _ in }) throws -> PlaybackBookmark? {
        guard let queue = try read(QueueArchive.self, from: "playback-queue.json") else {
            let legacy = try read(PlaybackBookmark.self, from: "playback.json")
            try legacy?.validate()
            return legacy
        }
        guard queue.version == 1 else { throw CocoaError(.fileReadCorruptFile) }
        try queue.bookmark.validate()
        do {
            if let position = try read(PositionArchive.self, from: "playback-position.json"),
               position.revision == queue.revision {
                guard position.version == 1, queue.bookmark.queue.indices.contains(position.index),
                      PlaybackBookmark.validPosition(position.position) else { throw CocoaError(.fileReadCorruptFile) }
                return PlaybackBookmark(queue: queue.bookmark.queue, index: position.index, position: position.position)
            }
        } catch { onPositionError(error) }
        return queue.bookmark
    }

    // The queue contains a usable initial position even if writing the next position is interrupted.
    func saveQueue(_ bookmark: PlaybackBookmark, revision: UUID) throws {
        try bookmark.validate()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try write(QueueArchive(version: 1, revision: revision, bookmark: bookmark), to: "playback-queue.json")
    }

    func savePosition(_ position: Double, index: Int, revision: UUID) throws {
        guard index >= 0, PlaybackBookmark.validPosition(position) else { throw CocoaError(.fileReadCorruptFile) }
        try write(PositionArchive(version: 1, revision: revision, index: index, position: position), to: "playback-position.json")
    }

    private func read<Value: Decodable>(_ type: Value.Type, from name: String) throws -> Value? {
        let bytes: Data
        do { bytes = try Data(contentsOf: directory.appendingPathComponent(name)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
        return try JSONDecoder().decode(type, from: bytes)
    }

    private func write<Value: Encodable>(_ value: Value, to name: String) throws {
        try JSONEncoder().encode(value).write(to: directory.appendingPathComponent(name), options: .atomic)
    }
}
