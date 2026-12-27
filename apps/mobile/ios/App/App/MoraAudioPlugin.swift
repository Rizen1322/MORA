import AVFoundation
import Capacitor
import MediaPlayer
import Security
import UIKit
import WebKit
import Darwin

/// Web view for MORA: inline WebAudio without a tap per sound, and the MoraAudio plugin.
class MoraBridgeViewController: CAPBridgeViewController {
    override open func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let config = super.webViewConfiguration(for: instanceConfiguration)
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        // WebKit can mute a hidden page's audio. This preference is not public API: it is set
        // only when this WebKit has it, for a personally installed build (not for App Store review).
        if config.preferences.responds(to: NSSelectorFromString("_setRequiresPageVisibilityToPlayAudio:")) {
            config.preferences.setValue(false, forKey: "requiresPageVisibilityToPlayAudio")
        }
        return config
    }

    override open var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(MoraAudioPlugin())
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
        webView?.isOpaque = false
        webView?.backgroundColor = UIColor(red: 5 / 255, green: 13 / 255, blue: 10 / 255, alpha: 1)
    }
}

/// WebKit owns metadata. Native navigation is installed only for the explicit
/// diagnostic split route; the default route leaves WebKit targets untouched.
@objc(MoraAudioPlugin)
public class MoraAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MoraAudioPlugin"
    public let jsName = "MoraAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setRemoteNavigation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPlaybackState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "power", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secretKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "diagnosticsInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "diagnosticsRecord", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "diagnosticsReport", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "diagnosticsClear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "diagnosticsShare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "diagnosticsTest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeProbeStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeProbeStop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeProbeState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeProbeCommand", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeMixBegin", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeMixAppend", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeMixStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativePrepareStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeMixUpdate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeMixSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeMixStop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeMixState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeMixCommand", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeSourceReserve", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeSourceAppend", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativePrepareQueue", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativePlayerPresent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeLevels", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeUiState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeYearInReviewPlay", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeYearInReviewShare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeDownloadList", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeDownloadAdd", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeDownloadAction", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeDownloadRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeDownloadSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeSourceFromDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeBackupList", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeBackupRead", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeRemapTracks", returnType: CAPPluginReturnPromise),
        // NativeServerPlugin.swift: apps/server in JavaScriptCore instead of the WebView worker
        CAPPluginMethod(name: "serverStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "serverImportReset", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "serverImport", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "serverImportDone", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "serverStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "serverAbandon", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "serverSend", returnType: CAPPluginReturnPromise),
    ]

    private var playing = false
    private var webAudioSession = false
    private var resumeAfterInterruption = false
    private var remoteCommands: [(MPRemoteCommand, Any)] = []
    private var navigationSignature = ""
    private var navigationRoute = "webkit"
    private var navigationEpoch = 0
    private let nativeProbe = NativePlaybackProbe()
    private let nativeMix = NativeMixHost.shared

    override public func load() {
        Task { @MainActor in NativePlaybackHooks.install(self.nativeMix) }
        NotificationCenter.default.addObserver(self, selector: #selector(downloadsChanged), name: NativeDownloadManager.changed, object: nil)
        nativeMix.onLevels = { [weak self] rms, bands in
            DispatchQueue.main.async { self?.notifyListeners("levels", data: ["rms": rms, "bands": bands]) }
        }
        MoraPlaybackJournal.record("native.load")
        let nc = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()
        nc.addObserver(self, selector: #selector(interruption(_:)), name: AVAudioSession.interruptionNotification, object: session)
        nc.addObserver(self, selector: #selector(routeChange(_:)), name: AVAudioSession.routeChangeNotification, object: session)
        nc.addObserver(self, selector: #selector(mediaReset(_:)), name: AVAudioSession.mediaServicesWereResetNotification, object: session)
        // Heat and Low Power Mode: the web side stills animations and defers optional work (Apple's
        // thermal guidance: from "serious" on, reduce CPU/GPU use, screen updates and animations).
        nc.addObserver(self, selector: #selector(powerChanged(_:)), name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
        nc.addObserver(self, selector: #selector(powerChanged(_:)), name: .NSProcessInfoPowerStateDidChange, object: nil)
        for name in [UIApplication.willResignActiveNotification, UIApplication.didEnterBackgroundNotification,
                     UIApplication.willEnterForegroundNotification, UIApplication.didBecomeActiveNotification] {
            nc.addObserver(self, selector: #selector(lifecycle(_:)), name: name, object: nil)
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        for (command, target) in remoteCommands { command.removeTarget(target) }
    }

    private func send(_ action: String, seekTime: Double? = nil, id: String? = nil, source: String = "notification", routeEpoch: Int? = nil) {
        var data: [String: Any] = ["action": action]
        if MoraPlaybackJournal.enabled {
            let commandId = id ?? UUID().uuidString
            data["id"] = commandId
            data["source"] = source
            MoraPlaybackJournal.record("native.send", ["id": commandId, "action": action, "source": source])
        }
        if let seekTime { data["seekTime"] = seekTime }
        if let routeEpoch { data["routeEpoch"] = routeEpoch }
        notifyListeners("command", data: data)
    }

    private func registerNavigation() {
        let epoch = navigationEpoch
        let center = MPRemoteCommandCenter.shared()
        let bindings: [(MPRemoteCommand, String)] = [
            (center.nextTrackCommand, "nexttrack"),
            (center.previousTrackCommand, "previoustrack"),
            (center.changePlaybackPositionCommand, "seekto"),
            (center.skipForwardCommand, "seekforward"),
            (center.skipBackwardCommand, "seekbackward"),
        ]
        center.skipForwardCommand.preferredIntervals = [10]
        center.skipBackwardCommand.preferredIntervals = [10]
        for (command, action) in bindings {
            command.isEnabled = false
            let target = command.addTarget { [weak self] event in
                guard self?.navigationRoute == "native" else { return .commandFailed }
                let time = (event as? MPChangePlaybackPositionCommandEvent)?.positionTime
                if action == "seekto", time == nil || time?.isFinite != true { return .commandFailed }
                let id = UUID().uuidString
                MoraPlaybackJournal.record("native.remote.callback", ["id": id, "action": action, "seekTime": time ?? -1])
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.send(action, seekTime: time, id: id, source: "remote", routeEpoch: self.navigationEpoch)
                }
                return .success
            }
            remoteCommands.append((command, target))
        }
    }

    @objc func setRemoteNavigation(_ call: CAPPluginCall) {
        let actions = Set(call.getArray("actions", String.self) ?? [])
        let seekable = call.getBool("seekable") ?? false
        let route = call.getString("route") ?? "native" // Compatibility with the previous JS shell.
        let epoch = call.getInt("epoch") ?? 0
        guard route == "webkit" || route == "native" else { call.reject("Unknown route"); return }
        DispatchQueue.main.async {
            if epoch < self.navigationEpoch { call.resolve(); return }
            self.navigationEpoch = epoch
            self.navigationRoute = route
            if route == "webkit" {
                // Remove only our own registrations. Do not write command-center
                // flags on cold WebKit startup: WebKit manages its own capabilities.
                for (command, target) in self.remoteCommands {
                    command.isEnabled = false; command.removeTarget(target)
                }
                self.remoteCommands.removeAll()
                self.navigationSignature = ""
                MoraPlaybackJournal.record("native.navigation.route", ["route": route])
                call.resolve(); return
            }
            if self.remoteCommands.isEmpty { self.registerNavigation() }
            let signature = actions.sorted().joined(separator: ".") + "." + String(seekable)
            if signature != self.navigationSignature {
                self.navigationSignature = signature
                MoraPlaybackJournal.record("native.navigation", ["action": actions.sorted().joined(separator: "."), "seekable": seekable, "route": route])
            }
            let center = MPRemoteCommandCenter.shared()
            center.nextTrackCommand.isEnabled = actions.contains("nexttrack")
            center.previousTrackCommand.isEnabled = actions.contains("previoustrack")
            center.changePlaybackPositionCommand.isEnabled = seekable && actions.contains("seekto")
            center.skipForwardCommand.isEnabled = seekable && actions.contains("seekforward")
            center.skipBackwardCommand.isEnabled = seekable && actions.contains("seekbackward")
            call.resolve()
        }
    }

    @objc func setPlaybackState(_ call: CAPPluginCall) {
        if !Thread.isMainThread { DispatchQueue.main.async { self.setPlaybackState(call) }; return }
        let wasPlaying = playing
        let effectivePlaying = call.getBool("playing") ?? playing
        // Preserve intent across context suspension so an interruption ending
        // with shouldResume can still restore a previously playing track.
        playing = call.getBool("intentPlaying") ?? effectivePlaying
        webAudioSession = call.getBool("webAudioSession") ?? webAudioSession
        MoraPlaybackJournal.record("native.playbackState", ["playing": effectivePlaying, "intentPlaying": playing, "webAudioSession": webAudioSession])
        // WebKit owns navigator.audioSession. Re-activating its session from another
        // process while it starts playback can interrupt the sound we just started.
        if playing && !wasPlaying && !webAudioSession { MoraAudioSession.activate() }
        call.resolve()
    }

    private func powerState() -> [String: Any] {
        let p = ProcessInfo.processInfo
        return ["thermal": p.thermalState.rawValue, "lowPower": p.isLowPowerModeEnabled]
    }

    @objc func power(_ call: CAPPluginCall) {
        call.resolve(powerState())
    }

    /// Key that seals provider tokens in the library database (AES-GCM in the web worker).
    @objc func secretKey(_ call: CAPPluginCall) {
        if let key = MoraKeychain.secretKey() { call.resolve(["key": key]) }
        else { call.reject("Keychain недоступен") }
    }

    @objc private func powerChanged(_ n: Notification) {
        notifyListeners("power", data: powerState())
    }

    @objc private func interruption(_ n: Notification) {
        if !Thread.isMainThread { DispatchQueue.main.async { self.interruption(n) }; return }
        if nativeMix.active { return } // NativeMixHost observes session events on its control queue.
        if nativeProbe.active { nativeProbe.interruption(n); return }
        MoraPlaybackJournal.record("native.interruption", ["seq": n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt ?? 0,
            "reason": String(n.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt ?? 0),
            "paused": n.userInfo?[AVAudioSessionInterruptionWasSuspendedKey] as? Bool ?? false])
        guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            // "The app was suspended" is not a real interruption (Apple: ignore it); pausing on it
            // is what stopped playback by itself. Only a genuine one (call, Siri, alarm) pauses.
            if n.userInfo?[AVAudioSessionInterruptionWasSuspendedKey] as? Bool == true { return }
            if #available(iOS 16.0, *),
               let r = n.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt,
               AVAudioSession.InterruptionReason(rawValue: r) == .appWasSuspended { return }
            resumeAfterInterruption = playing
            send("pause")
        case .ended:
            let opts = AVAudioSession.InterruptionOptions(rawValue: n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
            if resumeAfterInterruption && opts.contains(.shouldResume) {
                if !webAudioSession { MoraAudioSession.activate() }
                send("play")
            }
            resumeAfterInterruption = false
        @unknown default:
            break
        }
    }

    @objc private func routeChange(_ n: Notification) {
        if !Thread.isMainThread { DispatchQueue.main.async { self.routeChange(n) }; return }
        if nativeMix.active { return }
        if nativeProbe.active { nativeProbe.routeChange(n); return }
        MoraPlaybackJournal.record("native.routeChange", ["reason": String(n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ?? 0)])
        guard let raw = n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
        // headphones unplugged / Bluetooth gone: pause instead of playing out loud
        if reason == .oldDeviceUnavailable && playing { send("pause") }
    }

    @objc private func mediaReset(_ n: Notification) {
        if !Thread.isMainThread { DispatchQueue.main.async { self.mediaReset(n) }; return }
        if nativeMix.active { return }
        if nativeProbe.active { MoraPlaybackJournal.record("native.probe.mediaReset"); return }
        MoraPlaybackJournal.record("native.mediaReset")
        if playing {
            if !webAudioSession { MoraAudioSession.activate() }
            send("play")
        }
    }

    @objc private func lifecycle(_ n: Notification) {
        MoraPlaybackJournal.record("native.lifecycle", ["reason": n.name.rawValue])
        if n.name == UIApplication.didEnterBackgroundNotification { MoraPlaybackJournal.flush() }
    }

    @objc func diagnosticsInfo(_ call: CAPPluginCall) { call.resolve(["enabled": MoraPlaybackJournal.enabled, "nativeProbe": true]) }
    private func diagnosticReport(_ completion: @escaping ([String: Any]) -> Void) {
        // Both paths finish on main. A blocked control queue must not prevent an
        // export altogether: the timeout is explicitly marked as cached/stale.
        var finished = false
        let finish: ([String: Any], Bool) -> Void = { state, stale in
            guard !finished else { return }; finished = true
            var report = MoraPlaybackJournal.report()
            report["schema"] = 3
            report["snapshotCapturedAt"] = Date().timeIntervalSince1970
            report["isSnapshotStale"] = stale
            report["nativeProbe"] = self.nativeProbe.snapshot
            report["nativeMix"] = state
            report["nativeServer"] = NativeServerApp.shared.map { ["booted": $0.booted, "trace": $0.trace] as [String: Any] } ?? ["running": false]
            completion(report)
        }
        nativeMix.diagnosticState { result in
            switch result {
            case .success(let state): finish(state, false)
            case .failure: finish(self.nativeMix.snapshot, true)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { finish(self.nativeMix.snapshot, true) }
    }
    @objc func diagnosticsRecord(_ call: CAPPluginCall) {
        MoraPlaybackJournal.record(call.getString("stage") ?? "invalid", call.getObject("fields") ?? [:])
        call.resolve()
    }
    @objc func diagnosticsClear(_ call: CAPPluginCall) { MoraPlaybackJournal.clear(); call.resolve() }
    @objc func diagnosticsReport(_ call: CAPPluginCall) {
        diagnosticReport { call.resolve($0) }
    }
    @MainActor private func exportDiagnosticArchive() async throws -> URL {
        guard MoraPlaybackJournal.enabled else { throw NativeServer.RequestFailure(message: "Диагностика выключена") }
        let report: [String: Any] = await withCheckedContinuation { continuation in
            diagnosticReport { continuation.resume(returning: $0) }
        }
        return try await Task.detached(priority: .utility) {
            try NativeDiagnosticArchive.make(report: report, metrics: NativeMetrics.folder)
        }.value
    }
    @objc func diagnosticsShare(_ call: CAPPluginCall) {
        Task { @MainActor in
            do {
                let url = try await exportDiagnosticArchive()
                guard let vc = self.bridge?.viewController, vc.presentedViewController == nil else { try? FileManager.default.removeItem(at: url); call.reject("Не удалось открыть экспорт"); return }
                let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
                sheet.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: url) }
                sheet.popoverPresentationController?.sourceView = vc.view
                sheet.popoverPresentationController?.sourceRect = CGRect(x: vc.view.bounds.midX, y: vc.view.bounds.midY, width: 1, height: 1)
                vc.present(sheet, animated: true) { call.resolve() }
            } catch { call.reject("Не удалось создать архив диагностики: \(error.localizedDescription)") }
        }
    }
    @objc func diagnosticsTest(_ call: CAPPluginCall) {
        guard MoraPlaybackJournal.enabled, let action = call.getString("action"),
              ["play", "pause", "nexttrack", "previoustrack", "seekto", "seekforward", "seekbackward"].contains(action) else {
            call.reject("Diagnostic action unavailable"); return
        }
        let time = call.getDouble("seekTime")
        if action == "seekto", time == nil || time?.isFinite != true { call.reject("Invalid seek time"); return }
        DispatchQueue.main.async {
            let id = UUID().uuidString
            MoraPlaybackJournal.record("native.test", ["id": id, "action": action])
            self.send(action, seekTime: time, id: id, source: "test")
            call.resolve()
        }
    }

    @objc func nativeProbeStart(_ call: CAPPluginCall) {
        guard MoraPlaybackJournal.enabled else { call.reject("Diagnostics disabled"); return }
        DispatchQueue.main.async {
            guard !self.nativeMix.active else { call.reject("Stop native mix first"); return }
            self.nativeProbe.start { result in
                switch result {
                case .success(let snapshot): call.resolve(snapshot)
                case .failure: MoraPlaybackJournal.record("native.probe.startFailed"); call.reject("Native audio start failed")
                }
            }
        }
    }
    @objc func nativeProbeStop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.nativeProbe.stop { ok in
                if ok { call.resolve() } else { call.reject("Native session release failed") }
            }
        }
    }
    @objc func nativeProbeState(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(self.nativeProbe.snapshot) }
    }
    @objc func nativeProbeCommand(_ call: CAPPluginCall) {
        guard MoraPlaybackJournal.enabled, let action = call.getString("action") else { call.reject("Diagnostics disabled"); return }
        let time = call.getDouble("seekTime")
        DispatchQueue.main.async {
            self.nativeProbe.command(action, time: time, source: "test") { ok in
                if ok { call.resolve(self.nativeProbe.snapshot) } else { call.reject("Native command failed") }
            }
        }
    }
    private func mixReply(_ call: CAPPluginCall) -> NativeMixHost.Reply {
        { result in
            switch result {
            case .success(let state): call.resolve(state)
            case .failure: call.reject("Native playback operation failed")
            }
        }
    }
    @objc func nativeMixBegin(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard !self.nativeProbe.active else { call.reject("Stop native probe first"); return }
            self.nativeMix.begin(self.mixReply(call))
        }
    }
    @objc func nativeMixAppend(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let track = call.getInt("track"), let offset = call.getInt("offset"),
              let base64 = call.getString("base64") else { call.reject("Invalid PCM chunk"); return }
        nativeMix.append(id: id, track: track, offset: offset, base64: base64, completion: mixReply(call))
    }
    @objc func nativeMixStart(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let config = call.getObject("config") else { call.reject("Invalid native mix"); return }
        nativeMix.start(id: id, config: config, completion: mixReply(call))
    }
    @objc func nativePrepareStart(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let item = call.getObject("item"),
              let config = call.getObject("config") else { call.reject("Invalid native source"); return }
        nativeMix.prepareStart(id: id, item: item, config: config, completion: mixReply(call))
    }
    @objc func nativeMixUpdate(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let from = call.getInt("from"),
              let tracks = call.getArray("tracks") as? [[String: Any]] else { call.reject("Invalid native queue"); return }
        nativeMix.update(id: id, from: from, tracks: tracks, completion: mixReply(call))
    }
    @objc func nativeMixSettings(_ call: CAPPluginCall) { nativeMix.settings(call.options as? [String: Any] ?? [:], completion: mixReply(call)) }
    @objc func nativeMixStop(_ call: CAPPluginCall) { nativeMix.stop(mixReply(call)) }
    @objc func nativeLevels(_ call: CAPPluginCall) { nativeMix.setLevels(call.getBool("on") ?? false); call.resolve() }
    @objc func nativeMixState(_ call: CAPPluginCall) { nativeMix.state(mixReply(call)) }
    @objc func nativeSourceReserve(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let count = call.getInt("count") else { call.reject("Invalid preparation request"); return }
        nativeMix.reserveSources(id: id, count: count, completion: mixReply(call))
    }
    @objc func nativeSourceAppend(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let key = call.getInt("key"), let offset = call.getInt("offset"), let data = call.getString("base64") else { call.reject("Invalid source chunk"); return }
        nativeMix.sourceAppend(id: id, key: key, offset: offset, base64: data, completion: mixReply(call))
    }
    @objc func nativePrepareQueue(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let manifest = call.getObject("manifest") else { call.reject("Invalid preparation queue"); return }
        nativeMix.prepareQueue(id: id, manifest: manifest, completion: mixReply(call))
    }
    @objc func nativeMixCommand(_ call: CAPPluginCall) {
        guard let action = call.getString("action") else { call.reject("Invalid command"); return }
        nativeMix.command(action, time: call.getDouble("seekTime"), style: call.getString("style"), source: "page", completion: mixReply(call))
    }
    /// iPhone full player: resolves with the way the sheet closed; a rejection keeps the web player.
    @objc func nativePlayerPresent(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.nativeMix.active || NativeShellStore.shared?.ui.now != nil,
                  let bridge = self.bridge?.viewController else {
                call.reject("Native player unavailable"); return
            }
            let vc = bridge.parent ?? bridge
            guard vc.presentedViewController == nil else { call.reject("Native player already presented"); return }
            NativePlayerSheet.present(host: self.nativeMix, from: vc) { call.resolve(["action": $0]) }
        }
    }
    @objc private func downloadsChanged() { notifyListeners("downloads", data: [:]) }
    @objc func nativeRemapTracks(_ call: CAPPluginCall) {
        guard let mapping = call.getObject("mapping") as? [String: String], mapping.count <= 1000,
              mapping.allSatisfy({ !$0.key.isEmpty && !$0.value.isEmpty && $0.key.utf8.count <= 512 && $0.value.utf8.count <= 512 }) else { call.reject("Неверное слияние треков"); return }
        DispatchQueue.main.async {
            NativeShellStore.shared?.remapReactions(mapping)
            NativeQueueController.shared.remapTracks(mapping)
            NativeDownloadManager.shared.remapTracks(mapping)
        }
        nativeMix.remapTracks(mapping) { result in
            switch result {
            case .success:
                DispatchQueue.global(qos: .utility).async {
                    do { try NativeStationFiles.remapTracks(mapping); call.resolve() }
                    catch { call.reject(error.localizedDescription) }
                }
            case .failure(let error): call.reject(error.localizedDescription)
            }
        }
    }
    @objc func nativeBackupList(_ call: CAPPluginCall) {
        Task.detached(priority: .utility) {
            do {
                var rows = try NativeBackupStore.files().map { ["name": $0.lastPathComponent, "cloud": false] as [String: Any] }
                #if MORA_ICLOUD
                if let root = try? NativeBackupStore.cloudFolder() { rows += try NativeBackupStore.files(in: root).map { ["name": $0.lastPathComponent, "cloud": true] as [String: Any] } }
                #endif
                call.resolve(["files": rows])
            } catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func nativeBackupRead(_ call: CAPPluginCall) {
        guard let name = call.getString("name") else { call.reject("Копия не выбрана"); return }
        let cloud = call.getBool("cloud") == true
        Task.detached(priority: .utility) {
            do {
                var root = NativeBackupStore.folder
                if cloud {
                    #if MORA_ICLOUD
                    root = try NativeBackupStore.cloudFolder()
                    #else
                    throw CocoaError(.featureUnsupported)
                    #endif
                }
                call.resolve(["text": try NativeBackupStore.read(name, in: root)])
            } catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func nativeDownloadList(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(NativeDownloadManager.shared.list()) }
    }
    @objc func nativeDownloadAdd(_ call: CAPPluginCall) {
        guard let trackId = call.getString("trackId"), let source = call.getObject("source"),
              let duration = call.getDouble("duration"), let limit = call.getDouble("limitBytes"), limit.isFinite, limit >= 0, limit <= 1e12 else { call.reject("Неверная загрузка"); return }
        Task { @MainActor in
            let http = NativeMediaHTTP.sharedHTTPS
            do {
                // The page path cannot verify a restored recording's duration after a
                // background transfer, so it always uses the normal account stream.
                var safeSource = source
                safeSource.removeValue(forKey: "substitutes")
                let request = try await NativeMediaLoader(http: http).backgroundRequest(safeSource, ticket: NativePreparationTicket())
                let job = try await NativeDownloadManager.shared.add(trackId: trackId, title: call.getString("title") ?? "Трек", artist: call.getString("artist") ?? "",
                    album: call.getString("album") ?? "", duration: duration, request: request, limit: Int64(limit))
                call.resolve(["id": job.id])
            } catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func nativeDownloadAction(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        let action = call.getString("action") ?? ""
        DispatchQueue.main.async {
            if (action == "retry" || action == "resume") && !NativeDownloadManager.shared.hasTask(id) {
                Task { @MainActor in
                    do { try await NativeDownloadManager.shared.retryOrRefresh(id); call.resolve() }
                    catch { call.reject(error.localizedDescription) }
                }
                return
            }
            do { try NativeDownloadManager.shared.action(id, action); call.resolve() }
            catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func nativeDownloadRemove(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            do { try NativeDownloadManager.shared.remove(call.getString("trackId") ?? ""); call.resolve() }
            catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func nativeDownloadSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async { NativeDownloadManager.shared.setWiFiOnly(call.getBool("wifiOnly") == true); call.resolve() }
    }
    @objc func nativeSourceFromDownload(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let id = call.getString("id"), let key = call.getInt("key"), let trackId = call.getString("trackId") else { call.reject("Неверный локальный файл"); return }
            let shared = NativeServerApp.shared != nil ? call.getString("serverPath").flatMap { NativeMediaLoader.sharedFile($0, root: NativeServerApp.root) } : nil
            guard let file = shared ?? NativeDownloadManager.shared.localFile(trackId) else { call.resolve(["found": false]); return }
            self.nativeMix.sourceFromDownload(id: id, key: key, file: file) { result in
                switch result { case .success(let value): call.resolve(value); case .failure(let error): call.reject(error.localizedDescription) }
            }
        }
    }
    /// iPhone native shell (NativeShell.swift): the page's snapshot; resolves with whether the shell is on screen.
    @objc func nativeYearInReviewPlay(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard NativeServerApp.booted else { call.resolve(["handled": false]); return }
            guard let trackIds = call.getArray("trackIds") as? [String], (1...10).contains(trackIds.count),
                  let year = call.getInt("year") else { call.reject("Не удалось открыть топ треков"); return }
            do {
                try await NativeQueueController.shared.play(trackIds: trackIds, at: 0, context: .init(type: "library", id: nil, label: "Итоги \(year)"))
                call.resolve(["handled": true])
            } catch { call.reject(error.localizedDescription) }
        }
    }

    @objc func nativeYearInReviewShare(_ call: CAPPluginCall) {
        Task { @MainActor in
            let bridge = self.bridge?.viewController
            guard let presenter = bridge?.parent ?? bridge, presenter.presentedViewController == nil,
                  let png = call.getString("png"), png.utf8.count <= 4_000_000,
                  let data = Data(base64Encoded: png), let image = UIImage(data: data) else {
                call.reject("Не удалось открыть меню «Поделиться»")
                return
            }
            let sheet = UIActivityViewController(activityItems: [image], applicationActivities: nil)
            sheet.popoverPresentationController?.sourceView = presenter.view
            sheet.popoverPresentationController?.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
            presenter.present(sheet, animated: true) { call.resolve() }
        }
    }

    @objc func nativeUiState(_ call: CAPPluginCall) {
        let state = call.options as? [String: Any] ?? [:]
        DispatchQueue.main.async {
            guard let root = self.bridge?.viewController?.parent as? MoraRootViewController else { call.resolve(["shown": false]); return }
            // The launch splash is native (NativeSplash.swift); no `launchSplash` reply keeps the page's intro off.
            root.installShell(host: self.nativeMix, webView: self.bridge?.webView, diagnosticExport: { [weak self] in
                guard let self else { throw NativeShellError.page }
                return try await self.exportDiagnosticArchive()
            })
            let shown = root.shell.receive(state)
            call.resolve(["shown": shown, "nativeContent": root.shell.nativeContentVisible, "libraryInSwift": root.shell.sharedLibrary])
        }
    }
}

/// Private, bounded journal. It never reads the media library or any credentials.
/// Remote callbacks and JS delivery have separate entries: success from MPRemoteCommand
/// only means that its callback accepted the event, not that WebContent received it.
enum MoraPlaybackJournal {
    static let enabled = Bundle.main.object(forInfoDictionaryKey: "MoraPlaybackDiagnostics") as? Bool == true
    private static let queue = DispatchQueue(label: "ru.mora.playback-diagnostics", qos: .utility)
    private static let url = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("MORA/playback-diagnostics.json")
    private static var events: [[String: Any]] = {
        guard enabled, let data = try? Data(contentsOf: url), data.count <= 1_000_000,
              let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }
        return Array(rows.suffix(1200))
    }()
    private static var write: DispatchWorkItem?
    private static let numeric: Set<String> = ["resolveMs", "prepareMs", "seq", "position", "seekTime", "clock", "peak", "monotonicMs", "duration", "rate",
        "renderedFrames", "queuedFrames", "presentedFrames", "epoch", "maxRenderMs", "underruns", "from", "count", "ready", "remaining", "failedCount", "gateUpper", "gateWaiting", "stageSeconds"]
    private static let flags: Set<String> = ["paused", "starved", "hidden", "allowed", "playing", "intentPlaying", "webAudioSession", "seekable", "node", "probeActive", "artworkReady", "late", "mediaProgress"]
    private static let codes: Set<String> = ["id", "action", "command", "status", "context", "source", "reason", "outcome", "route", "kind", "mediaState", "preparation"]

    static func record(_ stage: String, _ fields: [String: Any] = [:]) {
        guard enabled, stage.range(of: "^[a-zA-Z0-9_.-]{1,64}$", options: .regularExpression) != nil else { return }
        var row: [String: Any] = ["stage": stage, "time": Date().timeIntervalSince1970, "uptime": ProcessInfo.processInfo.systemUptime]
        for (key, value) in fields {
            if numeric.contains(key), let number = value as? NSNumber, number.doubleValue.isFinite { row[key] = number }
            if flags.contains(key), let flag = value as? Bool { row[key] = flag }
            if codes.contains(key), let code = value as? String,
               code.range(of: "^[a-zA-Z0-9_.-]{1,80}$", options: .regularExpression) != nil { row[key] = code }
        }
        let safe = row
        queue.async {
            events.append(safe)
            if events.count > 1200 { events.removeFirst(events.count - 1200) }
            // Rewriting the whole journal (up to ~0.5 MB, encrypted) is costly: MetricKit reported over a
            // gigabyte of writes a day at 10 s intervals. Two minutes still leaves the last ~20 minutes.
            if write == nil {
                let job = DispatchWorkItem { persist(); write = nil }
                write = job
                queue.asyncAfter(deadline: .now() + 120, execute: job)
            }
        }
    }
    private static func persist() {
        guard let data = try? JSONSerialization.data(withJSONObject: events) else { return }
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch { /* A diagnostic write must never interrupt music playback. */ }
    }
    static func flush() { guard enabled else { return }; queue.sync { persist() } }
    static func clear() { guard enabled else { return }; queue.sync { events = []; persist() } }
    // Called on the main queue to read UIKit state safely; the journal itself is serialized.
    static func report() -> [String: Any] {
        guard enabled else { return ["enabled": false] }
        let session = AVAudioSession.sharedInstance(), bundle = Bundle.main
        var size = 0
        sysctlbyname("hw.machine", nil, &size, nil, 0)
        var machine = [CChar](repeating: 0, count: max(1, size))
        sysctlbyname("hw.machine", &machine, &size, nil, 0)
        return ["schema": 2, "enabled": true, "version": bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") ?? "",
            "build": bundle.object(forInfoDictionaryKey: "CFBundleVersion") ?? "", "sdk": bundle.object(forInfoDictionaryKey: "DTSDKName") ?? "",
            "os": ProcessInfo.processInfo.operatingSystemVersionString, "machine": String(cString: machine),
            "appState": UIApplication.shared.applicationState.rawValue, "category": session.category.rawValue,
            "mode": session.mode.rawValue, "sampleRate": session.sampleRate, "ioBufferDuration": session.ioBufferDuration,
            "outputLatency": session.outputLatency, "outputs": session.currentRoute.outputs.map { $0.portType.rawValue },
            "nativeSessionActive": "unknown", "capacity": 1200,
            "remoteEnabled": ["next": MPRemoteCommandCenter.shared().nextTrackCommand.isEnabled,
                "previous": MPRemoteCommandCenter.shared().previousTrackCommand.isEnabled,
                "seek": MPRemoteCommandCenter.shared().changePlaybackPositionCommand.isEnabled],
            "events": queue.sync { events }]
    }
}

enum MoraKeychain {
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "ru.mora.secrets",
        kSecAttrAccount as String: "library-key",
    ]

    /// 32 random bytes as hex, created once. This device only, readable after the first unlock:
    /// a locked phone playing in the background can still open the library.
    static func secretKey() -> String? {
        var read = query
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data, data.count == 32 {
            return data.map { String(format: "%02x", $0) }.joined()
        }
        // Only a key that does not exist is created: a locked keychain must never replace it
        // (the tokens sealed with the old one would be lost).
        guard status == errSecItemNotFound else { return nil }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
        var add = query
        add[kSecValueData as String] = Data(bytes)
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(add as CFDictionary, nil) == errSecSuccess else { return nil }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
}

enum MoraAudioSession {
    private static let queue = DispatchQueue(label: "ru.mora.audio-session")
    /// Music app: plays with the screen locked, ignores the silent switch, AirPlay/Bluetooth allowed.
    /// Off the main thread: setActive can block the UI (Xcode warns "can lead to UI unresponsiveness").
    static func activate() {
        MoraPlaybackJournal.record("native.session.request")
        queue.async {
            let s = AVAudioSession.sharedInstance()
            do {
                // Same configuration WebKit applies for navigator.audioSession.type = 'playback':
                // a different policy here made the two re-configure (and interrupt) each other.
                if s.category != .playback || s.mode != .default || s.routeSharingPolicy != .default {
                    try s.setCategory(.playback, mode: .default, policy: .default, options: [])
                }
                try s.setActive(true)
                MoraPlaybackJournal.record("native.session.activated")
            } catch {
                MoraPlaybackJournal.record("native.session.failed")
                NSLog("[MORA] audio session: \(error)")
            }
        }
    }
}
