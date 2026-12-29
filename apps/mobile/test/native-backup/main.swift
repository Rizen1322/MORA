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
// A user's exported JSON and a directory with a backup-like name are not snapshots.
let manual = folder.appendingPathComponent("auto-000-notes.json")
let nested = folder.appendingPathComponent("auto-0000000000000000-\(UUID().uuidString).json", isDirectory: true)
try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: false)
let other = nested.appendingPathComponent("keep.txt")
try Data("notes".utf8).write(to: manual)
try Data("keep".utf8).write(to: other)
guard let next = try NativeBackupStore.save(text(7), folder: folder) else { fatalError("Missing new snapshot") }
let kept = try FileManager.default.contentsOfDirectory(atPath: folder.path)
precondition(kept.contains(next.lastPathComponent))
precondition(FileManager.default.fileExists(atPath: manual.path) && FileManager.default.fileExists(atPath: other.path))
precondition(kept.count == 7)
do { _ = try NativeBackupStore.save("broken", folder: folder); assertionFailure("Accepted corrupt backup") } catch {}
do { _ = try NativeBackupStore.save(#"{"format":"mora-playlists","version":1,"tracks":[],"playlists":[],"token":"secret"}"#, folder: folder); assertionFailure("Accepted credentials") } catch {}
print("Native backup retention passed")
