import Foundation
import JavaScriptCore
import Security
import SQLite3

/// apps/server in JavaScriptCore inside the app process (www/server-jsc.js), instead of a WebView worker.
/// The JS side of the contract is apps/mobile/src/jsc/host.ts; the messages are the worker protocol of
/// apps/mobile/src/shared/protocol.ts, so the page talks to it exactly as it talked to the worker.
/// Everything that touches the JSContext runs on `queue`.
final class NativeServer {
    struct Services {
        /// Whole-file decode to one Float32 plane per channel at `sampleRate` (the page's WebAudio decode before).
        var decode: (_ bytes: Data, _ sampleRate: Double, _ channels: Int) throws -> (planes: [Data], sourceRate: Double, duration: Double)
        var analyzerVersion: () -> String
        /// TrackAnalysis of an audio file; nil when cancelled.
        var analyze: (_ file: URL, _ cancelled: @escaping () -> Bool) throws -> [String: Any]?
    }

    let root: URL
    /// Its own thread, not a GCD queue: JavaScriptCore sizes its stack limit from the thread's stack, and GCD
    /// threads have 512 KB, which deep provider code overflowed ("Maximum call stack size exceeded").
    let queue = ServerThread(name: "ru.mora.server", stackSize: 16 << 20)
    private let timerQueue = DispatchQueue(label: "ru.mora.server.timers", qos: .userInitiated)
    /// Server → page messages (head/chunk/end/fail/ready/boot-error), called on `queue`. Binary parts are Data.
    /// Set through `attach`, which may be called again when the WebView reloads.
    private var onMessage: (([String: Any]) -> Void)?
    private(set) var booted = false
    private var bootError: String?
    private var loading = false
    /// Requests of the attached page still owed a reply; replies to anything else are dropped.
    private var open = Set<Int>()
    private struct NativeReply {
        let gate: NativeReplyGate
        var status = 0
        var data = Data()
    }
    private var nativeReplies: [Int: NativeReply] = [:]
    private var nextNativeId = -1 // page requests use non-negative IDs
    /// Per-process secret visible only to NativeServer and the private JSC context; stripped from page requests.
    private let internalToken = UUID().uuidString
    struct RequestFailure: LocalizedError {
        let message: String
        var status: Int? = nil
        var timedOut = false
        var providerCode: String? = nil
        var retryAfterSeconds: Int? = nil
        var errorDescription: String? { message }
    }
    /// Diagnostics (MoraAudioPlugin.diagnosticReport): what each request, download and long JS call cost.
    /// Only allowlisted route labels, sizes and timings. Reporting never waits for JavaScript.
    private let traceLock = NSLock()
    private var traceLines: [String] = []
    private var requestStart: [Int: (path: String, at: Double, bytes: Int)] = [:]
    private let bootAt = ProcessInfo.processInfo.systemUptime
    var trace: [String] { traceLock.lock(); defer { traceLock.unlock() }; return traceLines }
    private let services: Services
    private let script: String
    private var context: JSContext!
    private var timers: [Int: DispatchSourceTimer] = [:]
    private var fds = Set<Int32>()
    private var dbs: [Int: SQLiteConnection] = [:]
    private var nextDb = 1
    private var requests: [Int: URLSessionTask] = [:]
    private var analyses: [Int: CancelFlag] = [:]
    private var nextAnalysis = 1
    private let work = DispatchQueue(label: "ru.mora.server.work", qos: .utility, attributes: .concurrent)
    private let outboundHTTP = OutboundHTTP()

    private final class OutboundHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        typealias Reply = (Data?, HTTPURLResponse?, Error?) -> Void

        private struct Transfer {
            let limit: Int
            let redirect: String
            let reply: Reply
            var data = Data()
        }

        private let queue = DispatchQueue(label: "ru.mora.server.http")
        private var transfers: [Int: Transfer] = [:]
        private lazy var session: URLSession = {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = 25
            config.timeoutIntervalForResource = 120
            config.waitsForConnectivity = true
            let delegates = OperationQueue()
            delegates.maxConcurrentOperationCount = 1
            delegates.underlyingQueue = queue
            return URLSession(configuration: config, delegate: self, delegateQueue: delegates)
        }()

        func task(for request: URLRequest, limit: Int, redirect: String, reply: @escaping Reply) -> URLSessionTask {
            queue.sync {
                let task = session.dataTask(with: request)
                transfers[task.taskIdentifier] = Transfer(limit: limit, redirect: redirect, reply: reply)
                return task
            }
        }

        func invalidate() { queue.async { self.session.invalidateAndCancel() } }

        private func finish(_ task: URLSessionTask, error: Error?) {
            guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
            transfer.reply(error == nil ? transfer.data : nil, task.response as? HTTPURLResponse, error)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            guard let transfer = transfers[dataTask.taskIdentifier] else { completionHandler(.cancel); return }
            let noBody = dataTask.currentRequest?.httpMethod == "HEAD" ||
                [204, 205, 304].contains((response as? HTTPURLResponse)?.statusCode ?? 0)
            if !noBody, response.expectedContentLength > Int64(transfer.limit) {
                finish(dataTask, error: URLError(.dataLengthExceedsMaximum))
                completionHandler(.cancel)
            } else { completionHandler(.allow) }
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            let id = dataTask.taskIdentifier
            guard let remaining = transfers[id].map({ $0.limit - $0.data.count }) else { return }
            guard data.count <= remaining else {
                finish(dataTask, error: URLError(.dataLengthExceedsMaximum)); dataTask.cancel(); return
            }
            transfers[id]?.data.append(data)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            switch transfers[task.taskIdentifier]?.redirect {
            case "follow": completionHandler(request)
            case "manual": completionHandler(nil)
            default:
                finish(task, error: URLError(.httpTooManyRedirects))
                completionHandler(nil); task.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            finish(task, error: error)
        }
    }

    deinit { outboundHTTP.invalidate() }

    init(root: URL, script: String, services: Services) {
        self.root = root.standardizedFileURL
        self.script = script
        self.services = services
    }

    func start() {
        queue.async { self.boot() }
    }

    /// (Re)connects a page. The server outlives the WebView (iOS reloads it under memory pressure): a new
    /// page gets `ready` (or the boot error) again, and requests of the previous one are aborted, so their
    /// replies never land on the new page's requests with the same ids.
    func attach(_ handler: @escaping ([String: Any]) -> Void) {
        queue.async {
            for id in self.open {
                self.requestStart.removeValue(forKey: id)
                self.receive(["t": "abort", "id": Double(id)])
            }
            self.open.removeAll()
            self.onMessage = handler
            if let error = self.bootError { handler(["t": "boot-error", "error": error]) }
            else if self.booted { handler(["t": "ready"]) }
        }
    }

