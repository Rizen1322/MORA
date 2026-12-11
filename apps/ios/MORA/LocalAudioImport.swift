import AVFoundation
import Foundation

enum LocalAudioImport {
    static func copy(from url: URL, into directory: URL) async throws -> LocalTrack {
        try Task.checkCancellation()
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let id = UUID()
        let ext = url.pathExtension.lowercased().filter { $0.isLetter || $0.isNumber }.prefix(10)
        let name = "\(id.uuidString).\(ext.isEmpty ? "audio" : String(ext))"
        let staging = directory.appendingPathComponent("incoming-\(name)")
        let destination = directory.appendingPathComponent(name)
        defer { try? FileManager.default.removeItem(at: staging) }
        try FileManager.default.copyItem(at: url, to: staging)
        try Task.checkCancellation()
        let audio = try AVAudioFile(forReading: staging)
        let duration = Double(audio.length) / audio.processingFormat.sampleRate
        guard duration.isFinite, duration > 0 else { throw CocoaError(.fileReadCorruptFile) }
        var title = url.deletingPathExtension().lastPathComponent
        var artist = "Неизвестный исполнитель"
        var artwork: Data?
        let asset = AVURLAsset(url: staging)
        if let metadata = try? await asset.load(.commonMetadata) {
            for item in metadata {
                try Task.checkCancellation()
                if item.commonKey == .commonKeyTitle, let value = try? await item.load(.stringValue), !value.isEmpty { title = value }
                if item.commonKey == .commonKeyArtist, let value = try? await item.load(.stringValue), !value.isEmpty { artist = value }
                if item.commonKey == .commonKeyArtwork, let value = try? await item.load(.dataValue), value.count <= 3 * 1024 * 1024 { artwork = value }
            }
        }
        try Task.checkCancellation()
        let artworkName = artwork == nil ? nil : "\(id.uuidString)-cover.img"
        do {
            if let data = artwork, let name = artworkName {
                try data.write(to: directory.appendingPathComponent(name), options: .atomic)
            }
            try FileManager.default.moveItem(at: staging, to: destination)
            try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: destination.path)
        } catch {
            try? FileManager.default.removeItem(at: destination)
            if let name = artworkName { try? FileManager.default.removeItem(at: directory.appendingPathComponent(name)) }
            throw error
        }
        return LocalTrack(id: id, fileName: name, title: title, artist: artist, duration: duration, artworkName: artworkName, liked: false)
    }
}
