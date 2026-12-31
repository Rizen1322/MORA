import Foundation

/// Bind a long press to two queue occurrences. A repeat can have the very same
/// track ID; a failed download can leave a different item at the same index.
struct NativeMixTarget {
    let from: String
    let to: String

    init?(current: [String: Any]?, prepared: [String: Any]?, loading: String?,
          expected: (String, String)?, manifest: [String: Any]?) {
        guard let id = current?["entryId"] as? String, !id.isEmpty else { return nil }
        var target = prepared?["entryId"] as? String
        if prepared == nil {
            target = loading ?? expected?.1
            // Widget commands have no screen projection to supply an expected pair.
            if target == nil, let items = manifest?["items"] as? [[String: Any]] {
                let start = items.lastIndex { $0["entryId"] as? String == id }.map { $0 + 1 } ?? 0
                if items.indices.contains(start) { target = items[start]["entryId"] as? String }
            }
        }
        guard let target, !target.isEmpty, target != id else { return nil }
        if let expected, expected.0 != id || expected.1 != target { return nil }
        from = id
        to = target
    }

    func matches(_ current: [String: Any], _ next: [String: Any]) -> Bool {
        current["entryId"] as? String == from && next["entryId"] as? String == to
    }
}

enum NativeMixTimeline {
    static let sourceWindowSize = 8

    /// Commands that target an occurrence must still belong to it after the
    /// renderer has advanced. A second playback of the song has a different ID.
    static func acceptsCommand(_ action: String, time: Double?, expectedEntry: String?, current: [String: Any]?) -> Bool {
        if action == "seekto" {
            guard let time, time.isFinite, current != nil else { return false }
        }
        guard let expectedEntry else { return true }
        return !expectedEntry.isEmpty && current?["entryId"] as? String == expectedEntry
    }

    /// A playerState reply and a playback event can cross on their way to the UI.
    /// Later ticks of the same selection remain valid; an older selection never does.
    static func currentHostUpdate(_ event: [String: Any], latest: [String: Any]) -> Bool {
        guard event["active"] as? Bool == true else { return latest["active"] as? Bool != true }
        if latest["active"] as? Bool == false { return false }
        if let sent = event["entryId"] as? String, let current = latest["entryId"] as? String, sent != current { return false }
        for key in ["epoch", "ownership", "controlRevision"] {
            if let sent = event[key] as? Int, let current = latest[key] as? Int, sent != current { return false }
        }
        return true
    }

    static func recoveryTarget(_ state: [String: Any], current: Int, count: Int, repeatMode: String) -> Int? {
        guard (0..<count).contains(current), state["ended"] as? Bool == true,
              state["canContinueWave"] as? Bool == true, state["playing"] as? Bool != true,
              state["waitingForPreparation"] as? Bool != true else { return nil }
        if repeatMode == "one" { return current }
        if current + 1 < count { return current + 1 }
        return repeatMode == "all" ? 0 : nil
    }

    static func queueWindow(count: Int, current: Int, repeats: Bool, offset: Int = 0) -> (indices: [Int], endOffset: Int, hasMore: Bool) {
        guard count > 0, (0..<count).contains(current), offset >= 0 else { return ([], 0, false) }
        let ahead = repeats ? count - 1 : count - current - 1
        let start = min(offset, ahead)
        let end = start + min(sourceWindowSize, ahead - start)
        return ((start..<end).map { (current + 1 + $0) % count }, end, end < ahead)
    }

    static func restoredOrder(_ saved: [String], available: [String]) -> [String] {
        var unseen = Set(available)
        return (saved + available).filter { unseen.remove($0) != nil }
    }

    /// dataPlayedBack includes route latency; those in-flight blocks cannot refill the player yet.
    static func outputBufferCount(sampleRate: Double, frames: Int, latency: Double) -> Int {
        guard [44100.0, 48000.0].contains(sampleRate), frames > 0 else { return 5 }
        let seconds = latency.isFinite ? max(0, min(8, latency)) : 0
        return 5 + Int((seconds * sampleRate / Double(frames)).rounded(.up))
    }

