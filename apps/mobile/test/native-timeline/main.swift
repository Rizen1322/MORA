import Foundation

let live: [String: Any] = ["active": true, "entryId": "b", "epoch": 2, "ownership": 4, "controlRevision": 3]
precondition(NativeMixTimeline.currentHostUpdate(live, latest: live))
for key in ["epoch", "ownership", "controlRevision", "entryId", "active"] {
    var late = live
    if key == "active" { late[key] = false }
    else if key == "entryId" { late[key] = "a" }
    else { late[key] = 1 }
    precondition(!NativeMixTimeline.currentHostUpdate(late, latest: live))
}
for action in ["seekto", "like", "dislike"] {
    let track: [String: Any] = ["trackId": "song", "entryId": "repeat"]
    precondition(NativeMixTimeline.acceptsCommand(action, time: 4, expectedEntry: "repeat", current: track))
    precondition(!NativeMixTimeline.acceptsCommand(action, time: 4, expectedEntry: "original", current: track))
    precondition(!NativeMixTimeline.acceptsCommand(action, time: 4, expectedEntry: "", current: track))
}
precondition(!NativeMixTimeline.acceptsCommand("seekto", time: 4, expectedEntry: nil, current: nil))
precondition(!NativeMixTimeline.acceptsCommand("seekto", time: .nan, expectedEntry: "b", current: live))
precondition(NativeMixTimeline.acceptsCommand("pause", time: nil, expectedEntry: nil, current: nil))
// A mix requested on the cover belongs to these occurrences, not just these songs.
let repeated: [String: Any] = ["entryId": "repeat", "trackId": "song"]
let replaced: [String: Any] = ["entryId": "other", "trackId": "song"]
let pair = ("b", "repeat")
let pending = NativeMixTarget(current: live, prepared: nil, loading: "repeat", expected: pair, manifest: nil)
precondition(pending?.matches(live, repeated) == true)
precondition(pending?.matches(live, replaced) == false)
precondition(pending?.matches(replaced, repeated) == false)
precondition(NativeMixTarget(current: live, prepared: repeated, loading: "later", expected: pair, manifest: nil) != nil)
precondition(NativeMixTarget(current: live, prepared: replaced, loading: nil, expected: pair, manifest: nil) == nil)
precondition(NativeMixTarget(current: live, prepared: nil, loading: "other", expected: pair, manifest: nil) == nil)
precondition(NativeMixTarget(current: live, prepared: nil, loading: nil, expected: pair, manifest: nil) != nil)
precondition(NativeMixTarget(current: replaced, prepared: repeated, loading: nil, expected: pair, manifest: nil) == nil)
precondition(NativeMixTarget(current: live, prepared: nil, loading: nil, expected: nil, manifest: nil) == nil)
let widgetTarget = NativeMixTarget(current: live, prepared: nil, loading: nil, expected: nil,
    manifest: ["items": [replaced, live, repeated]])
precondition(widgetTarget?.matches(live, repeated) == true)
let exhausted: [String: Any] = ["ended": true, "canContinueWave": true, "playing": false]
precondition(NativeMixTimeline.recoveryTarget(exhausted, current: 0, count: 3, repeatMode: "off") == 1)
precondition(NativeMixTimeline.recoveryTarget(exhausted, current: 2, count: 3, repeatMode: "off") == nil)
precondition(NativeMixTimeline.recoveryTarget(exhausted, current: 2, count: 3, repeatMode: "all") == 0)
precondition(NativeMixTimeline.recoveryTarget(exhausted, current: 2, count: 3, repeatMode: "one") == 2)
for blocked in [["canContinueWave": false], ["ended": false], ["waitingForPreparation": true], ["playing": true]] {
    var state = exhausted
    for (key, value) in blocked { state[key] = value }
    precondition(NativeMixTimeline.recoveryTarget(state, current: 0, count: 3, repeatMode: "off") == nil)
}

