import Foundation

let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let configs = try JSONSerialization.jsonObject(with: Data(contentsOf: directory.appendingPathComponent("configs.json"))) as! [[String: Any]]
var all: [[String: Any]] = []
var output = Data()
var maxMs = 0.0
for config in configs {
    let renderer = try NativeQueueRenderer(folder: directory, config: config)
    var blocks: [[String: Any]] = []
    for _ in 0..<240 {
        let began = ProcessInfo.processInfo.systemUptime
        let block = try renderer.render()
        maxMs = max(maxMs, (ProcessInfo.processInfo.systemUptime - began) * 1000)
        output.append(block.left); output.append(block.right)
        blocks.append(["frames": block.frames, "done": block.done,
            "marks": block.marks.map { ["offset": $0.frame, "index": $0.index, "position": $0.position] as [String: Any] },
            "events": block.events.map { $0["type"] as? String ?? "unknown" }])
        if block.done { break }
    }
    guard blocks.last?["done"] as? Bool == true else { fatalError("Native queue did not end") }
    all.append(["blocks": blocks])
}
try output.write(to: directory.appendingPathComponent("actual.f32le"))
try JSONSerialization.data(withJSONObject: all).write(to: directory.appendingPathComponent("actual.json"))
print("Native PCM files -> Swift mixer queue passed; max producer block \(maxMs) ms (macOS only)")
// A plan upgrade must preserve all later PCM tracks and reject a trigger that
// is already behind the source position rendered into the output queue.
let upgraded = try NativeQueueRenderer(folder: directory, config: configs[0])
let rawTracks = configs[0]["tracks"] as! [[String: Any]]
_ = try upgraded.render()
let acceptedUpgrade = try upgraded.upgrade(index: 1, track: rawTracks[1])
precondition(acceptedUpgrade)
precondition(upgraded.trackCount == 3)
var late = rawTracks[1], latePlan = late["transition"] as! [String: Any]
latePlan["triggerFrame"] = 0.0; late["transition"] = latePlan
let acceptedLateUpgrade = try upgraded.upgrade(index: 1, track: late)
precondition(!acceptedLateUpgrade)
var upgradedIndexes = Set<Int>()
var completedBlends = 0
for _ in 0..<240 {
    let block = try upgraded.render()
    upgradedIndexes.formUnion(block.marks.map { $0.index })
    completedBlends += block.events.filter { $0["type"] as? String == "transitionEnd" }.count
    if block.done { break }
}
precondition(upgradedIndexes.contains(2) && upgraded.trackCount == 3 && completedBlends == 2)
// Two rendered blocks overtake a plan made at the old horizon. A fresh plan
// for the same pair must still be accepted without recreating this renderer.
let delayed = try NativeQueueRenderer(folder: directory, config: configs[0])
var retry = rawTracks[1], candidate = retry["transition"] as! [String: Any]
candidate["triggerFrame"] = delayed.transitionHorizonFrame + 3840
retry["transition"] = candidate
_ = try delayed.render()
_ = try delayed.render()
let declined = try delayed.upgrade(index: 1, track: retry)
precondition(!declined)
candidate["triggerFrame"] = delayed.transitionHorizonFrame + 20640
retry["transition"] = candidate
let replanned = try delayed.upgrade(index: 1, track: retry)
precondition(replanned && delayed.trackCount == 3)
print("Native future plan upgrade: render horizon and three-track tail preserved")

// Drive the play clock with the actual renderer marks. The fixture exposes only
// part of an existing PCM file, then releases the rest as a growing download.
let fileFrames = rawTracks[0]["totalFrames"] as! Int
let growing: [String: Any] = ["file": 0, "entryId": "probe", "totalFrames": 36000, "gainDb": 0.0, "growing": true]
let probe = try NativeQueueRenderer(folder: directory, config: ["tracks": [growing], "sampleRate": 48000.0])
var clock = NativePlayClock()
clock.select(0, tracks: [growing], sampleRate: 48000)
func presentBlock() throws {
    let block = try probe.render()
    for (from, to) in [(0, block.frames / 2), (block.frames / 2, block.frames)] {
        clock.advance(from: Int64(from), to: Int64(to), marks: block.marks,
                      at: block.marks.lastIndex { $0.frame <= Int64(to) }!, tracks: [growing], sampleRate: 48000)
    }
}
for _ in 0..<12 { try presentBlock() }
let beforeStall = clock.receipt(for: "probe")!
precondition(probe.starved && beforeStall.frames > 0 && beforeStall.frames <= 36000)
for _ in 0..<12 { try presentBlock() }
precondition(clock.receipt(for: "probe")?.frames == beforeStall.frames)
probe.grow(file: 0, frames: fileFrames, final: true)
for _ in 0..<3 { try presentBlock() }
let afterStall = clock.receipt(for: "probe")!
precondition(!probe.starved && afterStall.frames > beforeStall.frames && beforeStall.serial == afterStall.serial)
print("Native play clock: \(beforeStall.frames) presented, 12 starved blocks added 0, resumed at \(afterStall.frames)")
