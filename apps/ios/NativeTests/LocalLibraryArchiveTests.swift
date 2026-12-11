import XCTest
@testable import MORACore

final class LocalLibraryArchiveTests: XCTestCase {
    func testBatchPublishesTracksOnceInNewestFirstOrderAndKeepsLikes() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mora-library-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let batch = try LocalImportBatch(library: directory)
        let archive = LocalLibraryArchive(directory: directory)
        let existing = makeTrack(liked: true)
        let first = makeTrack()
        let second = makeTrack()
        try archive.save([existing])
        for track in [first, second] {
            try Data(track.title.utf8).write(to: batch.staging.appendingPathComponent(track.fileName))
        }

        XCTAssertEqual(try archive.load(), [existing])
        let result = try batch.commit([first, second], existing: [existing])
        XCTAssertEqual(result, [second, first, existing])
        XCTAssertEqual(try archive.load(), result)
        try LocalImportBatch.discardInterrupted(in: directory, tracks: result)
        for track in [first, second] {
            XCTAssertTrue(FileManager.default.fileExists(atPath: directory.appendingPathComponent(track.fileName).path))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: batch.staging.path))
    }

    func testInterruptedCommitRemovesOnlyUncommittedPromotedFiles() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mora-library-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let batch = try LocalImportBatch(library: directory)
        let orphan = makeTrack()
        let collision = makeTrack()
        try LocalLibraryArchive(directory: batch.staging).save([orphan, collision])
        try Data().write(to: batch.staging.appendingPathComponent(collision.fileName))
        let orphanFile = directory.appendingPathComponent(orphan.fileName)
        let unrelatedFile = directory.appendingPathComponent(collision.fileName)
        try Data().write(to: orphanFile)
        try Data("unrelated".utf8).write(to: unrelatedFile)

        try LocalImportBatch.discardInterrupted(in: directory, tracks: [])

        XCTAssertFalse(FileManager.default.fileExists(atPath: orphanFile.path))
        XCTAssertEqual(try Data(contentsOf: unrelatedFile), Data("unrelated".utf8))
        XCTAssertFalse(FileManager.default.fileExists(atPath: batch.staging.path))
    }

    private func makeTrack(liked: Bool = false) -> LocalTrack {
        let id = UUID()
        return LocalTrack(id: id, fileName: "\(id.uuidString).m4a", title: id.uuidString,
                          artist: "Test", duration: 30, artworkName: nil, liked: liked)
    }
}