let firstWindow = NativeMixTimeline.queueWindow(count: 5000, current: 0, repeats: false)
precondition(firstWindow.indices == Array(1...8) && firstWindow.hasMore)
let secondWindow = NativeMixTimeline.queueWindow(count: 5000, current: 0, repeats: false, offset: firstWindow.endOffset)
precondition(secondWindow.indices == Array(9...16))
let lastWindow = NativeMixTimeline.queueWindow(count: 5000, current: 4997, repeats: false)
precondition(lastWindow.indices == [4998, 4999] && !lastWindow.hasMore)
let repeatWindow = NativeMixTimeline.queueWindow(count: 5000, current: 4997, repeats: true)
precondition(repeatWindow.indices == [4998, 4999, 0, 1, 2, 3, 4, 5] && repeatWindow.hasMore)
for current in 0..<3 {
    let window = NativeMixTimeline.queueWindow(count: 3, current: current, repeats: true)
    let occurrences = [("A-1", "A"), ("B", "B"), ("A-2", "A")]
    precondition(window.indices.map { occurrences[$0].0 } == [(current + 1) % 3, (current + 2) % 3].map { occurrences[$0].0 })
    precondition(Set(window.indices).count == 2 && !window.indices.contains(current))
}
let oldOrder = ["A-1", "removed", "A-2", "B"]
let edited = ["B", "A-2", "A-1", "added"]
precondition(NativeMixTimeline.restoredOrder(oldOrder, available: edited) == ["A-1", "A-2", "B", "added"])
print("Native queue windows: 5000 tracks, wrapped playback, duplicate-track occurrences and edited shuffle order")

// Model the actual dataPlayedBack credit: the engine needs new audio before the car reports playback.
func outputGaps(sampleRate: Double, latency: Double, count: Int) -> Int {
    let block = 8192.0 / sampleRate
    var end = Double(count) * block
    var callbacks = (1...count).map { Double($0) * block + latency + 0.02 }
    var gaps = 0
    for i in 0..<1800 {
        let callback = callbacks[i]
        if callback > end + 0.000001 { gaps += 1 }
        end = max(end, callback) + block
        callbacks.append(end + latency + (i % 9 == 0 ? 0.12 : 0.02))
    }
    return gaps
}
for rate in [44100.0, 48000.0] {
    for latency in [0.0, 0.02, 0.2, 0.7, 1.5, 2.0, 4.0, 8.0] {
        let count = NativeMixTimeline.outputBufferCount(sampleRate: rate, frames: 8192, latency: latency)
        precondition(outputGaps(sampleRate: rate, latency: latency, count: count) == 0, "Route \(rate)/\(latency) starved")
        if latency >= 0.7 { precondition(outputGaps(sampleRate: rate, latency: latency, count: 5) > 0, "The old queue should reproduce the dropout") }
    }
}
precondition(NativeMixTimeline.outputBufferCount(sampleRate: 48000, frames: 8192, latency: .nan) == 5)
precondition(NativeMixTimeline.outputBufferCount(sampleRate: 48000, frames: 8192, latency: -1) == 5)
precondition(NativeMixTimeline.outputBufferCount(sampleRate: 48000, frames: 8192, latency: 1000) == 52)
precondition(NativeMixTimeline.outputBufferCount(sampleRate: .infinity, frames: 8192, latency: 1) == 5)
print("Native output buffering: former CarPlay starvation reproduced; latency-aware queue stays fed at 44.1/48 kHz")

// Native preparation inserts Swift Int values; bridge/JSON inserts NSNumber values.
let frames = 357 * 48000
for value in [frames as Any, Double(frames) as Any, NSNumber(value: frames) as Any] {
    let duration = NativeMixTimeline.duration(["totalFrames": value], sampleRate: 48000)
    precondition(duration == 357, "Native prepared Int frames lost their duration: \(duration)")
}
print("Native timeline: Swift/bridge frame counts retain their duration")

let previous: [String: Any] = ["trackId": "A", "duration": 180.0, "mixingAllowed": true]
let candidate: [String: Any] = ["trackId": "B", "mixingAllowed": true]
let reserve = NativeMixTimeline.reserve(before: previous, next: candidate, frames: 180 * 48000, settings: [:])!
let transition = reserve["transition"] as! [String: Any]
precondition(transition["triggerFrame"] as? Double == 174 * 48000)
precondition(transition["durationFrames"] as? Double == 6 * 48000)
let lanes = transition["lanes"] as! [[String: Any]]
let outgoing = lanes[0]["points"] as! [[Double]], incoming = lanes[1]["points"] as! [[Double]]
for i in outgoing.indices { precondition(abs(pow(outgoing[i][1], 2) + pow(incoming[i][1], 2) - 1) < 1e-12) }
let disabled = NativeMixTimeline.reserve(before: previous, next: candidate, frames: 48000, settings: ["enabled": false])!
let configuredFade = NativeMixTimeline.reserve(before: previous, next: candidate, frames: 180 * 48000,
                                               settings: ["enabled": false, "crossfadeEnabled": true, "fallbackSeconds": 9])!