    /// Page → server: the same messages the page posted to the worker.
    func send(_ message: [String: Any]) {
        queue.async {
            if ["req", "abort"].contains(message["t"] as? String ?? ""),
               let id = (message["id"] as? NSNumber)?.intValue, id < 0 { return }
            var outgoing = message
            if outgoing["t"] as? String == "req", let id = (outgoing["id"] as? NSNumber)?.intValue {
                self.open.insert(id)
                self.requestStart[id] = (NativeRequestTrace.local(outgoing), ProcessInfo.processInfo.systemUptime, 0)
                if let headers = outgoing["headers"] as? [String: Any] {
                    outgoing["headers"] = headers.filter { $0.key.lowercased() != "x-mora-native" }
                }
            }
            if outgoing["t"] as? String == "abort", let id = (outgoing["id"] as? NSNumber)?.intValue {
                // MiniFastify.abort does not owe us a final end message.
                self.open.remove(id)
                self.requestStart.removeValue(forKey: id)
            }
            self.timed("message") { self.receive(outgoing) }
        }
    }

    /// Swift screens use the existing API directly; page reloads cannot abort these requests.
    func request(_ method: String, _ path: String, body: [String: Any]? = nil, timeout: Double = 30) async throws -> [String: Any] {
        guard ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(method), path.hasPrefix("/api/"), !path.contains("\n") else { throw URLError(.badURL) }
        try Task.checkCancellation()
        let timedOut = RequestFailure(message: "Превышено время ожидания ответа", timedOut: true)
        guard timeout.isFinite, timeout > 0 else { throw timedOut }
        let started = ProcessInfo.processInfo.systemUptime
        let deadline = DispatchTime.now() + timeout
        let text = try body.map { String(decoding: try JSONSerialization.data(withJSONObject: $0), as: UTF8.self) }
        let gate = NativeReplyGate()
        return try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { continuation in
                let timer = DispatchSource.makeTimerSource(queue: timerQueue)
                timer.schedule(deadline: deadline)
                timer.setEventHandler { [weak self, weak gate] in
                    guard let self, let gate else { return }
                    self.abortNative(gate, error: timedOut)
                }
                guard gate.install(continuation, timer: timer) else { return }
                queue.async {
                    guard !gate.isFinished else { return }
                    guard DispatchTime.now() < deadline else { gate.finish(.failure(timedOut)); return }
                    guard self.booted else {
                        gate.finish(.failure(RequestFailure(message: self.bootError ?? "Медиатека ещё загружается")))
                        return
                    }
                    let id = self.nextNativeId; self.nextNativeId -= 1
                    self.nativeReplies[id] = NativeReply(gate: gate)
                    self.requestStart[id] = (NativeRequestTrace.local(method, path), started, 0)
                    var headers: [String: String] = ["x-mora-native": self.internalToken]
                    if text != nil { headers["content-type"] = "application/json" }
                    guard !gate.isFinished else {
                        self.finishNative(id, .failure(CancellationError()))
                        return
                    }
                    self.receive(["t": "req", "id": id, "method": method, "url": path,
                                  "headers": headers, "body": text as Any? ?? NSNull()])
                }
            }
        }, onCancel: {
            self.abortNative(gate, error: CancellationError())
        })
    }

    /// Complete the Swift caller even while JavaScript is busy. Only the server
    /// thread can touch the context, so enqueue its cleanup before resuming.
    private func abortNative(_ gate: NativeReplyGate, error: Error) {
        gate.finish(.failure(error)) {
            self.queue.async {
                if let id = self.nativeReplies.first(where: { $0.value.gate === gate })?.key {
                    self.finishNative(id, .failure(error), abort: true)
                }
            }
        }
    }

    private func finishNative(_ id: Int, _ result: Result<[String: Any], Error>, abort: Bool = false) {
        guard let reply = nativeReplies.removeValue(forKey: id) else { return }
        if let r = requestStart.removeValue(forKey: id) {
            note(String(format: "native %@ %.0f ms %d KB", r.path, (ProcessInfo.processInfo.systemUptime - r.at) * 1000, reply.data.count / 1024))
        }
        if abort { receive(["t": "abort", "id": id]) }
        reply.gate.finish(result)
    }

    private func nativeMessage(_ message: [String: Any], id: Int) {
        guard var reply = nativeReplies[id] else { return }
        switch message["t"] as? String {
        case "head": reply.status = (message["status"] as? NSNumber)?.intValue ?? 0
        case "chunk":
            let bytes = message["data"] as? Data ?? Data((message["data"] as? String ?? "").utf8)
            guard reply.data.count + bytes.count <= 16 * 1024 * 1024 else {
                finishNative(id, .failure(RequestFailure(message: "Ответ медиатеки слишком большой")), abort: true); return
            }
            reply.data.append(bytes)
        case "fail":
            finishNative(id, .failure(RequestFailure(message: message["error"] as? String ?? "Медиатека не ответила"))); return
        case "end":
            do {
                let value = try JSONSerialization.jsonObject(with: reply.data) as? [String: Any]
                guard (200..<300).contains(reply.status) else {
                    let category = value?["providerCode"] as? String
                    if category == "cancelled" { throw CancellationError() }
                    throw RequestFailure(message: value?["error"] as? String ?? "Ошибка медиатеки (\(reply.status))",
                                         status: reply.status, providerCode: category,
                                         retryAfterSeconds: value?["retryAfterSeconds"] as? Int)
                }
                guard let value else { throw RequestFailure(message: "Неверный ответ медиатеки") }
                finishNative(id, .success(value))
            } catch { finishNative(id, .failure(error)) }
            return
        default: return
        }
        nativeReplies[id] = reply
    }

    /// Runs `script` in the server's context and hands back its plain value (tests).
    func evaluate(_ script: String, _ done: @escaping (Any) -> Void) {
        queue.async { done(self.swift(self.context?.evaluateScript(script))) }
    }

    private func note(_ line: String) {
        traceLock.lock(); defer { traceLock.unlock() }
        traceLines.append(String(format: "%8.2f ", ProcessInfo.processInfo.systemUptime - bootAt) + line)
        if traceLines.count > 400 { traceLines.removeFirst(traceLines.count - 400) }
    }
    /// A JS entry that holds `queue` this long delays every other request: worth seeing in diagnostics.
    private func timed(_ what: String, _ body: () -> Void) {
        let start = ProcessInfo.processInfo.systemUptime
        body()
        let ms = (ProcessInfo.processInfo.systemUptime - start) * 1000
        if ms >= 100 { note(String(format: "js %@ %.0f ms", what, ms)) }
    }

    private func receive(_ message: [String: Any]) {
        guard let context, let receive = context.objectForKeyedSubscript("__moraReceive") else { return }
        receive.call(withArguments: [js(message)])
    }

    private func failBoot(_ text: String) {
        guard bootError == nil, !booted else { return }
        bootError = text
        onMessage?(["t": "boot-error", "error": text])
    }

    private func boot() {
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        #if os(iOS)
        // Playback continues after the screen locks: the library must stay readable then.
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: root.path)
        #endif
        guard let vm = JSVirtualMachine(), let context = JSContext(virtualMachine: vm) else { failBoot("JavaScriptCore недоступен"); return }
        self.context = context
        context.name = "MORA server"
        context.exceptionHandler = { [weak self] _, value in
            guard let self else { return }
            let text = "\(value?.toString() ?? "?")\n\(value?.forProperty("stack")?.toString() ?? "")"
            self.log("error", "uncaught: \(text)")
            self.note("js uncaught")
            // a throw while the script loads is a failed boot; the worker's boot().catch covers the async part
            if self.loading { self.failBoot(text) }
        }
        context.setObject(makeHost(), forKeyedSubscript: "moraHost" as NSString)
        loading = true
        context.evaluateScript(script, withSourceURL: URL(string: "capacitor://localhost/server-jsc.js"))
        loading = false
    }

    // MARK: - JS ⇄ Swift values

    private var ctx: JSContextRef { context.jsGlobalContextRef }

    /// Plain data out of JS: typed arrays and ArrayBuffers become Data.
    private func swift(_ value: JSValue?) -> Any {
        guard let value, !value.isNull, !value.isUndefined else { return NSNull() }
        if value.isBoolean { return value.toBool() }
        if value.isNumber { return value.toDouble() }
        if value.isString { return value.toString() ?? "" }
        if let data = bytes(value) { return data }
        if value.isArray {
            let count = Int(value.forProperty("length")?.toInt32() ?? 0)
            return (0..<count).map { swift(value.atIndex($0)) }
        }
        guard let object = JSValueToObject(ctx, value.jsValueRef, nil) else { return NSNull() }
        let names = JSObjectCopyPropertyNames(ctx, object)
        defer { JSPropertyNameArrayRelease(names) }
        var out: [String: Any] = [:]
        for i in 0..<JSPropertyNameArrayGetCount(names) {
            let name = JSPropertyNameArrayGetNameAtIndex(names, i)!
            let key = JSStringCopyCFString(kCFAllocatorDefault, name) as String
            let v = value.forProperty(key)
            if v?.isUndefined == true || v?.isObject == true && JSObjectIsFunction(ctx, JSValueToObject(ctx, v!.jsValueRef, nil)) { continue }
            out[key] = swift(v)
        }
        return out
    }

    private func bytes(_ value: JSValue) -> Data? {
        let type = JSValueGetTypedArrayType(ctx, value.jsValueRef, nil)
        guard type != kJSTypedArrayTypeNone, let object = JSValueToObject(ctx, value.jsValueRef, nil) else { return nil }
        if type == kJSTypedArrayTypeArrayBuffer {
            let length = JSObjectGetArrayBufferByteLength(ctx, object, nil)
            guard length > 0, let pointer = JSObjectGetArrayBufferBytesPtr(ctx, object, nil) else { return Data() }
            return Data(bytes: pointer, count: length)
        }
        let length = JSObjectGetTypedArrayByteLength(ctx, object, nil)
        // JSC returns the backing-buffer base, not the view's first byte.
        guard length > 0, let pointer = JSObjectGetTypedArrayBytesPtr(ctx, object, nil) else { return Data() }
        return Data(bytes: pointer.advanced(by: JSObjectGetTypedArrayByteOffset(ctx, object, nil)), count: length)
    }

    private func uint8Array(_ data: Data) -> JSValue {
        guard let array = JSObjectMakeTypedArray(ctx, kJSTypedArrayTypeUint8Array, data.count, nil) else { return JSValue(nullIn: context) }
        if !data.isEmpty, let target = JSObjectGetTypedArrayBytesPtr(ctx, array, nil) {
            data.withUnsafeBytes { if let source = $0.baseAddress { memcpy(target, source, data.count) } }
        }
        return JSValue(jsValueRef: array, in: context)
    }

    private func js(_ value: Any?) -> JSValue {
        switch value {
        case nil, is NSNull: return JSValue(nullIn: context)
        // messages carry ArrayBuffers, as postMessage gave the worker (rpc.ts reads `new Float32Array(plane)`)
        case let data as Data: return uint8Array(data).forProperty("buffer")
        case let string as String: return JSValue(object: string, in: context)
        case let number as NSNumber:
            return CFGetTypeID(number) == CFBooleanGetTypeID() ? JSValue(bool: number.boolValue, in: context) : JSValue(double: number.doubleValue, in: context)
        case let list as [Any]:
            let array = JSValue(newArrayIn: context)!
            for (i, item) in list.enumerated() { array.setValue(js(item), at: i) }
            return array
        case let map as [String: Any]:
            let object = JSValue(newObjectIn: context)!
            for (k, v) in map { object.setValue(js(v), forProperty: k) }
            return object
        default: return JSValue(object: value, in: context)
        }
    }

    /// Makes the current host call throw an Error with a Node-style `code` in JS.
    @discardableResult private func fail(_ code: String, _ message: String) -> JSValue? {
        let error = JSValue(newErrorFromMessage: "\(code): \(message)", in: context)
        error?.setValue(code, forProperty: "code")
        context.exception = error
        return nil
    }

    private func log(_ level: String, _ text: String) {
        // Exceptions and provider diagnostics can include authenticated URLs,
        // account data or local paths. Neither OS logs nor shared traces need them.
        if level == "error" || level == "warn" { NSLog("[server %@] %d bytes", level, text.utf8.count) }
    }

    // MARK: - host

    private func makeHost() -> JSValue {
        let host = JSValue(newObjectIn: context)!
        func set(_ object: JSValue, _ name: String, _ block: Any) { object.setObject(block, forKeyedSubscript: name as NSString) }

        set(host, "log", { [unowned self] (level: String, text: String) in self.log(level, text) } as @convention(block) (String, String) -> Void)
        set(host, "post", { [unowned self] (message: JSValue) in self.route(message) } as @convention(block) (JSValue) -> Void)
        set(host, "timer", { [unowned self] (id: Int, ms: Double, repeating: Bool) in self.arm(id, ms, repeating) } as @convention(block) (Int, Double, Bool) -> Void)
        set(host, "clearTimer", { [unowned self] (id: Int) in self.timers.removeValue(forKey: id)?.cancel() } as @convention(block) (Int) -> Void)
        set(host, "now", { ProcessInfo.processInfo.systemUptime * 1000 } as @convention(block) () -> Double)
        host.setValue(internalToken, forProperty: "internalToken")
        set(host, "random", { [unowned self] (length: Int) -> JSValue in
            var data = Data(count: max(0, min(length, 65536)))
            _ = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, $0.count, $0.baseAddress!) }
            return self.uint8Array(data)
        } as @convention(block) (Int) -> JSValue)
        set(host, "analyze", { [unowned self] (file: String, _: Double, version: String, done: JSValue, progress: JSValue) -> Int in
            self.analyze(file, version, done)
        } as @convention(block) (String, Double, String, JSValue, JSValue) -> Int)
        set(host, "cancelAnalysis", { [unowned self] (job: Int) in self.analyses[job]?.set() } as @convention(block) (Int) -> Void)

        let fs = JSValue(newObjectIn: context)!
        set(fs, "stat", { [unowned self] (p: String) -> JSValue? in
            guard let path = self.real(p) else { return self.fail("EACCES", p) }
            var st = stat()
            guard stat(path, &st) == 0 else { return JSValue(nullIn: self.context) }
            return self.js(["dir": (st.st_mode & S_IFMT) == S_IFDIR, "size": Double(st.st_size),
                            "mtimeMs": Double(st.st_mtimespec.tv_sec) * 1000 + Double(st.st_mtimespec.tv_nsec) / 1e6])
        } as @convention(block) (String) -> JSValue?)
        set(fs, "readdir", { [unowned self] (p: String) -> JSValue? in
            guard let path = self.real(p) else { return self.fail("EACCES", p) }
            guard let dir = opendir(path) else { return self.fail(Self.code(errno), "scandir '\(p)'") }
            defer { closedir(dir) }
            var out: [[String: Any]] = []
            while let entry = readdir(dir) {
                let name = withUnsafeBytes(of: entry.pointee.d_name) { String(cString: $0.bindMemory(to: CChar.self).baseAddress!) }
                if name == "." || name == ".." { continue }
                var isDir = entry.pointee.d_type == DT_DIR
                if entry.pointee.d_type == DT_UNKNOWN { var st = stat(); isDir = stat(path + "/" + name, &st) == 0 && (st.st_mode & S_IFMT) == S_IFDIR }
                out.append(["name": name, "dir": isDir])
            }
            return self.js(out)
        } as @convention(block) (String) -> JSValue?)
        set(fs, "mkdir", { [unowned self] (p: String, recursive: Bool) -> JSValue? in self.mkdir(p, recursive) } as @convention(block) (String, Bool) -> JSValue?)
        set(fs, "open", { [unowned self] (p: String, flags: String) -> JSValue? in
            guard let path = self.real(p) else { return self.fail("EACCES", p) }
            let mode: [String: Int32] = ["r": O_RDONLY, "rs": O_RDONLY, "r+": O_RDWR, "w": O_WRONLY | O_CREAT | O_TRUNC, "w+": O_RDWR | O_CREAT | O_TRUNC,
                                         "wx": O_WRONLY | O_CREAT | O_EXCL, "w+x": O_RDWR | O_CREAT | O_EXCL, "a": O_WRONLY | O_CREAT, "a+": O_RDWR | O_CREAT, "ax": O_WRONLY | O_CREAT | O_EXCL]
            guard let flag = mode[flags] else { return self.fail("EINVAL", "open flags \(flags)") }
            let fd = Darwin.open(path, flag | O_CLOEXEC, 0o644)
            guard fd >= 0 else { return self.fail(Self.code(errno), "open '\(p)'") }
            var st = stat()
            if fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR { Darwin.close(fd); return self.fail("EISDIR", "open '\(p)'") }
            self.fds.insert(fd)
            return JSValue(int32: fd, in: self.context)
        } as @convention(block) (String, String) -> JSValue?)
        set(fs, "read", { [unowned self] (fd: Int32, length: Int, position: Double) -> JSValue? in
            guard self.fds.contains(fd) else { return self.fail("EBADF", "read") }
            guard length > 0 else { return self.uint8Array(Data()) }
            guard let array = JSObjectMakeTypedArray(self.ctx, kJSTypedArrayTypeUint8Array, length, nil),
                  let target = JSObjectGetTypedArrayBytesPtr(self.ctx, array, nil) else { return self.fail("ENOMEM", "read \(length)") }
            var total = 0
            // No JSC calls while the backing-store pointer is in use.
            while total < length {
                let n = pread(fd, target.advanced(by: total), length - total, off_t(position) + off_t(total))
                if n < 0 { if errno == EINTR { continue }; return self.fail(Self.code(errno), "read") }
                if n == 0 { break }
                total += n
            }
            let value = JSValue(jsValueRef: array, in: self.context)!
            return total == length ? value : value.invokeMethod("subarray", withArguments: [0, total])
        } as @convention(block) (Int32, Int, Double) -> JSValue?)
        set(fs, "write", { [unowned self] (fd: Int32, data: JSValue, position: Double) -> JSValue? in
            guard self.fds.contains(fd) else { return self.fail("EBADF", "write") }
            guard let bytes = self.bytes(data) else { return self.fail("EINVAL", "write: not bytes") }
            let written = bytes.withUnsafeBytes { buffer -> Int in
                var total = 0
                while total < buffer.count {
                    let n = pwrite(fd, buffer.baseAddress!.advanced(by: total), buffer.count - total, off_t(position) + off_t(total))
                    if n < 0 { if errno == EINTR { continue }; return -Int(errno) }
                    total += n
                }
                return total
            }
            return written < 0 ? self.fail(Self.code(Int32(-written)), "write") : JSValue(double: Double(written), in: self.context)
        } as @convention(block) (Int32, JSValue, Double) -> JSValue?)
        set(fs, "size", { [unowned self] (fd: Int32) -> JSValue? in
            var st = stat()
            guard self.fds.contains(fd), fstat(fd, &st) == 0 else { return self.fail("EBADF", "fstat") }
            return JSValue(double: Double(st.st_size), in: self.context)
        } as @convention(block) (Int32) -> JSValue?)
        set(fs, "truncate", { [unowned self] (fd: Int32, length: Double) in
            if !self.fds.contains(fd) || ftruncate(fd, off_t(length)) != 0 { self.fail(Self.code(errno), "ftruncate") }
        } as @convention(block) (Int32, Double) -> Void)
        set(fs, "sync", { [unowned self] (fd: Int32) in if self.fds.contains(fd) { fsync(fd) } } as @convention(block) (Int32) -> Void)
        set(fs, "close", { [unowned self] (fd: Int32) in if self.fds.remove(fd) != nil { Darwin.close(fd) } } as @convention(block) (Int32) -> Void)
        set(fs, "rm", { [unowned self] (p: String, recursive: Bool, force: Bool) in
            guard let path = self.real(p), p != "/" else { self.fail("EBUSY", "rm '\(p)'"); return }
            var st = stat()
            guard lstat(path, &st) == 0 else { if !force { self.fail("ENOENT", "rm '\(p)'") }; return }
            if (st.st_mode & S_IFMT) != S_IFDIR { if unlink(path) != 0 { self.fail(Self.code(errno), "unlink '\(p)'") }; return }
            if !recursive { if rmdir(path) != 0 { self.fail(Self.code(errno), "rmdir '\(p)'") }; return }
            do { try FileManager.default.removeItem(atPath: path) } catch { self.fail("EIO", "rm '\(p)': \(error.localizedDescription)") }
        } as @convention(block) (String, Bool, Bool) -> Void)
        set(fs, "rename", { [unowned self] (a: String, b: String) in
            guard let from = self.real(a), let to = self.real(b) else { self.fail("EACCES", "rename"); return }
            if Darwin.rename(from, to) != 0 { self.fail(Self.code(errno), "rename '\(a)' -> '\(b)'") }
        } as @convention(block) (String, String) -> Void)
        set(fs, "copy", { [unowned self] (a: String, b: String) in
            guard let from = self.real(a), let to = self.real(b) else { self.fail("EACCES", "copyfile"); return }
            if copyfile(from, to, nil, copyfile_flags_t(COPYFILE_DATA)) != 0 { self.fail(Self.code(errno), "copyfile '\(a)' -> '\(b)'") }
        } as @convention(block) (String, String) -> Void)
        set(fs, "utimes", { [unowned self] (p: String, mtimeMs: Double) in
            guard let path = self.real(p) else { return }
            try? FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: mtimeMs / 1000)], ofItemAtPath: path)
        } as @convention(block) (String, Double) -> Void)
        host.setValue(fs, forProperty: "fs")

        let db = JSValue(newObjectIn: context)!
        set(db, "open", { [unowned self] (p: String) -> JSValue? in
            guard let path = self.real(p) else { return self.fail("EACCES", p) }
            do {
                let connection = try SQLiteConnection(path: path)
                let id = self.nextDb; self.nextDb += 1
                self.dbs[id] = connection
                return JSValue(double: Double(id), in: self.context)
            } catch { return self.sqliteFail(error) }
        } as @convention(block) (String) -> JSValue?)
        set(db, "exec", { [unowned self] (h: Int, sql: String) in
            do { try self.connection(h).exec(sql) } catch { self.sqliteFail(error) }
        } as @convention(block) (Int, String) -> Void)
        set(db, "run", { [unowned self] (h: Int, sql: String, params: JSValue) -> JSValue? in
            do {
                let c = try self.connection(h)
                let stmt = try c.statement(sql, bind: { try self.bind($0, params) })
                defer { sqlite3_reset(stmt) }
                while true {
                    let rc = sqlite3_step(stmt)
                    if rc == SQLITE_DONE { break }
                    if rc != SQLITE_ROW { throw c.error(rc) }
                }
                return self.js(["changes": Double(sqlite3_changes(c.handle)), "lastInsertRowid": Double(sqlite3_last_insert_rowid(c.handle))])
            } catch { return self.sqliteFail(error) }
        } as @convention(block) (Int, String, JSValue) -> JSValue?)
        set(db, "get", { [unowned self] (h: Int, sql: String, params: JSValue) -> JSValue? in
            do {
                let c = try self.connection(h)
                let stmt = try c.statement(sql, bind: { try self.bind($0, params) })
                defer { sqlite3_reset(stmt) }
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_DONE { return JSValue(nullIn: self.context) }
                guard rc == SQLITE_ROW else { throw c.error(rc) }
                return self.row(stmt)
            } catch { return self.sqliteFail(error) }
        } as @convention(block) (Int, String, JSValue) -> JSValue?)
        set(db, "all", { [unowned self] (h: Int, sql: String, params: JSValue) -> JSValue? in
            do {
                let c = try self.connection(h)
                let stmt = try c.statement(sql, bind: { try self.bind($0, params) })
                defer { sqlite3_reset(stmt) }
                let rows = JSValue(newArrayIn: self.context)!
                var i = 0
                while true {
                    let rc = sqlite3_step(stmt)
                    if rc == SQLITE_DONE { break }
                    guard rc == SQLITE_ROW else { throw c.error(rc) }
                    rows.setValue(self.row(stmt), at: i); i += 1
                }
                return rows
            } catch { return self.sqliteFail(error) }
        } as @convention(block) (Int, String, JSValue) -> JSValue?)
        set(db, "inTransaction", { [unowned self] (h: Int) -> Bool in
            guard let c = self.dbs[h] else { return false }
            return sqlite3_get_autocommit(c.handle) == 0
        } as @convention(block) (Int) -> Bool)
        set(db, "close", { [unowned self] (h: Int) in self.dbs.removeValue(forKey: h)?.close() } as @convention(block) (Int) -> Void)
        host.setValue(db, forProperty: "db")
        return host
    }

    /// A virtual absolute path ("/data/x") under `root`; nil for anything that could leave it.
    private func real(_ virtual: String) -> String? {
        guard virtual.hasPrefix("/"), !virtual.contains("\0") else { return nil }
        let parts = virtual.split(separator: "/", omittingEmptySubsequences: true)
        guard !parts.contains(where: { $0 == ".." || $0 == "." }) else { return nil }
        return parts.isEmpty ? root.path : root.path + "/" + parts.joined(separator: "/")
    }

    private func mkdir(_ p: String, _ recursive: Bool) -> JSValue? {
        guard real(p) != nil else { return fail("EACCES", p) }
        let parts = p.split(separator: "/", omittingEmptySubsequences: true)
        var current = "", first: String?
        for (i, part) in parts.enumerated() {
            current += "/" + part
            let path = root.path + current, last = i == parts.count - 1
            var st = stat()
            if stat(path, &st) == 0 {
                if (st.st_mode & S_IFMT) != S_IFDIR { return fail("ENOTDIR", "mkdir '\(p)'") }
                if last && !recursive { return fail("EEXIST", "mkdir '\(p)'") }
                continue
            }
            if !recursive && !last { return fail("ENOENT", "mkdir '\(p)'") }
            if Darwin.mkdir(path, 0o755) != 0 && errno != EEXIST { return fail(Self.code(errno), "mkdir '\(p)'") }
            first = first ?? current
        }
        return first.map { JSValue(object: $0, in: context) } ?? JSValue(undefinedIn: context)
    }

    private static func code(_ e: Int32) -> String {
        switch e {
        case ENOENT: return "ENOENT"
        case EEXIST: return "EEXIST"
        case ENOTDIR: return "ENOTDIR"
        case EISDIR: return "EISDIR"
        case ENOTEMPTY: return "ENOTEMPTY"
        case EACCES, EPERM: return "EACCES"
        case ENOSPC: return "ENOSPC"
        case EBUSY: return "EBUSY"
        case EBADF: return "EBADF"
        case EINVAL: return "EINVAL"
        case EXDEV: return "EXDEV"
        default: return "EIO"
        }
    }

    // MARK: - SQLite

    private func connection(_ h: Int) throws -> SQLiteConnection {
        guard let c = dbs[h] else { throw SQLiteConnection.Failure(code: SQLITE_MISUSE, message: "database is not open") }
        return c
    }

    @discardableResult private func sqliteFail(_ error: Error) -> JSValue? {
        let failure = error as? SQLiteConnection.Failure
        let message = failure?.message ?? error.localizedDescription
        // node:sqlite's shape: the message is SQLite's own text, which callers match on (UNIQUE constraint failed, …)
        let value = JSValue(newErrorFromMessage: message, in: context)
        value?.setValue("ERR_SQLITE_ERROR", forProperty: "code")
        value?.setValue(Int(failure?.code ?? SQLITE_ERROR), forProperty: "errcode")
        context.exception = value
        return nil
    }

    private func bind(_ stmt: OpaquePointer, _ params: JSValue) throws {
        let count = sqlite3_bind_parameter_count(stmt)
        guard count > 0 else { return }
        let positional = params.isArray
        for i in 1...count {
            let value: JSValue?
            if positional { value = params.atIndex(Int(i) - 1) }
            else if let name = sqlite3_bind_parameter_name(stmt, i) { value = params.forProperty(String(String(cString: name).dropFirst())) }
            else { value = nil }
            let rc: Int32
            if let value, !value.isNull, !value.isUndefined {
                if value.isBoolean { rc = sqlite3_bind_int64(stmt, i, value.toBool() ? 1 : 0) }
                else if value.isNumber {
                    let d = value.toDouble()
                    // sql.js's rule, under which the iPhone library was written: 32-bit integers as INTEGER, the rest as REAL
                    rc = Int32(exactly: d) != nil ? sqlite3_bind_int64(stmt, i, Int64(d)) : sqlite3_bind_double(stmt, i, d)
                } else if let data = bytes(value) {
                    rc = data.withUnsafeBytes { sqlite3_bind_blob(stmt, i, $0.baseAddress, Int32($0.count), SQLiteConnection.transient) }
                } else {
                    // by byte count: a NUL inside the string must not cut it short
                    let text = Array((value.toString() ?? "").utf8)
                    rc = text.isEmpty ? sqlite3_bind_text(stmt, i, "", 0, SQLiteConnection.transient)
                        : text.withUnsafeBytes { sqlite3_bind_text(stmt, i, $0.baseAddress!.assumingMemoryBound(to: CChar.self), Int32($0.count), SQLiteConnection.transient) }
                }
            } else { rc = sqlite3_bind_null(stmt, i) }
            guard rc == SQLITE_OK else { throw SQLiteConnection.Failure(code: rc, message: "bind \(i): \(rc)") }
        }
    }

    private func row(_ stmt: OpaquePointer) -> JSValue {
        let object = JSValue(newObjectIn: context)!
        for i in 0..<sqlite3_column_count(stmt) {
            let name = String(cString: sqlite3_column_name(stmt, i)!)
            let value: JSValue
            switch sqlite3_column_type(stmt, i) {
            case SQLITE_INTEGER: value = JSValue(double: Double(sqlite3_column_int64(stmt, i)), in: context)
            case SQLITE_FLOAT: value = JSValue(double: sqlite3_column_double(stmt, i), in: context)
            case SQLITE_TEXT:
                let n = Int(sqlite3_column_bytes(stmt, i))
                let text = sqlite3_column_text(stmt, i).map { String(decoding: UnsafeBufferPointer(start: $0, count: n), as: UTF8.self) } ?? ""
                value = JSValue(object: text, in: context)
            case SQLITE_BLOB:
                let n = Int(sqlite3_column_bytes(stmt, i))
                value = uint8Array(n > 0 ? Data(bytes: sqlite3_column_blob(stmt, i)!, count: n) : Data())
            default: value = JSValue(nullIn: context)
            }
            object.setValue(value, forProperty: name)
        }
        return object
    }

    // MARK: - timers, messages, native services

    private func arm(_ id: Int, _ ms: Double, _ repeating: Bool) {
        timers.removeValue(forKey: id)?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: timerQueue)
        // Node's limit; Int(.infinity) would trap (prelude.ts clamps too)
        let interval = DispatchTimeInterval.microseconds(Int((ms.isFinite ? min(max(0, ms), 2_147_483_647) : 0) * 1000))
        timer.schedule(deadline: .now() + interval, repeating: repeating ? (ms > 0 ? interval : .milliseconds(1)) : .never, leeway: .milliseconds(1))
        timer.setEventHandler { [weak self] in
            // a fire already on its way after clearTimer is harmless: the prelude ignores unknown ids
            self?.queue.async {
                guard let self else { return }
                if !repeating { self.timers.removeValue(forKey: id)?.cancel() }
                self.timed("timer") { _ = self.context.objectForKeyedSubscript("__moraTimer")?.call(withArguments: [id]) }
            }
        }
        timers[id] = timer
        timer.resume()
    }

    private static func friendlyErrorMessage(_ error: Error) -> String {
        if let rf = error as? RequestFailure { return rf.message }
        guard (error as NSError).domain == NSURLErrorDomain else { return error.localizedDescription }
        switch NativeNetworkFailure.category(error) {
        case "offline": return "Нет подключения к интернету"
        case "timeout": return "Превышено время ожидания ответа"
        case "dns": return "Не удалось найти сервер"
        case "tls": return "Не удалось установить защищённое соединение"
        case "cancelled": return "Запрос отменён"
        default: return "Не удалось выполнить сетевой запрос"
        }
    }

    private func reply(_ id: Any, _ result: Result<Any, Error>) {
        queue.async {
            switch result {
            case .success(let value): self.send(["t": "rpc-res", "id": id, "ok": true, "value": value])
            case .failure(let error):
                var result: [String: Any] = ["t": "rpc-res", "id": id, "ok": false, "error": Self.friendlyErrorMessage(error)]
                if let category = NativeNetworkFailure.category(error) { result["networkCode"] = category }
                self.send(result)
            }
        }
    }

    /// The worker's own posts: rpc calls the page used to serve are answered here, the rest go to the page.
    private func route(_ value: JSValue) {
        guard let message = swift(value) as? [String: Any] else { return }
        switch message["t"] as? String {
        case "rpc":
            let id = message["id"] ?? 0, args = message["args"] as? [String: Any] ?? [:]
            if message["op"] as? String == "fetch" { fetch(id, args) } else { decode(id, args) }
        case "rpc-abort":
            if let id = message["id"] as? Double { requests.removeValue(forKey: Int(id))?.cancel() }
        case "head", "chunk", "end", "fail":
            if let id = (message["id"] as? NSNumber)?.intValue, id < 0 { nativeMessage(message, id: id); return }
            guard let id = (message["id"] as? NSNumber)?.intValue, open.contains(id) else { return } // owed to a page that is gone
            if let data = message["data"] as? Data { requestStart[id]?.bytes += data.count } else if let text = message["data"] as? String { requestStart[id]?.bytes += text.utf8.count }
            if message["t"] as? String == "end" || message["t"] as? String == "fail", let r = requestStart.removeValue(forKey: id) {
                let ms = (ProcessInfo.processInfo.systemUptime - r.at) * 1000
                note(String(format: "%@ %@ %.0f ms %d KB", message["t"] as? String == "fail" ? "FAIL" : "api", r.path, ms, r.bytes / 1024))
            }
            if message["t"] as? String != "head" && message["t"] as? String != "chunk" { open.remove(id) }
            onMessage?(message)
        case "ready":
            note(String(format: "ready after %.0f ms", (ProcessInfo.processInfo.systemUptime - bootAt) * 1000))
            booted = true
            onMessage?(message)
        case "boot-error":
            failBoot(message["error"] as? String ?? "?")
        default:
            onMessage?(message)
        }
    }

    private func fetch(_ id: Any, _ args: [String: Any]) {
        guard let address = args["url"] as? String, let url = URL(string: address), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else {
            reply(id, .failure(URLError(.unsupportedURL))); return
        }
        var request = URLRequest(url: url)
        if let timeoutMs = (args["timeoutMs"] as? NSNumber)?.doubleValue, timeoutMs.isFinite {
            request.timeoutInterval = max(1, min(180, timeoutMs / 1000.0))
        }
        request.httpMethod = args["method"] as? String ?? "GET"
        for (k, v) in args["headers"] as? [String: Any] ?? [:] { request.setValue("\(v)", forHTTPHeaderField: k) }
        if let body = args["body"] as? String { request.httpBody = Data(body.utf8) }
        else if let body = args["body"] as? Data { request.httpBody = body }
        let key = Int(id as? Double ?? 0)
        let fetchStart = ProcessInfo.processInfo.systemUptime, label = NativeRequestTrace.remote(url)
        let redirect = args["redirect"] as? String ?? "follow"
        let maximum = 128 * 1024 * 1024
        let requestedLimit = (args["maxBytes"] as? NSNumber)?.doubleValue ?? Double(maximum)
        guard requestedLimit.isFinite, requestedLimit >= 1, requestedLimit.rounded(.down) == requestedLimit else {
            reply(id, .failure(URLError(.dataLengthExceedsMaximum))); return
        }
        let task = outboundHTTP.task(for: request, limit: Int(min(Double(maximum), requestedLimit)), redirect: redirect) { [weak self] data, response, error in
            guard let self else { return }
            self.queue.async { self.requests.removeValue(forKey: key) }
            let ms = (ProcessInfo.processInfo.systemUptime - fetchStart) * 1000
            self.note(String(format: "net %@ %@ %.0f ms %d KB", response.map { String($0.statusCode) } ?? "ERR", label, ms, (data?.count ?? 0) / 1024))
            if let error { self.reply(id, .failure(error)); return }
            guard let http = response else { self.reply(id, .failure(URLError(.badServerResponse))); return }
            var headers: [String: Any] = [:]
            for (k, v) in http.allHeaderFields { headers["\(k)".lowercased()] = "\(v)" }
            self.reply(id, .success(["status": Double(http.statusCode), "url": http.url?.absoluteString ?? address, "headers": headers, "body": data ?? Data()] as [String: Any]))
        }
        requests[key] = task
        task.resume()
    }

    private func decode(_ id: Any, _ args: [String: Any]) {
        guard let bytes = args["bytes"] as? Data, let rate = args["sampleRate"] as? Double, let channels = args["channels"] as? Double else {
            reply(id, .failure(CocoaError(.fileReadCorruptFile))); return
        }
        work.async {
            do {
                let r = try self.services.decode(bytes, rate, Int(channels))
                self.reply(id, .success(["planes": r.planes, "sourceRate": r.sourceRate, "duration": r.duration] as [String: Any]))
            } catch { self.reply(id, .failure(error)) }
        }
    }

    private func analyze(_ file: String, _ version: String, _ done: JSValue) -> Int {
        let job = nextAnalysis; nextAnalysis += 1
        let flag = CancelFlag()
        analyses[job] = flag
        let finish = { (error: String?, result: Any?) in
            self.queue.async {
                guard self.analyses.removeValue(forKey: job) != nil, !flag.isSet else { return } // cancelled
                self.note(error == nil ? "analysis done" : "analysis failed")
                self.timed("analysis result") { _ = done.call(withArguments: [error.map { $0 as Any } ?? NSNull(), self.js(result)]) }
            }
        }
        guard let path = real(file) else { finish("недопустимый путь", nil); return job }
        guard services.analyzerVersion() == version else { finish("анализатор приложения \(services.analyzerVersion()), сервер ждёт \(version)", nil); return job }
        let cancelled = { flag.isSet }
        work.async {
            do {
                guard let result = try self.services.analyze(URL(fileURLWithPath: path), cancelled) else { finish("отменено", nil); return }
                finish(nil, result)
            } catch { finish("не удалось проанализировать файл: \(error.localizedDescription)", nil) }
        }
        return job
    }
}

