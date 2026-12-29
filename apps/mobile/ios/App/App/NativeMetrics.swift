import MetricKit

final class NativeMetrics: NSObject, MXMetricManagerSubscriber {
    static let shared = NativeMetrics()
    static var folder: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("diagnostics/metrics", isDirectory: true) }
    private let io = DispatchQueue(label: "ru.mora.metrics")
    private override init() { super.init(); MXMetricManager.shared.add(self) }
    func didReceive(_ payloads: [MXMetricPayload]) { for payload in payloads { save(payload.jsonRepresentation(), kind: "metrics") } }
    func didReceive(_ payloads: [MXDiagnosticPayload]) { for payload in payloads { save(payload.jsonRepresentation(), kind: "diagnostics") } }
    private func save(_ data: Data, kind: String) {
        guard data.count <= 4 * 1024 * 1024 else { return }
        io.async {
            do {
                let root = Self.folder, fm = FileManager.default
                try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: NativePreparationFiles.attributes)
                let name = "\(Int64(Date().timeIntervalSince1970 * 1000))-\(kind)-\(UUID().uuidString).json"
                try data.write(to: root.appendingPathComponent(name), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                let keys: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey]
                let files = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(keys)).filter { file in
                    guard file.lastPathComponent != name, file.pathExtension == "json" else { return false }
                    let parts = file.deletingPathExtension().lastPathComponent.split(separator: "-", maxSplits: 2, omittingEmptySubsequences: false)
                    guard parts.count == 3, Int64(parts[0]) != nil, parts[1] == "metrics" || parts[1] == "diagnostics",
                          UUID(uuidString: String(parts[2])) != nil else { return false }
                    let values = try file.resourceValues(forKeys: keys)
                    return values.isRegularFile == true && values.isSymbolicLink != true
                }.sorted { $0.lastPathComponent > $1.lastPathComponent }
                for old in files.dropFirst(19) { try fm.removeItem(at: old) }
            } catch { MoraPlaybackJournal.record("native.metrics.failed", ["reason": "persist"]) }
        }
    }
}