    static func preservingTail(_ incoming: [String: Any], after old: [String: Any]?, currentEntryId: String? = nil) -> [String: Any] {
        guard incoming["replaceFuture"] as? Bool != true, let old,
              let start = incoming["from"] as? Int, let oldStart = old["from"] as? Int, start >= oldStart,
              let items = incoming["items"] as? [[String: Any]], let previous = old["items"] as? [[String: Any]] else { return incoming }
        func same(_ a: [String: Any], _ b: [String: Any]) -> Bool {
            a["entryId"] as? String != nil && a["entryId"] as? String == b["entryId"] as? String
                && a["trackId"] as? String == b["trackId"] as? String
        }
        let offset: Int
        // Failed sources consume manifest entries but never consume native track indices.
        if let first = items.first, let match = previous.firstIndex(where: { same(first, $0) }) {
            offset = match
        } else if let currentEntryId {
            if let match = previous.firstIndex(where: { $0["entryId"] as? String == currentEntryId }) { offset = match + 1 }
            else if start == oldStart { offset = 0 }
            else { return incoming }
        } else { offset = start - oldStart }
        guard offset <= previous.count else { return incoming }
        // Only replaceFuture truncates: a restored/partial page list keeps every native entry it does not name.
        let named = Set(items.compactMap { $0["entryId"] as? String })
        let kept = previous.dropFirst(offset).filter { ($0["entryId"] as? String).map { !named.contains($0) } ?? false }
        guard !kept.isEmpty else { return incoming }
        var result = incoming; result["items"] = items + kept; return result
    }

    static func consumedPrefix(_ items: [[String: Any]], currentEntryId: String?, requestedFrom: Int, currentIndex: Int) -> Int? {
        if let currentEntryId, let consumed = items.firstIndex(where: { $0["entryId"] as? String == currentEntryId }) { return consumed + 1 }
        return requestedFrom <= currentIndex ? nil : 0
    }

    static func respectsAlbum(_ a: [String: Any], _ b: [String: Any], settings: [String: Any]) -> Bool {
        guard settings["respectAlbums"] as? Bool != false,
              let album = a["album"] as? String, !album.isEmpty, album == b["album"] as? String,
              a["albumArtist"] as? String == b["albumArtist"] as? String,
              let first = a["trackNo"] as? Int, let second = b["trackNo"] as? Int else { return false }
        let discA = a["discNo"] as? Int ?? 1, discB = b["discNo"] as? Int ?? 1
        return discA == discB ? second - 1 == first : discB - 1 == discA && second == 1
    }

    /// Duration-only equal-power reserve; never waits for JavaScriptCore/MIR.
    static func reserve(before: [String: Any], next: [String: Any], frames: Int, settings: [String: Any]) -> [String: Any]? {
        guard before["mixingAllowed"] as? Bool == true, next["mixingAllowed"] as? Bool == true,
              let a = before["duration"] as? Double, a.isFinite, a > 0, frames > 0 else { return nil }
        guard !respectsAlbum(before, next, settings: settings) else { return nil }
        let plain = settings["enabled"] as? Bool == false
        if plain && settings["crossfadeEnabled"] as? Bool == false { return nil }
        let method = plain ? "crossfade" : "fallback_crossfade"
        func limit(_ name: String, _ fallback: Double, _ maximum: Double) -> Double {
            guard let v = (settings[name] as? NSNumber)?.doubleValue, v.isFinite else { return fallback }
            return max(0, min(maximum, v))
        }
        let b = Double(frames) / 48000
        let length = min(limit("fallbackSeconds", 6, 20), limit("maxBlendSeconds", 32, 60), a * 0.15, b * 0.35)
        guard length >= 0.03 else { return nil }
        func rounded(_ v: Double) -> Double { (v * 1000).rounded() / 1000 }
        let start = rounded(max(0, a - length)), duration = rounded(length), swap = rounded(length / 2)
        let id = "native-reserve-\(UUID().uuidString)"
        let lanes: [[String: Any]] = ["A", "B"].map { deck in
            ["deck": deck, "lane": "gain", "points": (0...8).map { i -> [Double] in
                let t = Double(i) / 8
                return [length * t, deck == "A" ? cos(t * .pi / 2) : sin(t * .pi / 2)]
            }]
        }
        var plan: [String: Any] = ["id": id, "version": "native-reserve-1", "fromTrackId": before["trackId"] ?? "",
            "toTrackId": next["trackId"] ?? "", "method": method, "confidence": plain ? 0.8 : 0.3,
            "reasons": [plain ? "Плавный кроссфейд" : "Резервный кроссфейд: полный анализ ещё не готов"],
            "aExit": start, "bEntry": 0.0, "duration": duration, "gap": 0.0, "swapAt": swap,
            "tempoB": [[0.0, 1.0]], "automation": lanes, "gainA": 0.0, "gainB": 0.0, "debug": ["processingAllowed": true]]
        if !plain { plan["fallbackReason"] = "analysis_pending" }
        let transition: [String: Any] = ["planId": id, "method": method, "fromToken": "A", "toToken": "B",
            "triggerFrame": (start * 48000).rounded(), "entryFrame": 0.0, "durationFrames": (duration * 48000).rounded(),
            "swapFrame": (swap * 48000).rounded(), "gapFrames": 0.0, "tempoB": [[0.0, 1.0]],
            "lanes": lanes.map { lane -> [String: Any] in
                ["deck": lane["deck"]!, "lane": 0, "points": (lane["points"] as! [[Double]]).map { [($0[0] * 48000).rounded(), $0[1]] }]
            }]
        return ["plan": plan, "transition": transition]
    }

