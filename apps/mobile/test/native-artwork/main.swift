import CoreGraphics
import Foundation
import ImageIO

guard let context = CGContext(data: nil, width: 1200, height: 600, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { fatalError("Context") }
context.setFillColor(CGColor(red: 0.2, green: 0.8, blue: 0.4, alpha: 1))
context.fill(CGRect(x: 0, y: 0, width: 1200, height: 600))
let data = NSMutableData()
guard let destination = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil),
      let image = context.makeImage() else { fatalError("PNG") }
CGImageDestinationAddImage(destination, image, nil)
precondition(CGImageDestinationFinalize(destination))
guard let decoded = NativeArtworkImage.decode((data as Data).base64EncodedString()) else { fatalError("Decode") }
precondition(decoded.width == 512 && decoded.height == 256)
precondition(NativeArtworkImage.decode(data as Data)?.width == 512)
precondition(NativeArtworkImage.decode("invalid") == nil)
precondition(NativeArtworkImage.decode(Data(repeating: 0, count: 3 * 1024 * 1024)) == nil)
precondition(NativeArtworkImage.decode(Data(repeating: 0, count: 3 * 1024 * 1024).base64EncodedString()) == nil)
print("Native artwork: PNG decode, aspect ratio, 512px bound, invalid/oversized rejection passed")

@MainActor func checkSharedArtwork() async {
    final class Sample: Sendable {
        let bytes: Data
        init(_ bytes: Data) { self.bytes = bytes }
    }
    final class Probe: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        func increment() -> Int { lock.withLock { count += 1; return count } }
        var calls: Int { lock.withLock { count } }
    }
    let probe = Probe()
    let cache = NativeEmbeddedArtworkCache<Sample>(cost: { $0.bytes.count }) { payload in
        _ = probe.increment()
        return Data(base64Encoded: payload).map(Sample.init)
    }
    let a = Data(repeating: 1, count: 16_384)
    var b = a
    b[8_277] = 2
    let first = a.base64EncodedString(), second = b.base64EncodedString()
    precondition(first.count == second.count && first.prefix(8192) == second.prefix(8192))
    let readers = (0..<12).map { _ in Task { @MainActor in await cache.image(first) } }
    guard let original = await readers[0].value else { fatalError("Missing first cover") }
    for reader in readers {
        let result = await reader.value
        precondition(result === original, "Duplicate consumers must share a single decoded object")
    }
    precondition(probe.calls == 1 && original.bytes == a)
    let distinct = await cache.image(second)
    precondition(distinct !== original && distinct?.bytes == b && probe.calls == 2)
    precondition(cache.cached(first) === original && cache.cached(second) === distinct)

    let attempts = Probe()
    let retry = NativeEmbeddedArtworkCache<Sample>(cost: { $0.bytes.count }) { _ in
        attempts.increment() == 1 ? nil : Sample(a)
    }
    let cancelled = Task { @MainActor in await retry.image(first) }
    cancelled.cancel()
    let ignored = await cancelled.value
    precondition(ignored == nil && attempts.calls == 0)
    let failure = await retry.image(first)
    precondition(failure == nil && retry.cached(first) == nil)
    let next = await retry.image(first)
    precondition(next?.bytes == a && attempts.calls == 2)
}
await checkSharedArtwork()
print("Native embedded artwork: shared decode, distinct equal-length payloads, cancellation and retry passed")