precondition((configuredFade["transition"] as? [String: Any])?["durationFrames"] as? Double == 9 * 48000)
let disabledPlan = disabled["plan"] as! [String: Any]
precondition(disabledPlan["method"] as? String == "crossfade")
precondition(disabledPlan["fallbackReason"] == nil)
precondition(NativeMixTimeline.reserve(before: previous, next: candidate, frames: 48000, settings: ["enabled": false, "crossfadeEnabled": false]) == nil)
precondition(NativeMixTimeline.reserve(before: previous, next: candidate, frames: 48000, settings: ["enabled": true, "crossfadeEnabled": false]) != nil)
precondition(NativeMixTimeline.reserve(before: previous, next: candidate, frames: 48000, settings: ["fallbackSeconds": 0]) == nil)
precondition(NativeMixTimeline.reserve(before: previous, next: ["mixingAllowed": false], frames: 48000, settings: [:]) == nil)
precondition(NativeMixTimeline.reserve(before: ["duration": Double.nan, "mixingAllowed": true], next: candidate, frames: 48000, settings: [:]) == nil)
precondition(NativeMixTimeline.reserve(before: previous, next: candidate, frames: 1, settings: [:]) == nil)
let shortReserve = NativeMixTimeline.reserve(before: ["trackId": "S0", "duration": 3.0, "mixingAllowed": true],
                                             next: ["trackId": "S1", "mixingAllowed": true],
                                             frames: 3 * 48000, settings: ["enabled": true])
precondition((shortReserve?["transition"] as? [String: Any]) != nil, "Short 3s fixture pair lost its reserve crossfade")
print("Native reserve: timing, equal power, disabled/forbidden/invalid inputs passed")

let full: [[String: Any]] = (1...74).map { ["entryId": "E\($0)", "trackId": "T\($0)"] }
let original: [String: Any] = ["from": 1, "items": full]
var partial: [String: Any] = ["from": 2, "items": Array(full.dropFirst().prefix(2))]
let preserved = NativeMixTimeline.preservingTail(partial, after: original)["items"] as! [[String: Any]]
precondition(preserved.count == 73 && preserved.last?["entryId"] as? String == "E74")
partial["replaceFuture"] = true
precondition((NativeMixTimeline.preservingTail(partial, after: original)["items"] as! [[String: Any]]).count == 2)
partial["replaceFuture"] = false; partial["items"] = [["entryId": "other", "trackId": "other"]]
precondition((NativeMixTimeline.preservingTail(partial, after: original)["items"] as! [[String: Any]]).count == 74, "Unaligned page list dropped the native tail")
let restored: [String: Any] = ["from": 2, "items": [full[1], full[4], full[2]]]
let reordered = NativeMixTimeline.preservingTail(restored, after: original)["items"] as! [[String: Any]]
precondition(reordered.count == 73 && Set(reordered.map { $0["entryId"] as! String }).count == 73, "Stale restored order lost or duplicated entries")
print("Native manifest: 74-track tail survives partial, unaligned and reordered refreshes; explicit replacement respected")

// B failed decoding, so C is native index 1 even though it was manifest item 2.
let skippedItems: [[String: Any]] = ["B", "C", "D", "E", "F"].map { ["entryId": $0, "trackId": $0] }
let skippedOriginal: [String: Any] = ["from": 1, "items": skippedItems]
let skippedRefresh: [String: Any] = ["from": 2, "items": Array(skippedItems[2...3])]
let skippedTail = NativeMixTimeline.preservingTail(skippedRefresh, after: skippedOriginal, currentEntryId: "C")["items"] as! [[String: Any]]
precondition(skippedTail.map { $0["entryId"] as! String } == ["D", "E", "F"])
let emptyRefresh: [String: Any] = ["from": 2, "items": [[String: Any]]()]
let emptyTail = NativeMixTimeline.preservingTail(emptyRefresh, after: skippedOriginal, currentEntryId: "C")["items"] as! [[String: Any]]
precondition(emptyTail.map { $0["entryId"] as! String } == ["D", "E", "F"], "Empty refresh replayed the audible track after a failed source")
var explicitClear = emptyRefresh; explicitClear["replaceFuture"] = true
precondition((NativeMixTimeline.preservingTail(explicitClear, after: skippedOriginal, currentEntryId: "C")["items"] as! [[String: Any]]).isEmpty)
let beforeFirst: [String: Any] = ["from": 1, "items": [[String: Any]]()]
precondition((NativeMixTimeline.preservingTail(beforeFirst, after: skippedOriginal, currentEntryId: "A")["items"] as! [[String: Any]]).count == 5)
precondition((NativeMixTimeline.preservingTail(emptyRefresh, after: skippedOriginal, currentEntryId: "unknown")["items"] as! [[String: Any]]).isEmpty)
print("Native manifest: failed sources preserve identity-aligned tails without replaying the audible entry")

