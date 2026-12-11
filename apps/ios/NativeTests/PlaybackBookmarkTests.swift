import XCTest
@testable import MORACore

final class PlaybackBookmarkTests: XCTestCase {
    func testRoundTripPreservesQueueOrderDuplicatesAndPosition() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mora-bookmark-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let id = UUID()
        let bookmark = PlaybackBookmark(queue: [id, UUID(), id], index: 2, position: 73.25)
        let store = PlaybackBookmarkStore(directory: directory)
        XCTAssertNil(try store.load())
        try store.saveQueue(bookmark, revision: UUID())
        XCTAssertEqual(try store.load(), bookmark)
    }

    func testInvalidWriteDoesNotOverwritePreviousBookmark() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mora-bookmark-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = PlaybackBookmarkStore(directory: directory)
        let original = PlaybackBookmark(queue: [UUID()], index: 0, position: 42)
        try store.saveQueue(original, revision: UUID())
        XCTAssertThrowsError(try store.saveQueue(PlaybackBookmark(queue: original.queue, index: 5, position: 0), revision: UUID()))
        XCTAssertEqual(try store.load(), original)
    }

    func testCorruptFileIsReportedAndPreserved() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mora-bookmark-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent("playback.json")
        let invalid = Data("broken archive".utf8)
        try invalid.write(to: file)
        XCTAssertThrowsError(try PlaybackBookmarkStore(directory: directory).load())
        XCTAssertEqual(try Data(contentsOf: file), invalid)
    }

    func testRejectsInvalidBoundsAndUnknownVersion() {
        XCTAssertThrowsError(try PlaybackBookmark(queue: [], index: 0, position: 0).validate())
        XCTAssertThrowsError(try PlaybackBookmark(queue: [UUID()], index: -1, position: 0).validate())
        XCTAssertThrowsError(try PlaybackBookmark(queue: [UUID()], index: 0, position: -.infinity).validate())
        XCTAssertThrowsError(try PlaybackBookmark(queue: [UUID()], index: 0, position: -1).validate())
        var future = PlaybackBookmark(queue: [UUID()], index: 0, position: 0)
        future.version = 2
        XCTAssertThrowsError(try future.validate())
    }

    func testLargeQueueKeepsDuplicatesAndPositionWritesLeaveQueueIntact() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mora-bookmark-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = PlaybackBookmarkStore(directory: directory)
        let revision = UUID()
        let ids = (0..<10_001).map { _ in UUID() }
        let queue = ids + [ids[0]]
        try store.saveQueue(PlaybackBookmark(queue: queue, index: 0, position: 0), revision: revision)
        let file = directory.appendingPathComponent("playback-queue.json")
        let bytes = try Data(contentsOf: file)
        try store.savePosition(21, index: queue.count - 1, revision: revision)
        XCTAssertEqual(try Data(contentsOf: file), bytes)
        XCTAssertEqual(try store.load(), PlaybackBookmark(queue: queue, index: queue.count - 1, position: 21))
    }

    func testLegacyBookmarkRestoresAndAnOldPositionCannotReplaceNewQueue() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mora-bookmark-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let legacy = PlaybackBookmark(queue: [UUID()], index: 0, position: 12)
        let file = directory.appendingPathComponent("playback.json")
        let bytes = try JSONEncoder().encode(legacy)
        try bytes.write(to: file)
        let store = PlaybackBookmarkStore(directory: directory)
        XCTAssertEqual(try store.load(), legacy)
        let oldRevision = UUID()
        try store.saveQueue(legacy, revision: oldRevision)
        try store.savePosition(19, index: 0, revision: oldRevision)
        let current = PlaybackBookmark(queue: [UUID()], index: 0, position: 4)
        try store.saveQueue(current, revision: UUID())
        XCTAssertEqual(try store.load(), current)
        XCTAssertEqual(try Data(contentsOf: file), bytes)
    }

    func testDamagedPositionReportsErrorAndRestoresQueueCheckpoint() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mora-bookmark-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = PlaybackBookmarkStore(directory: directory)
        let original = PlaybackBookmark(queue: [UUID()], index: 0, position: 42)
        try store.saveQueue(original, revision: UUID())
        let file = directory.appendingPathComponent("playback-position.json")
        try Data("damaged position".utf8).write(to: file)
        var reported = false
        XCTAssertEqual(try store.load { _ in reported = true }, original)
        XCTAssertTrue(reported)
    }
}
