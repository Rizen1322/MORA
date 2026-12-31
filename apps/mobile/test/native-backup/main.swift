import Foundation

let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
defer { try? FileManager.default.removeItem(at: folder) }
func text(_ n: Int) -> String { #"{"format":"mora-playlists","version":1,"origin":"test","createdAt":"now","tracks":[],"playlists":[],"revision":\#(n)}"# }
let first = try NativeBackupStore.save(text(0), folder: folder)
assert(first != nil)
let same = try NativeBackupStore.save(text(0), folder: folder)
assert(same == nil)
for n in 1...6 { _ = try NativeBackupStore.save(text(n), folder: folder) }
let names = try FileManager.default.contentsOfDirectory(atPath: folder.path)
assert(names.count == 5)
do { _ = try NativeBackupStore.save("broken", folder: folder); assertionFailure("Accepted corrupt backup") } catch {}
do { _ = try NativeBackupStore.save(#"{"format":"mora-playlists","version":1,"tracks":[],"playlists":[],"token":"secret"}"#, folder: folder); assertionFailure("Accepted credentials") } catch {}
print("Native backup retention passed")

// Rotation owns only files it generated. Never recursively remove an unrelated
// directory in Documents, even one whose name looks exactly like a backup.
let library = folder.appendingPathComponent("library", isDirectory: true)
let directory = library.appendingPathComponent("auto-0000000000000000-\(UUID().uuidString).json", isDirectory: true)
try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
let marker = directory.appendingPathComponent("keep")
let named = library.appendingPathComponent("auto-manual.json")
let link = library.appendingPathComponent("auto-0000000000000001-\(UUID().uuidString).json")
try Data("keep".utf8).write(to: marker)
try Data(text(3).utf8).write(to: named)
try FileManager.default.createSymbolicLink(at: link, withDestinationURL: named)
let linkedRoot = folder.appendingPathComponent("alias", isDirectory: true)
try FileManager.default.createSymbolicLink(at: linkedRoot, withDestinationURL: library)
precondition((try? NativeBackupStore.files(in: linkedRoot)) == nil)
precondition((try? NativeBackupStore.read(link.lastPathComponent, in: library)) == nil)
precondition((try? NativeBackupStore.files(in: library))?.map(\.lastPathComponent) == [named.lastPathComponent])

// Simulate a clock correction with five pre-existing automatic backups dated
// later than now. The newest revision must exist, sort first and deduplicate.
for n in 0..<5 {
    let future = library.appendingPathComponent("auto-000900000000000\(n)-\(UUID().uuidString).json")
    try Data(text(n).utf8).write(to: future)
}
guard let fresh = try NativeBackupStore.save(text(12), folder: library) else { fatalError("Missing new revision") }
let visible = try NativeBackupStore.files(in: library)
precondition(visible.count == 6 && visible.first?.lastPathComponent == fresh.lastPathComponent)
precondition((try? NativeBackupStore.read(fresh.lastPathComponent, in: library)) == text(12))
let duplicate = try NativeBackupStore.save(text(12), folder: library)
precondition(duplicate == nil)
precondition((try? NativeBackupStore.read(named.lastPathComponent, in: library)) == text(3))
precondition(FileManager.default.fileExists(atPath: marker.path) && FileManager.default.fileExists(atPath: link.path))
print("Native backup clock correction, generated files, directory and link isolation passed")
