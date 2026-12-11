import Foundation

struct LocalLibraryArchive {
    private struct Archive: Codable {
        let version: Int
        let tracks: [LocalTrack]
    }

    private let file: URL

    init(directory: URL) {
        file = directory.appendingPathComponent("library.json")
    }

    func load() throws -> [LocalTrack] {
        let bytes: Data
        do { bytes = try Data(contentsOf: file) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return [] }
        let archive = try JSONDecoder().decode(Archive.self, from: bytes)
        guard archive.version == 1, archive.tracks.allSatisfy({
            $0.fileName.hasPrefix($0.id.uuidString + ".") &&
            $0.fileName == URL(fileURLWithPath: $0.fileName).lastPathComponent &&
            $0.duration.isFinite && $0.duration > 0 &&
            ($0.artworkName == nil || $0.artworkName == "\($0.id.uuidString)-cover.img")
        }) else { throw CocoaError(.fileReadCorruptFile) }
        return archive.tracks
    }

    func save(_ tracks: [LocalTrack]) throws {
        try JSONEncoder().encode(Archive(version: 1, tracks: tracks)).write(to: file, options: .atomic)
    }
}

struct LocalImportBatch {
    let staging: URL
    private let library: URL

    private static func stagingRoot(in library: URL) -> URL {
        library.appendingPathComponent(".mora-imports", isDirectory: true)
    }

    init(library: URL) throws {
        self.library = library
        staging = Self.stagingRoot(in: library).appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
    }

    private init(library: URL, staging: URL) {
        self.library = library
        self.staging = staging
    }

    func commit(_ prepared: [LocalTrack], existing: [LocalTrack]) throws -> [LocalTrack] {
        let updated = Array(prepared.reversed()) + existing
        // Record ownership before promoting any file so an interrupted commit can be rolled back.
        try LocalLibraryArchive(directory: staging).save(prepared)
        for name in prepared.flatMap(Self.fileNames) {
            try FileManager.default.moveItem(at: staging.appendingPathComponent(name), to: library.appendingPathComponent(name))
        }
        try LocalLibraryArchive(directory: library).save(updated)
        return updated
    }

    func discard(referenced: Set<String>) throws {
        let files = FileManager.default
        let journal = try LocalLibraryArchive(directory: staging).load()
        for name in journal.flatMap(Self.fileNames) where !referenced.contains(name) {
            // A staged file still present was never moved, so it cannot own the destination.
            if !files.fileExists(atPath: staging.appendingPathComponent(name).path) {
                try Self.removeIfPresent(library.appendingPathComponent(name))
            }
        }
        try Self.removeIfPresent(staging)
    }

    static func discardInterrupted(in library: URL, tracks: [LocalTrack]) throws {
        let flags: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey]
        let entries: [URL]
        do {
            let root = stagingRoot(in: library)
            let values = try root.resourceValues(forKeys: flags)
            guard values.isDirectory == true, values.isSymbolicLink != true else { return }
            entries = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(flags))
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { return }

        let referenced = Set(tracks.flatMap(fileNames))
        for entry in entries where UUID(uuidString: entry.lastPathComponent) != nil {
            let values = try entry.resourceValues(forKeys: flags)
            guard values.isDirectory == true, values.isSymbolicLink != true else { continue }
            try LocalImportBatch(library: library, staging: entry).discard(referenced: referenced)
        }
    }

    static func fileNames(_ track: LocalTrack) -> [String] {
        [track.fileName] + (track.artworkName.map { [$0] } ?? [])
    }

    private static func removeIfPresent(_ url: URL) throws {
        do { try FileManager.default.removeItem(at: url) }
        catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {}
    }
}
