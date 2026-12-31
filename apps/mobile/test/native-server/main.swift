import Foundation
import SQLite3

// NativeServer.swift with the real www/server-jsc.js (node apps/mobile/build.mjs --no-web) in macOS JavaScriptCore:
// boot, /api requests, and settings written to a real SQLite file at once.
let bundle = URL(fileURLWithPath: CommandLine.arguments[1])
let root = FileManager.default.temporaryDirectory.appendingPathComponent("mora-server-\(UUID().uuidString)")
defer { try? FileManager.default.removeItem(at: root) }

let server = NativeServer(root: root, script: try String(contentsOf: bundle, encoding: .utf8), services: .init(
    // two frames, both channels: 0.5, 0.25
    decode: { _, _, _ in let plane = [Float(0.5), 0.25].withUnsafeBufferPointer { Data(buffer: $0) }; return ([plane, plane], 48000, 1) },
    analyzerVersion: { "test" },
    analyze: { _, _ in nil }))
let lock = NSCondition()
var messages: [[String: Any]] = []
server.attach { message in
    lock.lock(); messages.append(message); lock.broadcast(); lock.unlock()
}
func wait(_ what: String, _ match: @escaping ([String: Any]) -> Bool) -> [String: Any] {
    lock.lock(); defer { lock.unlock() }
    let deadline = Date().addingTimeInterval(30)
    while true {
        if let hit = messages.first(where: match) { return hit }
        if let failure = messages.first(where: { $0["t"] as? String == "boot-error" }) { fatalError("boot-error: \(failure["error"] ?? "")") }
        guard lock.wait(until: deadline) else { fatalError("timed out waiting for \(what)") }
    }
}
var nextId = 0
func request(_ method: String, _ url: String, _ body: String? = nil, headers: [String: String] = [:]) -> (status: Int, text: String) {
    nextId += 1
    let id = Double(nextId)
    var h = headers
    if body != nil { h["content-type"] = "application/json" }
    server.send(["t": "req", "id": id, "method": method, "url": url, "headers": h, "body": body ?? NSNull()])
    _ = wait("end \(url)") { ($0["t"] as? String == "end" || $0["t"] as? String == "fail") && $0["id"] as? Double == id }
    lock.lock(); defer { lock.unlock() }
    let mine = messages.filter { $0["id"] as? Double == id }
    if let fail = mine.first(where: { $0["t"] as? String == "fail" }) { fatalError("\(url) failed: \(fail["error"] ?? "")") }
    let status = Int(mine.first { $0["t"] as? String == "head" }?["status"] as? Double ?? 0)
    let text = mine.filter { $0["t"] as? String == "chunk" }.map { m -> String in
        if let s = m["data"] as? String { return s }
        return String(decoding: m["data"] as? Data ?? Data(), as: UTF8.self)
    }.joined()
    return (status, text)
}

func evaluate(_ script: String) -> Any {
    let done = DispatchSemaphore(value: 0)
    var out: Any = NSNull()
    server.evaluate(script) { out = $0; done.signal() }
    done.wait()
    return out
}

server.start()
// Use a disposable 32-byte key for this temporary profile, matching the Keychain handoff.
server.send(["t": "secret-key", "key": String(repeating: "ab", count: 32)])
_ = wait("ready") { $0["t"] as? String == "ready" }