/// One SQLite connection with its statements cached by SQL text, so JS never has to finalize anything.
final class SQLiteConnection {
    struct Failure: Error { let code: Int32; let message: String }
    static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    let handle: OpaquePointer
    private var statements: [String: OpaquePointer] = [:]
    private var order: [String] = []

    init(path: String) throws {
        var db: OpaquePointer?
        let rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX, nil)
        guard rc == SQLITE_OK, let db else {
            let message = db.map { String(cString: sqlite3_errmsg($0)) } ?? "open failed"
            sqlite3_close_v2(db)
            throw Failure(code: rc, message: message)
        }
        handle = db
        sqlite3_busy_timeout(db, 5000)
        sqlite3_extended_result_codes(db, 1)
    }

    func error(_ rc: Int32) -> Failure { Failure(code: rc, message: String(cString: sqlite3_errmsg(handle))) }

    func exec(_ sql: String) throws {
        var message: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(handle, sql, nil, nil, &message)
        defer { sqlite3_free(message) }
        guard rc == SQLITE_OK else { throw Failure(code: rc, message: message.map { String(cString: $0) } ?? String(cString: sqlite3_errmsg(handle))) }
    }

    /// A reset statement with fresh bindings.
    func statement(_ sql: String, bind: (OpaquePointer) throws -> Void) throws -> OpaquePointer {
        let stmt: OpaquePointer
        if let cached = statements[sql] {
            stmt = cached
            sqlite3_reset(stmt); sqlite3_clear_bindings(stmt)
        } else {
            var prepared: OpaquePointer?
            let rc = sqlite3_prepare_v2(handle, sql, -1, &prepared, nil)
            guard rc == SQLITE_OK, let prepared else { throw error(rc) }
            stmt = prepared
            statements[sql] = stmt; order.append(sql)
            if order.count > 256, let old = statements.removeValue(forKey: order.removeFirst()) { sqlite3_finalize(old) }
        }
        try bind(stmt)
        return stmt
    }

    func close() {
        for stmt in statements.values { sqlite3_finalize(stmt) }
        statements.removeAll(); order.removeAll()
        sqlite3_close_v2(handle)
    }
}

