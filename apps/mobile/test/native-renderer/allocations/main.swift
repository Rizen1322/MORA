import Foundation

// Count only explicit 128-element renderer buffers, outside and inside the render loop.
let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: folder) }
let frames = 48000 * 61
let samples = (0..<(48000 * 2)).map { Float(sin(Double($0 / 2) * 2.0 * .pi / 120.0) * 0.3) }
let pcm = samples.withUnsafeBytes { Data($0) }
let url = folder.appendingPathComponent("0.f32le")
try pcm.write(to: url)
let handle = try FileHandle(forWritingTo: url)
try handle.seekToEnd()
for _ in 1...60 { try handle.write(contentsOf: pcm) }
try handle.close()
let track: [String: Any] = ["file": 0, "totalFrames": frames, "gainDb": 0.0]
let renderer = try NativeQueueRenderer(folder: folder, config: ["sampleRate": 48000.0, "tracks": [track]])
let setup = allocations128
let output = folder.deletingLastPathComponent().appendingPathComponent("allocation-pcm.bin")
var sink = Data()
var events = 0
for _ in 0..<352 {
    let block = try renderer.render()
    sink.append(block.left)
    sink.append(block.right)
    events += block.events.count
}
try sink.write(to: output)
print("blocks=352 frames=\(sink.count / 8) events=\(events) setup128=\(setup) hot128=\(allocations128 - setup)")
precondition(events == 0 && sink.count == 352 * 8192 * 8)
if CommandLine.arguments.contains("--expect-reuse") { precondition(allocations128 == setup) }
