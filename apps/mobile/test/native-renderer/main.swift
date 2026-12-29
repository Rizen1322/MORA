import Foundation

// Drive the app's file-backed producer, including late data and a rejected
// handoff. No audio device, network or platform-specific frameworks.
let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: folder) }

func pcm(_ file: Int, frames: Int, rate: Int, append: Bool = false) throws {
    let url = folder.appendingPathComponent("\(file).f32le")
    let samples = (0..<(frames * 2)).map { Float(0.25 * sin(Double($0 / 2) * 2 * .pi * Double(220 + file * 110) / Double(rate))) }
    let bytes = samples.withUnsafeBytes { Data($0) }
    if append {
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: bytes)
    } else { try bytes.write(to: url) }
}

var failures = 0
for rate in [44100, 48000] {
    let sr = Double(rate)
    // Switch effects at the peak of a 50 Hz tone and keep processing in real quanta.
    let pocket = MidSideVocalPocket(sr), limiter = Limiter(sr)
    let l = FBuf(128, 0), r = FBuf(128, 0)
    var lastSide: Float = 0, lastClip: Float = 0, sideJump: Float = 0, clipJump: Float = 0
    let n = rate / 10
    for pass in 0..<3 {
        pocket.setMonoBassBelowHz(pass == 1 ? 120 : 0)
        limiter.setSoftClip(pass == 1)
        for start in stride(from: 0, to: n, by: 128) {
            let count = min(128, n - start)
            for i in 0..<count {
                l[i] = Float(0.3 * cos(100 * .pi * Double(start + i) / sr))
                r[i] = -l[i]
            }
            pocket.processBlock(l, r, count, 0, 0)
            for i in 0..<count {
                if pass > 0 { sideJump = max(sideJump, abs(l[i] - lastSide)) }
                lastSide = l[i]
                l[i] = Float(1.3 * cos(100 * .pi * Double(start + i) / sr))
                r[i] = l[i]
            }
            limiter.processBlock(l, r, 0, count)
            for i in 0..<count {
                if pass > 0 { clipJump = max(clipJump, abs(l[i] - lastClip)) }
                lastClip = l[i]
            }
        }
    }
    print("rate=\(rate) sideJump=\(sideJump) clipJump=\(clipJump)")
    if sideJump >= 0.01 || clipJump >= 0.01 || abs(lastSide - 0.3) > 0.001 { failures += 1 }
    let frames = 3 * rate
    try pcm(0, frames: frames, rate: rate)
    try pcm(1, frames: frames, rate: rate)
    try pcm(2, frames: rate / 4, rate: rate)
    let a: [String: Any] = ["file": 0, "totalFrames": frames, "gainDb": 0.0]
    let b: [String: Any] = ["file": 1, "totalFrames": frames, "gainDb": 0.0,
                            "transition": ["planId": "test", "method": "beatmatch_blend", "fromToken": "A", "toToken": "B",
                                           "triggerFrame": sr, "entryFrame": 0.0, "durationFrames": sr, "gapFrames": 0.0,
                                           "swapFrame": sr * 0.5, "tempoB": [[0.0, 1.0], [sr, 1.0]], "lanes": [
                                               ["deck": "A", "lane": 0, "points": [[0.0, 1.0], [sr, 0.0]]],
                                               ["deck": "B", "lane": 0, "points": [[0.0, 0.0], [sr, 1.0]]]
                                           ] as [[String: Any]]] as [String: Any]]
    let partial: [String: Any] = ["file": 2, "totalFrames": rate / 4, "gainDb": 0.0, "growing": true]
    let stalled = try NativeQueueRenderer(folder: folder, config: ["sampleRate": sr, "tracks": [partial]])
    var starved = 0
    for _ in 0..<5 {
        let block = try stalled.render()
        starved += block.events.filter { $0["type"] as? String == "starved" }.count
        precondition(!block.done && block.marks.last!.position < 0.3)
    }
    precondition(stalled.starved)
    try pcm(2, frames: frames - rate / 4, rate: rate, append: true)
    stalled.grow(file: 2, frames: frames, final: true)
    let resumed = try stalled.render()
    precondition(starved == 1 && !stalled.starved && resumed.marks.last!.position > 0.3 && resumed.left.contains(where: { $0 != 0 }))
    print("rate=\(rate) starved=\(starved) resumed=true")

    // A prepared download may be replaced by an online entry. Suppress the mix
    // on that one boundary and keep the following B → C transition armed.
    let recovery = try NativeQueueRenderer(folder: folder, config: ["sampleRate": sr, "tracks": [a, b]])
    _ = try recovery.render()
    var plain = b, later = b
    plain.removeValue(forKey: "transition")
    later["file"] = 0
    let changed = try recovery.update(from: 1, tracks: [plain, later])
    precondition(changed)
    var rendered = 8192, firstOnline: Int?, blends = 0
    for _ in 0..<64 {
        let block = try recovery.render()
        for mark in block.marks {
            if mark.index == 0 { precondition(mark.blend == nil) }
            if mark.index == 1, firstOnline == nil { firstOnline = rendered + Int(mark.frame) }
        }
        blends += block.events.filter { $0["type"] as? String == "transitionStart" }.count
        rendered += block.frames
        if block.done { break }
    }
    print("rate=\(rate) boundary=\(frames) firstOnline=\(firstOnline ?? -1) laterBlends=\(blends)")
    precondition((frames...(frames + 128)).contains(firstOnline ?? -1) && blends == 1)

    for rejectReplacement in [false, true] {
        let renderer = try NativeQueueRenderer(folder: folder, config: ["sampleRate": sr, "tracks": [a, b]])
        if rejectReplacement {
            do {
                _ = try renderer.update(from: 1, tracks: [["file": 404, "totalFrames": frames, "gainDb": 0.0]])
                fatalError("Missing PCM accepted")
            } catch { /* the previous, valid B should remain armed */ }
        }
        var events: [String] = []
        var indices = Set<Int>()
        var outputFrames = 0
        for _ in 0..<45 {
            let block = try renderer.render()
            outputFrames += block.frames
            indices.formUnion(block.marks.map(\.index))
            events += block.events.compactMap { $0["type"] as? String }
            if block.done { break }
        }
        let transitions = events.filter { ["transitionStart", "swap", "transitionEnd"].contains($0) }
        let passed = transitions == ["transitionStart", "swap", "transitionEnd"] && indices == [0, 1]
            && !events.contains("starved") && !events.contains("fallback")
        print("rate=\(rate) rejectedReplacement=\(rejectReplacement) transitions=\(transitions) frames=\(outputFrames) pass=\(passed)")
        if !passed { failures += 1 }
    }
}
if failures > 0 { throw NativeRenderError.invalid("Native renderer regression") }