/// A serial executor on one thread with an explicit stack size (see NativeServer.queue).
final class ServerThread {
    private let condition = NSCondition()
    private var jobs: [() -> Void] = []
    init(name: String, stackSize: Int) {
        let thread = Thread { [unowned self] in
            while true {
                self.condition.lock()
                while self.jobs.isEmpty { self.condition.wait() }
                let batch = self.jobs; self.jobs.removeAll()
                self.condition.unlock()
                for job in batch { autoreleasepool { job() } }
            }
        }
        thread.name = name
        thread.stackSize = stackSize
        thread.qualityOfService = .userInitiated
        thread.start()
    }
    func async(execute job: @escaping () -> Void) {
        condition.lock(); jobs.append(job); condition.signal(); condition.unlock()
    }
}

/// Cancellation read from the analysis worker while the server thread may be busy.
final class CancelFlag {
    private let lock = NSLock()
    private var value = false
    func set() { lock.lock(); value = true; lock.unlock() }
    var isSet: Bool { lock.lock(); defer { lock.unlock() }; return value }
}

/// There is one terminal result across the caller, timer and JavaScript thread.
/// Never resume a continuation or call user code while holding the lock.
private final class NativeReplyGate: @unchecked Sendable {
    typealias Response = [String: Any]
    private let lock = NSLock()
    private var ended = false
    private var continuation: CheckedContinuation<Response, Error>?
    private var timer: DispatchSourceTimer?