    /// iOS advances Now Playing elapsed time by the published rate; true while that
    /// extrapolation is still within 0.5 s of the audible position.
    static func nowPlayingCurrent(sentPosition: Double, sentAt: Double, rate: Double, position: Double, now: Double) -> Bool {
        abs(sentPosition + (now - sentAt) * rate - position) < 0.5
    }

    /// Remote sources are downloaded in full before decoding, so quick skips need more of them ready.
    /// Storage stays bounded: prune() keeps only the previous track onward: depth + 2 files, plus pending skips.
    static func aheadDepth(_ source: [String: Any]?) -> Int {
        ["local", "upload"].contains(source?["kind"] as? String ?? "") ? 2 : 4
    }

    /// Lock-screen Next presses while the target song is still preparing: each moves it one further,
    /// bounded by the songs that can still arrive and by storage (skipped songs stay on disk until the target plays).
    static let maxPendingSkips = 8
    static func pendingSkips(_ current: Int, ahead: Int, remaining: Int) -> Int {
        max(current, min(current + 1, maxPendingSkips, max(0, ahead) + max(0, remaining)))
    }

    /// Seconds before preparing a failed song again, nil to skip it. Network/transport and server
    /// errors are retried three times (2, 5, 15 s); unavailable sources, HTTP 4xx and decode errors are skipped.
    static func retryDelay(_ reason: String, attempt: Int) -> Double? {
        let delays: [Double] = [2, 5, 15]
        // Offline, every song would fail alike: wait on the same song instead of skipping through the queue.
        if reason.hasPrefix("network_") { return delays.indices.contains(attempt) ? delays[attempt] : 30 }
        guard delays.indices.contains(attempt) else { return nil }
        if reason.hasPrefix("http_"), let status = Int(reason.dropFirst(5)), status >= 500 { return delays[attempt] }
        return nil
    }

    /// A growing song shows its catalog estimate until the decoder reports the final length.
    static func duration(_ track: [String: Any], sampleRate: Double) -> Double {
        guard var frames = (track["totalFrames"] as? NSNumber)?.doubleValue,
              frames.isFinite, frames > 0, sampleRate.isFinite, sampleRate > 0 else { return 0 }
        if track["growing"] as? Bool == true, let estimate = (track["estimatedFrames"] as? NSNumber)?.doubleValue, estimate.isFinite {
            frames = max(frames, estimate)
        }
        return frames / sampleRate
    }

    /// Seeks stay inside the decoded PCM; a growing song cannot jump past it.
    static func seekLimit(_ track: [String: Any], sampleRate: Double) -> Double {
        guard track["growing"] as? Bool == true else { return max(0, duration(track, sampleRate: sampleRate) - 0.001) }
        return max(0, ((track["totalFrames"] as? NSNumber)?.doubleValue ?? 0) / sampleRate - 1)
    }

    /// Progressive start: a remote song the player is waiting for starts after 1.5 s of decoded PCM
    /// instead of after its whole download. Switch off here if devices show problems.
    static let progressiveStart = true
    static let progressiveStartFrames = Int(1.5 * 48000)
    static func progressive(_ source: [String: Any]?) -> Bool {
        // A restored recording is fully decoded before the host takes it: its format
        // and duration are verified, and a wrong version can still be replaced by the
        // normal stream without interrupting playback.
        let substitutes = source?["substitutes"] as? [String]
        return progressiveStart && !["local", "upload", "station"].contains(source?["kind"] as? String ?? "local") &&
            (substitutes?.isEmpty ?? true)
    }
    /// Frames a growing song is budgeted and displayed with: the catalog duration, at least what is decoded.
    static func estimatedFrames(_ item: [String: Any], decoded: Int) -> Int {
        guard let seconds = (item["duration"] as? NSNumber)?.doubleValue, seconds.isFinite, seconds > 0, seconds < 86400 else { return decoded }
        return max(decoded, Int((seconds * 48000).rounded()))
    }
}
