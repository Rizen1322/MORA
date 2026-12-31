import Foundation

func reject(_ operation: () throws -> Void) {
    do { try operation(); fatalError("Unconfirmed reaction accepted") } catch {}
}

@MainActor func checkReactions() async throws {
    let suite = "mora.native-library-reactions.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    var outbox = NativeReactionOutbox(defaults: defaults)
    outbox.set("track", 1)
    precondition(NativeReactionOutbox(defaults: defaults).pending == ["track": 1])
    var sent: [(String, Int)] = []
    try await NativeLibraryReactions.drain(next: { outbox.pending.first.map { ($0.key, $0.value) } }, send: { id, value in
        sent.append((id, value))
        if sent.count == 1 {
            await Task.yield()
            // A newer gesture and a second track arrive while the first request is in flight.
            outbox.set("track", -1); outbox.set("other", 1)
        }
        try NativeLibraryReactions.validate(["ok": true, "value": value, "sync": ["status": "pending"]], value: value)
    }, acknowledge: { outbox.acknowledge($0, $1) })
    precondition(sent.count == 3 && sent[0].0 == "track" && sent[0].1 == 1)
    precondition(sent.contains { $0.0 == "track" && $0.1 == -1 })
    precondition(sent.contains { $0.0 == "other" && $0.1 == 1 })
    precondition(outbox.pending.isEmpty && NativeReactionOutbox(defaults: defaults).pending.isEmpty)

    outbox.set("track", 1)
    var acknowledged = false
    do {
        try await NativeLibraryReactions.drain(next: { outbox.pending.first.map { ($0.key, $0.value) } }, send: { _, _ in
            throw NativeLibraryReactions.Failure(message: "Сервер временно недоступен")
        }, acknowledge: { id, value in acknowledged = true; outbox.acknowledge(id, value) })
        fatalError("Failed reaction was acknowledged")
    } catch is NativeLibraryReactions.Failure {}
    precondition(!acknowledged && NativeReactionOutbox(defaults: defaults).pending == ["track": 1])
    outbox = NativeReactionOutbox(defaults: defaults)
    outbox.set("track", 0)
    try await NativeLibraryReactions.drain(next: { outbox.pending.first.map { ($0.key, $0.value) } }, send: { id, value in
        precondition(id == "track" && value == 0)
        // A failed remote sync does not undo the successful local SQLite write.
        try NativeLibraryReactions.validate(["ok": true, "value": value, "sync": ["status": "error"]], value: value)
    }, acknowledge: { outbox.acknowledge($0, $1) })
    precondition(NativeReactionOutbox(defaults: defaults).pending.isEmpty)

    let reactions = ["neutral": 0, "liked": 1, "disliked": -1]
    precondition(NativeLibraryReactions.toLike(["neutral", "neutral", "liked", "disliked", "unknown"], reaction: { reactions[$0] }) == ["neutral"])
    let oversizeID = String(repeating: "x", count: 513)
    defaults.set(["saved": 1, "corrupt": "value", oversizeID: -1, "": 0] as [String: Any], forKey:"mora.pendingReactions")
    outbox = NativeReactionOutbox(defaults: defaults)
    precondition(outbox.pending == ["saved": 1], "One bad item must not discard valid offline edits or block the queue")
    let tracks = (0..<108).map { index in NativeTrack(["id":"t\(index)", "reaction":index == 0 ? -1 : index == 1 ? 1 : 0])! }
    let known = Dictionary(uniqueKeysWithValues: tracks.map { ($0.id, $0.reaction) })
    let todo = NativeLibraryReactions.toLike(tracks.map(\.id) + ["t5", "missing", "", oversizeID]) { known[$0] }
    precondition(todo.count == 106 && todo.first == "t2" && todo.last == "t107")
    outbox.set(todo, 1)
    let restored = NativeReactionOutbox(defaults: defaults)
    precondition(restored.pending.count == 107 && restored.pending["saved"] == 1)
    let applied = NativeLibraryReactions.overlay(restored.pending, on: tracks)!
    precondition(applied.map(\.id) == tracks.map(\.id) && applied.first?.reaction == -1 && applied.filter(\.liked).count == 107)
    precondition(NativeLibraryReactions.overlay(restored.pending, on: applied) == nil, "Avoid publishing an identical library")
    outbox.set("t2", -1)
    outbox.acknowledge("t2", 1)
    precondition(NativeReactionOutbox(defaults: defaults).pending["t2"] == -1)
    var sentBulk = 0
    try await NativeLibraryReactions.drain(next: { outbox.pending.first.map { ($0.key, $0.value) } }, send: { _, value in
        try NativeLibraryReactions.validate(["ok": true, "value": value], value: value)
        sentBulk += 1
    }, acknowledge: { outbox.acknowledge($0, $1) })
    precondition(sentBulk == 107 && NativeReactionOutbox(defaults: defaults).pending.isEmpty)
    let escaped = try NativeLibraryReactions.path("id/with?query#%.")
    precondition(escaped == "/api/tracks/id%2Fwith%3Fquery%23%25%2E/reaction")
    reject { _ = try NativeLibraryReactions.path("") }
    reject { _ = try NativeLibraryReactions.path(String(repeating: "a", count: 513)) }
    let invalid: [[String: Any]] = [[:], ["ok": false, "value": 1], ["ok": 1, "value": 1], ["ok": true, "value": -1],
        ["ok": true, "value": true], ["ok": true, "value": 1.5]]
    for response in invalid {
        reject { try NativeLibraryReactions.validate(response, value: 1) }
    }
    print("Native reactions: durable outbox, rapid toggles, failure/retry, local ACK, bulk semantics and safe IDs passed")
}

try await checkReactions()