    var isFinished: Bool { lock.lock(); defer { lock.unlock() }; return ended }

    func install(_ continuation: CheckedContinuation<Response, Error>, timer: DispatchSourceTimer) -> Bool {
        lock.lock()
        if ended {
            lock.unlock()
            timer.cancel()
            timer.resume()
            continuation.resume(throwing: CancellationError())
            return false
        }
        self.continuation = continuation
        self.timer = timer
        lock.unlock()
        timer.resume()
        return true
    }

    func finish(_ result: Result<Response, Error>, beforeResume: () -> Void = {}) {
        lock.lock()
        guard !ended else { lock.unlock(); return }
        ended = true
        let completion = continuation, deadline = timer
        continuation = nil
        timer = nil
        lock.unlock()
        deadline?.cancel()
        guard let completion else { return } // cancellation before installation
        beforeResume()
        completion.resume(with: result)
    }
}

/// Map identifiers and unrecognized route components to fixed labels. Never
/// include arbitrary hosts, signed paths, query strings or fragments.
enum NativeRequestTrace {
    private static let components: Set<Substring> = [
        "api", "health", "library", "settings", "history", "queue", "tracks", "analysis", "lyrics", "cover",
        "mobile", "native-sources", "yandex-credentials", "providers", "yandex", "wave", "next", "warm",
        "feedback", "connect", "disconnect", "search", "users", "likes", "dislikes", "import", "downloads",
        "playlists", "artists", "albums", "plays", "reactions", "account", "status", "rotor", "session", "new",
        "radio", "public", "prepare", "play-audio", "automix", "plan", "mix-now", "covers", "versions",
    ]

