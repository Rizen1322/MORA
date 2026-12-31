import CoreGraphics
import Foundation
import ImageIO

/// Decode a bounded thumbnail before playback, never in a producer/audio callback.
enum NativeArtworkImage {
    static func decode(_ base64: String) -> CGImage? {
        guard !base64.isEmpty, base64.utf8.count <= 2_800_000, let data = Data(base64Encoded: base64) else { return nil }
        return decode(data)
    }
    static func decode(_ data: Data) -> CGImage? {
        guard !data.isEmpty, data.count <= 2 * 1024 * 1024,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, width <= 8192, height <= 8192 else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: 512,
        ] as CFDictionary)
    }
}

/// Visible rows can share the same embedded cover. Use the exact payload as the
/// key, not a prefix or hash. Only lookups and bookkeeping run on the main actor.
@MainActor final class NativeEmbeddedArtworkCache<Image: AnyObject & Sendable> {
    private let cache = NSCache<NSString, Image>()
    private var loading: [String: Task<Image?, Never>] = [:]
    private let cost: (Image) -> Int
    private let decode: @Sendable (String) -> Image?

    init(cost: @escaping (Image) -> Int, decode: @escaping @Sendable (String) -> Image?) {
        self.cost = cost
        self.decode = decode
        cache.countLimit = 80
        cache.totalCostLimit = 24 * 1024 * 1024
    }

    func cached(_ payload: String) -> Image? {
        cache.object(forKey: payload as NSString)
    }

    func image(_ payload: String) async -> Image? {
        if let hit = cached(payload) { return hit }
        guard !Task.isCancelled else { return nil }
        if let task = loading[payload] { return await task.value }
        // One disappearing cell must not cancel work shared by another.
        let task = Task.detached(priority: .userInitiated) { [decode] in decode(payload) }
        loading[payload] = task
        defer { loading[payload] = nil }
        let image = await task.value
        if let image {
            // Account for the retained ASCII key as well as the decoded bitmap.
            cache.setObject(image, forKey: payload as NSString, cost: cost(image) + payload.utf8.count)
        }
        return image
    }
}

/// A disappearing row can leave a shared transfer without waiting for the
/// network. Keep the worker only while the artwork still has a consumer.
@MainActor final class NativeArtworkRequests<Image: AnyObject & Sendable> {
    private final class Job {
        var task: Task<Void, Never>?
        var waiters: [UUID: CheckedContinuation<Image?, Never>] = [:]
    }
    private var jobs: [String: Job] = [:]

    func load(_ key: String, operation: @escaping @MainActor () async -> Image?) async -> Image? {
        guard !Task.isCancelled else { return nil }
        let id = UUID()
        let result: Image? = await withTaskCancellationHandler {
            await withCheckedContinuation { waiter in
                guard !Task.isCancelled else { waiter.resume(returning: nil); return }
                if let job = jobs[key] {
                    job.waiters[id] = waiter
                    return
                }
                let job = Job()
                job.waiters[id] = waiter
                jobs[key] = job
                job.task = Task { @MainActor in
                    guard !Task.isCancelled else { return }
                    let image = await operation()
                    guard self.jobs[key] === job else { return }
                    self.jobs[key] = nil
                    for client in job.waiters.values { client.resume(returning: image) }
                }
            }
        } onCancel: {
            Task { @MainActor in
                guard let job = self.jobs[key], let waiter = job.waiters.removeValue(forKey: id) else { return }
                if job.waiters.isEmpty {
                    self.jobs[key] = nil
                    job.task?.cancel()
                }
                waiter.resume(returning: nil)
            }
        }
        return Task.isCancelled ? nil : result
    }
}