let health = request("GET", "/api/health")
assert(health.status == 200, "health \(health)")
let external = URL(string: "https://api.music.yandex.net/rotor/session/private123/tracks?private=1")!
precondition(NativeRequestTrace.remote(external) == "yandex /rotor/session/:id/tracks")
precondition(NativeRequestTrace.remote(URL(string: "https://private123.invalid/file")!) == "external")
precondition(NativeRequestTrace.local("GET", "/api/tracks/private123/lyrics?private=1") == "GET /api/tracks/:id/lyrics")
precondition(NativeNetworkFailure.category(URLError(.secureConnectionFailed)) == "tls")
precondition(NativeNetworkFailure.category(URLError(.cannotFindHost)) == "dns")
precondition(NativeNetworkFailure.category(URLError(.networkConnectionLost)) == "connection")
let library = request("GET", "/api/library")
assert(library.status == 200 && library.text == #"{"tracks":[]}"#, "library \(library)")
let put = request("PUT", "/api/settings", #"{"ui":{"motion":"full"}}"#)
assert(put.status < 300, "settings \(put)")
// diagnostics: each request with its path (never the query) and duration
assert(server.trace.contains { $0.contains("api GET /api/health ") } && server.trace.contains { $0.contains("ready after") }, "trace \(server.trace)")

var db: OpaquePointer?
assert(sqlite3_open_v2(root.appendingPathComponent("data/automix.sqlite").path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK)
var stmt: OpaquePointer?
assert(sqlite3_prepare_v2(db, "SELECT value FROM kv WHERE key = 'settings'", -1, &stmt, nil) == SQLITE_OK)
assert(sqlite3_step(stmt) == SQLITE_ROW)
let settings = String(cString: sqlite3_column_text(stmt, 0))
assert(settings.contains(#""motion":"full""#), settings)
sqlite3_finalize(stmt); sqlite3_close(db)

func nativeRequest(_ path: String, method: String = "GET", body: [String: Any]? = nil, timeout: Double = 2,
                   cancel: Bool = false, reattach: Bool = false) -> Result<[String: Any], Error> {
    let done = DispatchSemaphore(value: 0)
    var result: Result<[String: Any], Error>!
    let task = Task.detached {
        do { result = .success(try await server.request(method, path, body: body, timeout: timeout)) }
        catch { result = .failure(error) }
        done.signal()
    }
    if cancel { DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { task.cancel() } }
    if reattach {
        var pending = false
        for _ in 0..<100 {
            pending = evaluate("typeof globalThis.__releaseNativeDelayed === 'function'") as? Bool == true
            if pending { break }
            Thread.sleep(forTimeInterval: 0.01)
        }
        assert(pending, "native request was not dispatched before reattach")
        server.attach { message in lock.lock(); messages.append(message); lock.broadcast(); lock.unlock() }
        _ = evaluate("globalThis.__releaseNativeDelayed(); delete globalThis.__releaseNativeDelayed; 0")
    }
    assert(done.wait(timeout: .now() + 10) == .success, "native request never completed")
    return result
}
let nativeSettings = try nativeRequest("/api/settings").get()
let nativeLikes = try nativeRequest("/api/providers/yandex/likes/import?envelope=1").get()
precondition(nativeLikes["job"] is NSNull, "An absent likes import must cross the native JSON-object API without a decode error")
assert((nativeSettings["ui"] as? [String: Any])?["motion"] as? String == "full")
let nativePut = try nativeRequest("/api/settings", method: "PUT", body: ["automix": ["enabled": false]]).get()
assert((nativePut["automix"] as? [String: Any])?["enabled"] as? Bool == false)

// Native library writes use the real JSC routes and SQLite, including PATCH and duplicate entry IDs.
var libraryWriter: OpaquePointer?
assert(sqlite3_open(root.appendingPathComponent("data/automix.sqlite").path, &libraryWriter) == SQLITE_OK)
assert(sqlite3_exec(libraryWriter, """
    INSERT INTO tracks(id,content_hash,title,added_at,updated_at,saved) VALUES
      ('native-one','native-one','Одна',1,1,0),('native-two','native-two','Другая',2,2,1);
    INSERT INTO plays(track_id,started_at,played_ms,end_reason) VALUES('native-one',1,1000,'skip');
    """, nil, nil, nil) == SQLITE_OK, String(cString: sqlite3_errmsg(libraryWriter)))
sqlite3_close(libraryWriter)
let created = try nativeRequest("/api/playlists", method: "POST", body: ["name": "Нативный", "trackIds": ["native-one", "native-one", "native-two"]]).get()
let playlistID = created["id"] as! String
let playlistURL = "/api/playlists/" + playlistID
_ = try nativeRequest(playlistURL, method: "PATCH", body: ["name": "Переименован"]).get()
let playlist = try nativeRequest(playlistURL).get()
assert(playlist["name"] as? String == "Переименован")
let entries = playlist["entries"] as! [[String: Any]]
let entryIDs = entries.map { ($0["entryId"] as! NSNumber).intValue }
assert(entries.map { $0["trackId"] as! String } == ["native-one", "native-one", "native-two"] && Set(entryIDs).count == 3)
_ = try nativeRequest(playlistURL + "/order", method: "PUT", body: ["entryIds": entryIDs.reversed().map { $0 }]).get()
if case .success = nativeRequest(playlistURL + "/order", method: "PUT", body: ["entryIds": [entryIDs[0], entryIDs[0], entryIDs[2]]]) { fatalError("duplicate entry order was accepted") }
_ = try nativeRequest(playlistURL + "/tracks/\(entryIDs[0])", method: "DELETE").get()
let remaining = try nativeRequest(playlistURL).get()["entries"] as! [[String: Any]]
assert(remaining.map { ($0["entryId"] as! NSNumber).intValue } == [entryIDs[2], entryIDs[1]], "Removing one occurrence changed another")
let added = try nativeRequest(playlistURL + "/tracks", method: "POST", body: ["trackIds": ["native-one"]]).get()
assert((added["added"] as? NSNumber)?.intValue == 1)
_ = try nativeRequest("/api/tracks/native-one/reaction", method: "POST", body: ["value": 1]).get()
let savedLibrary = try nativeRequest("/api/library").get()["tracks"] as! [[String: Any]]
assert(savedLibrary.contains { $0["id"] as? String == "native-one" && ($0["reaction"] as? NSNumber)?.intValue == 1 }, "Like did not save a playback-only track")
let exported = try nativeRequest("/api/backup/playlists?playlist=" + playlistID).get()
assert((exported["playlists"] as? [[String: Any]])?.count == 1)
_ = try nativeRequest("/api/history", method: "DELETE").get()
let clearedHistory = try nativeRequest("/api/history").get()
assert((clearedHistory["items"] as? [Any])?.isEmpty == true)
let afterClear = try nativeRequest("/api/library").get()["tracks"] as! [[String: Any]]
assert(afterClear.contains { $0["id"] as? String == "native-one" && ($0["reaction"] as? NSNumber)?.intValue == 1 }, "Clearing history removed likes")
_ = try nativeRequest(playlistURL, method: "DELETE").get()
if case .success = nativeRequest(playlistURL) { fatalError("Deleted playlist still exists") }
let survivingLibrary = try nativeRequest("/api/library").get()
assert((survivingLibrary["tracks"] as? [Any])?.count == 2, "Deleting playlist deleted tracks")
print("Native library routes: PATCH, duplicate entries, reorder validation, add/remove, reactions, export and history passed")
if case .success = nativeRequest("/api/not-found") { fatalError("native accepted HTTP 404") }

// Native-only Yandex credentials endpoint rejects WebView page requests (even forged headers) and only serves Swift requests.
let pageCreds = request("GET", "/api/mobile/yandex-credentials")
assert(pageCreds.status == 403, "page request must not read yandex credentials: \(pageCreds)")
if case .success = nativeRequest("/api/mobile/yandex-credentials") { fatalError("disconnected credentials must fail with 409") }
var credsWriter: OpaquePointer?
assert(sqlite3_open(root.appendingPathComponent("data/automix.sqlite").path, &credsWriter) == SQLITE_OK)
assert(sqlite3_exec(credsWriter, #"INSERT INTO providers(id, config, secret, enabled, updated_at) VALUES ('yandex', '{}', '{"token":"test-oauth-tok"}', 1, 1);"#, nil, nil, nil) == SQLITE_OK)
sqlite3_close(credsWriter)
let nativeCreds = try nativeRequest("/api/mobile/yandex-credentials").get()
assert(nativeCreds["token"] as? String == "test-oauth-tok" && nativeCreds["apiBase"] as? String == "https://api.music.yandex.net", "native credentials mismatch: \(nativeCreds)")
let token = evaluate("moraHost.internalToken") as? String ?? ""
let forged = request("GET", "/api/mobile/yandex-credentials", nil, headers: ["x-mora-native": token, "X-Mora-Native": token])
assert(forged.status == 403, "forged x-mora-native header on page request was not stripped: \(forged)")
assert(sqlite3_open(root.appendingPathComponent("data/automix.sqlite").path, &credsWriter) == SQLITE_OK)
assert(sqlite3_exec(credsWriter, "DELETE FROM providers WHERE id = 'yandex';", nil, nil, nil) == SQLITE_OK)
sqlite3_close(credsWriter)
print("Native server: protected yandex credentials endpoint passed")
lock.lock()
assert(!messages.contains { (($0["id"] as? NSNumber)?.intValue ?? 0) < 0 }, "native response leaked to the page")
lock.unlock()

// Decoded planes reach the server as ArrayBuffers, as postMessage handed them to the worker (rpc.ts: new Float32Array(plane)).
_ = evaluate("""
globalThis.__originalReceive = globalThis.__moraReceive;
globalThis.__nativeAborted = [];
globalThis.__moraReceive = m => {
  if (m.t === 'abort' && m.id < 0) globalThis.__nativeAborted.push(m.id);
  if (m.url === '/api/native-hang') return;
  if (m.url === '/api/native-invalid' || m.url === '/api/native-delayed') {
    const reply = () => { postMessage({t:'head',id:m.id,status:200,headers:{}});
      postMessage({t:'chunk',id:m.id,data:m.url.endsWith('invalid')?'broken':'{"ok":true}'});
      postMessage({t:'end',id:m.id}); };
    if (m.url.endsWith('delayed')) globalThis.__releaseNativeDelayed = reply; else reply();
    return;
  }
  return globalThis.__originalReceive(m);
}; 0
""")
// Queue backpressure must not postpone Swift cancellation or dispatch a
// mutation that expired before the JavaScript thread could start it.
for cancel in [false, true] {
    let entered = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0)
    server.queue.async {
        entered.signal()
        _ = release.wait(timeout: .now() + 3)
    }
    precondition(entered.wait(timeout: .now() + 5) == .success)
    let began = ProcessInfo.processInfo.systemUptime
    let result = nativeRequest("/api/queue", method: "PUT", body: ["items": [], "testLateWrite": true],
                               timeout: cancel ? 2 : 0.1, cancel: cancel)
    let elapsed = ProcessInfo.processInfo.systemUptime - began
    release.signal()
    switch result {
    case .failure(is CancellationError) where cancel: break
    case .failure(let error as NativeServer.RequestFailure) where !cancel && error.timedOut: break
    default: fatalError("request ran after its budget expired")
    }
    precondition(elapsed < 2, "deadline waited for the blocked JS queue")
    let snapshot = try nativeRequest("/api/queue?native=1").get()
    precondition(snapshot["testLateWrite"] == nil)
}
let delayed = try nativeRequest("/api/native-delayed", reattach: true).get()
assert(delayed["ok"] as? Bool == true, "reattach aborted native request")
if case .success = nativeRequest("/api/native-invalid") { fatalError("native accepted invalid JSON") }
if case .success = nativeRequest("/api/native-hang", timeout: 0.05) { fatalError("native request did not time out") }
switch nativeRequest("/api/native-hang", cancel: true) {
case .failure(is CancellationError): break
default: fatalError("native cancellation was not preserved")
}
assert((evaluate("globalThis.__nativeAborted.length") as? Double ?? 0) >= 2, "native timeouts/cancellation did not abort server work")
_ = evaluate("globalThis.__moraReceive = globalThis.__originalReceive; 0")
_ = evaluate("""
(() => { const prev = self.onmessage; globalThis.__decoded = null;
  self.onmessage = (e) => { const m = e.data;
    if (m.t === 'rpc-res' && m.id === 900001) { const p = m.value.planes[0]; globalThis.__decoded = [p instanceof ArrayBuffer, new Float32Array(p).length, new Float32Array(p)[1]]; self.onmessage = prev; }
    else prev(e); };
  postMessage({ t: 'rpc', id: 900001, op: 'decode', args: { bytes: new Uint8Array([1, 2, 3]).buffer, sampleRate: 44100, channels: 2, format: 'f32le' } });
  return 0; })()
""")
var decoded: [Any] = []
for _ in 0..<100 where decoded.isEmpty { decoded = evaluate("globalThis.__decoded") as? [Any] ?? []; if decoded.isEmpty { Thread.sleep(forTimeInterval: 0.05) } }
assert(decoded.count == 3 && decoded[0] as? Bool == true && decoded[1] as? Double == 2 && decoded[2] as? Double == 0.25, "decoded \(decoded)")

// Deep recursion fits: JavaScriptCore's stack limit follows the thread's stack (512 KB on a GCD thread overflowed).
let depth = evaluate("(() => { const f = (n) => n ? f(n - 1) + 1 : 0; try { return f(30000); } catch (e) { return String(e); } })()")
assert(depth as? Double == 30000, "recursion \(depth)")

// A reloaded WebView attaches again and must get ready again (the server outlives the page).
lock.lock(); messages.removeAll(); lock.unlock()
server.attach { message in lock.lock(); messages.append(message); lock.broadcast(); lock.unlock() }
_ = wait("ready again") { $0["t"] as? String == "ready" }

// A script that throws while loading is a boot error, not a silent hang.
let broken = NativeServer(root: root.appendingPathComponent("broken"), script: "throw new Error('полифил не найден')", services: .init(
    decode: { _, _, _ in throw CocoaError(.featureUnsupported) }, analyzerVersion: { "test" }, analyze: { _, _ in nil }))
let failed = DispatchSemaphore(value: 0)
var bootError = ""
broken.attach { if $0["t"] as? String == "boot-error" { bootError = $0["error"] as? String ?? ""; failed.signal() } }
broken.start()
assert(failed.wait(timeout: .now() + 10) == .success && bootError.contains("полифил не найден"), "boot error \(bootError)")
print("Native server passed")