    private static func route(_ path: String) -> String {
        let parts = path.prefix(512).prefix { $0 != "?" && $0 != "#" }.split(separator: "/").prefix(7)
        return "/" + parts.map { components.contains($0) ? String($0) : ":id" }.joined(separator: "/")
    }

    static func local(_ message: [String: Any]) -> String {
        local(message["method"] as? String ?? "", message["url"] as? String ?? "")
    }

    static func local(_ method: String, _ path: String) -> String {
        let verb = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].contains(method) ? method : "REQUEST"
        return verb + " " + route(path)
    }

    static func remote(_ url: URL) -> String {
        switch url.host?.lowercased() {
        case "api.music.yandex.net", "api.music.yandex.ru": return "yandex " + route(url.path)
        case "avatars.yandex.net", "avatars.mds.yandex.net", "music-avatars.music.yandex.net": return "cover"
        case "lrclib.net": return "lyrics"
        default: return "external"
        }
    }
}

enum NativeNetworkFailure {
    static func category(_ error: Error) -> String? {
        let ns = error as NSError
        guard ns.domain == NSURLErrorDomain else { return nil }
        switch URLError.Code(rawValue: ns.code) {
        case .cancelled: return "cancelled"
        case .notConnectedToInternet: return "offline"
        case .networkConnectionLost, .cannotConnectToHost: return "connection"
        case .cannotFindHost, .dnsLookupFailed: return "dns"
        case .timedOut: return "timeout"
        case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
             .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid,
             .clientCertificateRejected, .clientCertificateRequired: return "tls"
        default: return nil
        }
    }
}