let stalePage: [String: Any] = ["from": 4, "items": Array(skippedItems.prefix(1))]
let staleMerged = NativeMixTimeline.preservingTail(stalePage, after: skippedOriginal, currentEntryId: "D")["items"] as! [[String: Any]]
let consumed = NativeMixTimeline.consumedPrefix(staleMerged, currentEntryId: "D", requestedFrom: 4, currentIndex: 3)!
precondition(staleMerged[consumed - 1]["entryId"] as? String == "D")
precondition(staleMerged.dropFirst(consumed).map { $0["entryId"] as! String } == ["E", "F"], "Fresh native index replayed stale page entries")
precondition(NativeMixTimeline.consumedPrefix([["entryId": "new"]], currentEntryId: "D", requestedFrom: 4, currentIndex: 3) == 0)
precondition(NativeMixTimeline.consumedPrefix([], currentEntryId: "D", requestedFrom: 4, currentIndex: 3) == 0) // Repeat-one lives in loopItems.
precondition(NativeMixTimeline.consumedPrefix([["entryId": "new"]], currentEntryId: "D", requestedFrom: 2, currentIndex: 3) == nil)
print("Native manifest: audible identity rebases stale page entries even with a fresh native index")

func nowPlayingPublishes(rate: Double, sourceRate: Double, seekAt: Double? = nil) -> Int {
    var sent = (position: 0.0, at: 0.0), count = 1, position = 0.0
    for tick in 1...120 {
        let now = Double(tick) * 0.5
        position += 0.5 * sourceRate
        if let seekAt, now == seekAt { position = 100 }
        if !NativeMixTimeline.nowPlayingCurrent(sentPosition: sent.position, sentAt: sent.at, rate: rate, position: position, now: now) {
            sent = (position, now); count += 1
        }
    }
    return count
}
precondition(nowPlayingPublishes(rate: 1, sourceRate: 1) == 1, "Steady playback republished Now Playing")
precondition(nowPlayingPublishes(rate: 1.25, sourceRate: 1.25) == 1, "DSP speed is not extrapolated")
precondition((2...6).contains(nowPlayingPublishes(rate: 1, sourceRate: 1.03)), "Tempo stretch drift is not corrected")
precondition(nowPlayingPublishes(rate: 1, sourceRate: 1, seekAt: 20) == 2, "A jump was not republished")
precondition(nowPlayingPublishes(rate: 1, sourceRate: 0) == 121, "A stalled clock was not corrected")
print("Native Now Playing: one publish for a steady minute, bounded drift corrections, jumps and stalls republished")

precondition(NativeMixTimeline.aheadDepth(["kind": "local", "file": 1]) == 2)
precondition(NativeMixTimeline.aheadDepth(["kind": "upload"]) == 2)
precondition(NativeMixTimeline.aheadDepth(["kind": "direct", "url": "https://example.com/a"]) == 4)
precondition(NativeMixTimeline.aheadDepth(["kind": "hls"]) == 4 && NativeMixTimeline.aheadDepth(nil) == 4)
print("Native preparation depth: two ahead for local files, four for downloads")

precondition(NativeMixTimeline.pendingSkips(0, ahead: 0, remaining: 5) == 1)
precondition(NativeMixTimeline.pendingSkips(1, ahead: 0, remaining: 5) == 2)
precondition(NativeMixTimeline.pendingSkips(2, ahead: 1, remaining: 1) == 2, "Skip target passed the end of the queue")
precondition(NativeMixTimeline.pendingSkips(0, ahead: 0, remaining: 0) == 0, "Next accepted with nothing left")
precondition(NativeMixTimeline.pendingSkips(NativeMixTimeline.maxPendingSkips, ahead: 0, remaining: 50) == NativeMixTimeline.maxPendingSkips)
var presses = 0
for _ in 0..<5 { presses = NativeMixTimeline.pendingSkips(presses, ahead: 0, remaining: 3) }
precondition(presses == 3, "Five quick presses over three remaining songs: \(presses)")
print("Native skips: each press moves the target, bounded by remaining songs and storage")

precondition((0..<5).map { NativeMixTimeline.retryDelay("network_-1001", attempt: $0) } == [2, 5, 15, 30, 30], "Offline songs must be retried, not skipped")
precondition(NativeMixTimeline.retryDelay("http_503", attempt: 3) == nil)
precondition(NativeMixTimeline.retryDelay("http_503", attempt: 0) == 2)
for reason in ["http_404", "http_403", "http_0", "decode_-11829", "preparation", "encrypted", "size_limit", "commit"] {
    precondition(NativeMixTimeline.retryDelay(reason, attempt: 0) == nil, "\(reason) was retried")
}
print("Native retry: network and server errors back off 2/5/15 s, unavailable sources are skipped")
