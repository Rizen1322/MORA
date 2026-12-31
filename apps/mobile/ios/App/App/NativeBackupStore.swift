import Foundation
import CryptoKit

enum NativeBackupStore {
    static let maximumBytes = 16 * 1024 * 1024
    private static let lock = NSLock()
    static var folder: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("backup", isDirectory: true) }

    private static func hasDirectory(_ root: URL) throws -> Bool {
        guard root.isFileURL else { throw CocoaError(.fileReadInvalidFileName) }
        do {
            let attributes = try FileManager.default.attributesOfItem(atPath: root.path)
            guard attributes[.type] as? FileAttributeType == .typeDirectory else {
                throw CocoaError(.fileReadInvalidFileName)
            }
            return true
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return false
        }
    }

    /// Older named exports are still readable. Only our timestamp + UUID
    /// filenames take part in automatic rotation.
    private static func automaticStamp(_ name: String) -> Int64? {
        guard name.utf8.count == 63, name.hasPrefix("auto-"), name.hasSuffix(".json") else { return nil }
        let parts = name.dropLast(5).split(separator: "-", maxSplits: 2)
        guard parts.count == 3, parts[1].utf8.count == 16,
              parts[1].utf8.allSatisfy({ (48...57).contains($0) }),
              UUID(uuidString: String(parts[2])) != nil else { return nil }
        return Int64(parts[1])
    }

    static func files(in root: URL = folder) throws -> [URL] {
        guard try hasDirectory(root) else { return [] }
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey]
        let files = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(keys))
        let entries = try files.compactMap { file -> (URL, Int64)? in
            let name = file.lastPathComponent
            guard name.hasPrefix("auto-"), name.hasSuffix(".json") else { return nil }
            let values = try file.resourceValues(forKeys: keys)
            guard values.isRegularFile == true, values.isSymbolicLink != true else { return nil }
            return (file, automaticStamp(name) ?? -1)
        }
        return entries.sorted { a, b in
            if a.1 != b.1 { return a.1 > b.1 }
            return a.0.lastPathComponent > b.0.lastPathComponent
        }.map { $0.0 }
    }
    private static func validated(_ text: String) throws -> (Data, Data) {
        let data = Data(text.utf8)
        guard data.count <= maximumBytes,
              var object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["format"] as? String == "mora-playlists", object["version"] as? Int == 1,
              object["tracks"] is [Any], object["playlists"] is [Any] else { throw CocoaError(.fileReadCorruptFile) }
        func safe(_ value: Any) -> Bool {
            if let map = value as? [String: Any] {
                return map.allSatisfy { key, value in !["token", "secret", "password", "authorization", "audio", "path", "url"].contains(key.lowercased()) && safe(value) }
            }
            if let list = value as? [Any] { return list.allSatisfy(safe) }
            return true
        }
        guard safe(object) else { throw CocoaError(.fileReadCorruptFile) }
        object.removeValue(forKey: "createdAt")
        let content = try JSONSerialization.data(withJSONObject: object, options: .sortedKeys)
        return (data, Data(SHA256.hash(data: content)))
    }
    @discardableResult static func save(_ text: String, folder root: URL = folder) throws -> URL? {
        lock.lock(); defer { lock.unlock() }
        let (data, digest) = try validated(text)
        let managed = try files(in: root).filter { automaticStamp($0.lastPathComponent) != nil }
        if let last = managed.first,
           let previous = try? load(last.lastPathComponent, in: root), previous.digest == digest { return nil }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        guard try hasDirectory(root) else { throw CocoaError(.fileReadNoSuchFile) }
        // Same-millisecond writes and a clock correction must not allow a
        // directory sort to evict the new backup as soon as it is written.
        let lastStamp = managed.first.flatMap { automaticStamp($0.lastPathComponent) } ?? 0
        let next = max(lastStamp + 1, Int64(Date().timeIntervalSince1970 * 1000))
        guard next < 10_000_000_000_000_000 else { throw CocoaError(.fileWriteInvalidFileName) }
        let stamp = String(format: "%016lld", next)
        let file = root.appendingPathComponent("auto-\(stamp)-\(UUID().uuidString).json")
        try data.write(to: file, options: .atomic)
        #if os(iOS)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: file.path)
        #endif
        for old in managed.dropFirst(4) {
            let attributes = try FileManager.default.attributesOfItem(atPath: old.path)
            if attributes[.type] as? FileAttributeType == .typeRegular {
                try FileManager.default.removeItem(at: old)
            }
        }
        return file
    }
    static func read(_ name: String, in root: URL = folder) throws -> String {
        try load(name, in: root).text
    }
    private static func load(_ name: String, in root: URL) throws -> (text: String, digest: Data) {
        guard name == URL(fileURLWithPath: name).lastPathComponent, name.hasPrefix("auto-"), name.hasSuffix(".json"),
              !name.contains("/"), !name.contains("\\") else { throw CocoaError(.fileReadInvalidFileName) }
        guard try hasDirectory(root) else { throw CocoaError(.fileReadNoSuchFile) }
        let candidate = root.appendingPathComponent(name)
        let file = candidate.resolvingSymlinksInPath()
        let attributes = try FileManager.default.attributesOfItem(atPath: candidate.path)
        guard attributes[.type] as? FileAttributeType == .typeRegular,
              file.deletingLastPathComponent().path == root.resolvingSymlinksInPath().path else {
            throw CocoaError(.fileReadInvalidFileName)
        }
        let data = try readData(file)
        guard let text = String(data: data, encoding: .utf8) else { throw CocoaError(.fileReadCorruptFile) }
        return (text, try validated(text).1)
    }
    static func readData(_ file: URL) throws -> Data {
        let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard values.isRegularFile == true, let size = values.fileSize else { throw CocoaError(.fileReadCorruptFile) }
        let oversized = NSError(domain: "MORABackup", code: 2, userInfo: [NSLocalizedDescriptionKey: "Файл больше 16 МБ"])
        guard size <= maximumBytes else { throw oversized }
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        let data = try handle.read(upToCount: maximumBytes + 1) ?? Data()
        guard data.count <= maximumBytes else { throw oversized }
        return data
    }
    #if MORA_ICLOUD
    static func cloudFolder() throws -> URL {
        guard let root = FileManager.default.url(forUbiquityContainerIdentifier: "iCloud.ru.mora.player") else {
            throw NSError(domain: "MORABackup", code: 1, userInfo: [NSLocalizedDescriptionKey: "Локальная копия сохранена; контейнер iCloud недоступен для этой подписи"])
        }
        return root.appendingPathComponent("Documents/MORA/backup", isDirectory: true)
    }
    #endif
}
