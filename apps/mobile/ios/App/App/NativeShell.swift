import Combine
import CoreImage
import ImageIO
import MediaPlayer
import Network
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import WebKit
import WidgetKit

/// iPhone app root: the Capacitor web view with the native SwiftUI shell over it.
/// Three layers: the WKWebView (always in the window, so the page keeps running), the native screens
/// (hidden on routes that stay web) and the floating tab bar with the mini player.
/// The live WebView keeps its original parent. UIKit owns a full-size tab controller above it;
/// only its bar receives touches, while the native pages underneath remain interactive.
private final class NativeTabsOverlay: UIView {
    weak var bar: UITabBar?
    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        guard let bar, !bar.isHidden else { return false }
        return bar.convert(bar.bounds, to: self).contains(point)
    }
}

private final class MoraBottomScrimView: UIView {
    private let gradient = CAGradientLayer()
    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
        layer.addSublayer(gradient)
        updateColors()
    }
    required init?(coder: NSCoder) { fatalError() }
    func updateColors() {
        let bg = UIColor(Color.moraBackground)
        gradient.colors = [
            bg.withAlphaComponent(0).cgColor,
            bg.withAlphaComponent(0.72).cgColor,
            bg.withAlphaComponent(0.96).cgColor,
        ]
        gradient.locations = [0, 0.45, 1]
    }
    override func layoutSubviews() {
        super.layoutSubviews()
        updateColors()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        gradient.frame = bounds
        CATransaction.commit()
    }
}

final class MoraRootViewController: UIViewController, UITabBarControllerDelegate {
    let bridge = MoraBridgeViewController()
    let shell = NativeShellStore()
    private let tabs = UITabBarController()
    private let tabsOverlay = NativeTabsOverlay()
    private let bottomFade = MoraBottomScrimView()
    private var content: UIViewController?
    private var bar: UIViewController?
    private var observer: AnyCancellable?
    private var themeObserver: NSObjectProtocol?
    private var barTargetHidden = true
    private var layoutPending = false
    private var expandedBottom: NSLayoutConstraint!
    private var compactBottom: NSLayoutConstraint!
    private var lastShellLayout: (contentHidden: Bool, tabsHidden: Bool, barHidden: Bool, webOnly: Bool, tabIndex: Int, compact: Bool)?
    /// The web layer may be the only thing on screen (web mode, or a route the page owns): native must keep a way back.
    private lazy var webExit: UIButton = {
        let button = UIButton(type: .system)
        button.setImage(UIImage(systemName: "chevron.backward"), for: .normal)
        button.tintColor = .white
        button.accessibilityLabel = "Вернуть нативный интерфейс"
        button.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        button.layer.cornerRadius = 14
        button.layer.maskedCorners = [.layerMinXMinYCorner, .layerMinXMaxYCorner]
        button.layer.masksToBounds = true
        button.addTarget(self, action: #selector(leaveWeb), for: .touchUpInside)
        return button
    }()

    override func viewDidLoad() {
        super.viewDidLoad()
        applyTheme()
        themeObserver = NotificationCenter.default.addObserver(forName: MoraThemeManager.changedNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.applyTheme() }
        }
        embed(bridge)
        bridge.view.frame = view.bounds
        bridge.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        tabs.delegate = self
        tabs.viewControllers = NativeTab.allCases.enumerated().map { index, tab in
            let page = UIViewController()
            page.view.backgroundColor = .clear
            page.view.isOpaque = false
            let symbol = tab.item.1
            let config = UIImage.SymbolConfiguration(pointSize: 21, weight: .medium)
            let icon = UIImage(systemName: symbol, withConfiguration: config)
            let selected = UIImage(systemName: symbol + ".fill", withConfiguration: config) ?? icon
            let item = UITabBarItem(title: nil, image: icon, selectedImage: selected)
            item.accessibilityLabel = tab.item.0
            if tab == .home { item.accessibilityIdentifier = "mora.tab.home" }
            item.tag = index
            item.imageInsets = UIEdgeInsets(top: 5, left: 0, bottom: -5, right: 0)
            page.tabBarItem = item
            return page
        }
        tabs.view.backgroundColor = .clear
        tabs.view.isOpaque = false
        tabs.tabBar.tintColor = UIColor(Color.moraTextPrimary)
        let dock = UITabBarAppearance()
        dock.configureWithOpaqueBackground()
        dock.backgroundColor = UIColor { traits in
            UIColor(white: traits.userInterfaceStyle == .light ? 0.97 : 0.065, alpha: 1)
        }
        dock.shadowColor = .clear
        tabs.tabBar.standardAppearance = dock
        tabs.tabBar.scrollEdgeAppearance = dock
        tabs.tabBar.layer.cornerRadius = 26
        tabs.tabBar.layer.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
        tabs.tabBar.clipsToBounds = true
        view.addSubview(bottomFade)
        bottomFade.isHidden = true
        tabsOverlay.backgroundColor = .clear
        tabsOverlay.isOpaque = false
        tabsOverlay.frame = view.bounds
        tabsOverlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        tabsOverlay.bar = tabs.tabBar
        view.addSubview(tabsOverlay)
        embed(tabs, into: tabsOverlay)
        view.addSubview(webExit)
        webExit.isHidden = true
        tabs.view.frame = tabsOverlay.bounds
        tabs.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        tabsOverlay.isHidden = true
        #if DEBUG
        #if targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--native-touch-check") {
            shell.setNetworkFixture(true)
            Task { await prepareTouchCheck() }
        }
        if ProcessInfo.processInfo.arguments.contains("--wave-network-check") { Task { await checkWaveNetwork() } }
        #endif
        // Start before bridge installation so a broken web bootstrap still produces a failing report.
        if ProcessInfo.processInfo.arguments.contains("--native-ui-check") { Task { await checkNativeUI() } }
        #endif
    }

    func applyTheme() {
        let style: UIUserInterfaceStyle = MoraThemeStore.shared.theme == .light ? .light : .dark
        overrideUserInterfaceStyle = style
        view.window?.overrideUserInterfaceStyle = style
        view.backgroundColor = UIColor(Color.moraBackground)
        content?.overrideUserInterfaceStyle = style
        content?.view.backgroundColor = UIColor(Color.moraBackground)
        bar?.overrideUserInterfaceStyle = style
        tabs.tabBar.overrideUserInterfaceStyle = style
        tabs.tabBar.tintColor = UIColor(Color.moraTextPrimary)
        bottomFade.updateColors()
        presentedViewController?.overrideUserInterfaceStyle = style
    }

    deinit {
        if let themeObserver { NotificationCenter.default.removeObserver(themeObserver) }
    }

    func installShell(host: NativeMixHost, webView: WKWebView?, diagnosticExport: @escaping @MainActor () async throws -> URL) {
        shell.host = host
        shell.diagnosticExport = diagnosticExport
        host.onReaction = { [weak shell] id, desired in
            guard let shell else { return 0 }
            let value = shell.reaction(id) == desired ? 0 : desired
            shell.react(id: id, value: value)
            return value
        }
        host.reactionState = { [weak shell] in shell?.reaction($0) ?? 0 }
        NativeShellStore.shared = shell
        shell.webView = webView
        guard content == nil else { return }
        let content = UIHostingController(rootView: NativeShellContent(store: shell))
        content.view.backgroundColor = UIColor(Color.moraBackground)
        content.overrideUserInterfaceStyle = MoraThemeStore.shared.theme == .light ? .light : .dark
        embed(content)
        content.view.frame = view.bounds
        content.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        let bar = UIHostingController(rootView: NativeShellBar(store: shell))
        bar.view.backgroundColor = .clear
        bar.overrideUserInterfaceStyle = MoraThemeStore.shared.theme == .light ? .light : .dark
        bar.sizingOptions = [.intrinsicContentSize]
        bar.safeAreaRegions = []
        embed(bar)
        bar.view.translatesAutoresizingMaskIntoConstraints = false
        expandedBottom = bar.view.bottomAnchor.constraint(equalTo: tabs.tabBar.topAnchor, constant: -12)
        compactBottom = bar.view.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -6)
        NSLayoutConstraint.activate([
            bar.view.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 14),
            bar.view.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -14),
            expandedBottom,
        ])
        self.content = content; self.bar = bar
        bar.view.isHidden = true
        bar.view.alpha = 0
        barTargetHidden = true
        shell.presenter = self
        observer = shell.objectWillChange.sink { [weak self] in
            // objectWillChange fires once per property, before the new values are stored.
            // Read the final layout once for the whole synchronous batch.
            guard let self, !self.layoutPending else { return }
            self.layoutPending = true
            DispatchQueue.main.async { [weak self] in
                self?.layoutPending = false
                self?.layoutShell()
            }
        }
        layoutShell()
    }

    var miniPlayerSourceView: UIView? {
        guard let barView = bar?.view, !barView.isHidden, barView.window != nil else { return nil }
        return barView
    }

    private func embed(_ child: UIViewController, into container: UIView? = nil) {
        addChild(child)
        (container ?? view).addSubview(child.view)
        child.didMove(toParent: self)
    }
    private func layoutShell() {
        guard let content, let bar else { return }
        let yearInReview = shell.path == "/year-in-review"
        let visible = shell.shown && !shell.ui.overlay && !NativeDeepLink.splashVisible && !yearInReview
        let contentHidden = !shell.nativeContentVisible
        let tabsHidden = !visible
        let barHidden = !visible || shell.miniTitle == nil
        // While native owns the screen the page hides its own navigation: a web-only layer needs a native way back.
        let webOnly = !yearInReview && (!shell.shown || shell.screen == .web)
        let tabIndex = NativeTab.allCases.firstIndex(of: shell.activeTab) ?? tabs.selectedIndex
        let compact = !barHidden && shell.compactDock
        bottomFade.alpha = shell.screen == .home ? 0.32 : 1
        let nextLayout = (contentHidden, tabsHidden, barHidden, webOnly, tabIndex, compact)
        if let last = lastShellLayout, last == nextLayout { return }
        lastShellLayout = nextLayout
        content.view.isHidden = contentHidden
        tabsOverlay.isHidden = tabsHidden
        let animated = !UIAccessibility.isReduceMotionEnabled && view.window != nil
        if compactBottom.isActive != compact {
            (compact ? expandedBottom : compactBottom).isActive = false
            (compact ? compactBottom : expandedBottom).isActive = true
            tabsOverlay.isUserInteractionEnabled = !compact
            tabsOverlay.accessibilityElementsHidden = compact
            UIView.animate(withDuration: animated ? 0.32 : 0, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
                self.tabsOverlay.alpha = compact ? 0 : 1
                self.view.layoutIfNeeded()
            }
        }
        if barTargetHidden != barHidden {
            barTargetHidden = barHidden
            bar.view.layer.removeAllAnimations()
            if !barHidden {
                let wasHidden = bar.view.isHidden || bar.view.alpha < 0.05
                bar.view.isHidden = false
                if animated {
                    if wasHidden {
                        bar.view.alpha = 0
                        bar.view.transform = CGAffineTransform(translationX: 0, y: 12)
                    }
                    UIView.animate(withDuration: 0.24, delay: 0, usingSpringWithDamping: 0.88, initialSpringVelocity: 0.4, options: [.allowUserInteraction, .beginFromCurrentState]) {
                        bar.view.alpha = 1
                        bar.view.transform = .identity
                    }
                } else {
                    bar.view.alpha = 1
                    bar.view.transform = .identity
                }
            } else if animated {
                UIView.animate(withDuration: 0.18, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState], animations: {
                    bar.view.alpha = 0
                    bar.view.transform = CGAffineTransform(translationX: 0, y: 12)
                }, completion: { [weak self] _ in
                    guard let self, self.barTargetHidden else { return }
                    bar.view.isHidden = true
                    bar.view.transform = .identity
                })
            } else {
                bar.view.isHidden = true
                bar.view.alpha = 0
                bar.view.transform = .identity
            }
        }
        webExit.isHidden = !webOnly
        if webOnly { positionWebExit() }
        if tabs.selectedIndex != tabIndex { tabs.selectedIndex = tabIndex }
        bottomFade.isHidden = tabsHidden
        view.bringSubviewToFront(bottomFade)
        view.bringSubviewToFront(tabsOverlay)
        view.bringSubviewToFront(bar.view)
        view.bringSubviewToFront(webExit)
        view.setNeedsLayout()
    }
    private func positionWebExit() {
        let height: CGFloat = 72, width: CGFloat = 30
        webExit.frame = CGRect(x: view.bounds.width - width, y: (view.bounds.height - height) / 2, width: width, height: height)
    }
    /// The page may be broken or reloading: this must never depend on a page command.
    @objc private func leaveWeb() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        if !shell.shown { shell.setShown(true, resync: false) }
        if shell.screen == .web { shell.go("/") }
    }
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let content, let bar else { return }
        if !webExit.isHidden { positionWebExit() }
        tabs.view.layoutIfNeeded()
        let top = tabs.tabBar.convert(tabs.tabBar.bounds, to: view).minY
        let barHidden = self.barTargetHidden
        let inset = tabsOverlay.isHidden ? 0 : max(0, view.safeAreaLayoutGuide.layoutFrame.maxY - top) + (barHidden ? 10 : bar.view.frame.height + 24)
        if content.additionalSafeAreaInsets.bottom != inset { content.additionalSafeAreaInsets.bottom = inset }
        let fadeHeight = (tabsOverlay.isHidden ? 0 : max(0, view.bounds.maxY - top)) + (barHidden ? 16 : bar.view.frame.height + 42)
        bottomFade.frame = CGRect(x: 0, y: view.bounds.height - fadeHeight, width: view.bounds.width, height: fadeHeight)
    }
    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        guard NativeTab.allCases.indices.contains(tabs.selectedIndex) else { return }
        shell.tapTab(NativeTab.allCases[tabs.selectedIndex])
    }
    override var childForStatusBarStyle: UIViewController? { bridge }
    override var childForStatusBarHidden: UIViewController? { bridge }
    override var childForHomeIndicatorAutoHidden: UIViewController? { bridge }
}

#if DEBUG
// Exercises the real SwiftUI/UIKit field and bridge in the simulator, without external catalog calls.
extension MoraRootViewController {
    #if targetEnvironment(simulator)
    /// Simulate a device rotation with the same full player still on screen.
    @MainActor private func checkPartyRotation(_ controller: UIViewController, folder: URL, name: String) async throws {
        guard let window = controller.view.window, let scene = window.windowScene else { throw NativeShellError.page }
        let portrait = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: .portrait)
        defer { if window.bounds.width > window.bounds.height { scene.requestGeometryUpdate(portrait) } }
        for landscape in [true, false] {
            let mask: UIInterfaceOrientationMask = landscape ? .landscapeRight : .portrait
            scene.requestGeometryUpdate(UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: mask))
            func ready() -> Bool {
                guard controller.view.window === window, !controller.isBeingDismissed else { return false }
                let size = controller.view.bounds.size
                return (size.width > size.height) == landscape && (controller.traitCollection.verticalSizeClass == .compact) == landscape
            }
            for _ in 0..<60 {
                if ready() { break }
                try await Task.sleep(for: .milliseconds(100))
            }
            guard ready() else { throw URLError(.timedOut) }
            try await Task.sleep(for: .milliseconds(700))
            guard ready() else { throw NativeShellError.page }
            // On the short Wave simulator run, capture real rendered pixels
            // twice more, independently of the later touch/PCM harness.
            let count = landscape && name == "native-playback" ? 3 : 1
            for index in 0..<count {
                if index > 0 { try await Task.sleep(for: .milliseconds(240)) }
                guard ready() else { throw NativeShellError.page }
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                guard let data = image.pngData() else { throw NativeShellError.page }
                let suffix = index > 0 ? "-sweep-\(index).png" : (landscape ? "-party.png" : "-portrait.png")
                try data.write(to: folder.appendingPathComponent(name + suffix))
            }
        }
    }

    // The test driver supplies all gestures. Only media and the initial queue are fixtures.
    @MainActor private func prepareTouchCheck() async {
        do {
            for _ in 0..<400 {
                if shell.sharedLibrary && shell.ui.loaded && view.window != nil &&
                    view.window?.subviews.contains(where: { $0 is NativeSplashView }) == false { break }
                try await Task.sleep(for: .milliseconds(100))
            }
            guard shell.sharedLibrary, shell.ui.loaded else { throw NativeShellError.page }
            (view.window as? MoraTouchWindow)?.startSampling()
            if ProcessInfo.processInfo.arguments.contains("--home-without-track") { return }
            MoraTouchWindow.mark("prepareFiles")
            let folder = FileManager.default.temporaryDirectory
            let ids = ["tap-alpha", "tap-beta"]
            let downloads = NativeDownloadManager.shared
            shell.setNetworkFixture(true)
            NativeQueueController.shared.waveFixture = { path, _ in
                guard path == "/api/mobile/native-sources" else { return nil }
                return ["items": [], "settings": ["enabled": false]]
            }
            for (index, id) in ids.enumerated() {
                let url = folder.appendingPathComponent(id + ".wav")
                // Loop a short original PCM probe in the file, so slow
                // simulator queries cannot advance the queue before a swipe.
                try await Task.detached {
                    let clip = NativeProbeWave.make(track: index, seconds: 6)
                    var wave = Data(clip.prefix(44))
                    for _ in 0..<60 { wave.append(clip.dropFirst(44)) }
                    var riff = UInt32(wave.count - 8).littleEndian
                    var pcm = UInt32(wave.count - 44).littleEndian
                    withUnsafeBytes(of: &riff) { wave.replaceSubrange(4..<8, with: $0) }
                    withUnsafeBytes(of: &pcm) { wave.replaceSubrange(40..<44, with: $0) }
                    try wave.write(to: url)
                }.value
                downloads.removePlaybackFile(id)
                downloads.installPlaybackFile(url, id: id, duration: 360)
                let lines = (0..<90).map { number -> NativeLyricLine in
                    let start = Double(number) * 4
                    // After the cover swipe the next recording has line cues only.
                    let text = "\(id) melody\(number)"
                    if index == 1 { return NativeLyricLine(time: start, text: text) }
                    return NativeLyricLine(time: start, text: text, words: [
                        NativeLyricWord(time: start, end: start + 0.5, text: id),
                        NativeLyricWord(time: start + 0.5, end: start + 4, text: " melody\(number)")
                    ])
                }
                NativeLyricsService.shared.installFixture(id, NativeLyricsResult(status: "synced", lines: lines, plain: "", source: "file"))
            }
            var state = NativeDownloadsState()
            try state.receiveNative(downloads.list())
            let records = state.downloaded(in: [], byId: [:]) { downloads.localFile($0) != nil }
            let list = ids.compactMap { id in records.first { $0.id == id } }
            guard list.count == 2 else { throw NativeShellError.page }
            MoraTouchWindow.mark("startLocal")
            try await shell.playDownload(list, at: 0)
            MoraTouchWindow.mark("localStarted")
            for _ in 0..<600 {
                let state = NativeMixHost.shared.snapshot
                if state["playing"] as? Bool == true,
                   ((state["position"] as? NSNumber)?.doubleValue ?? 0) > 0 {
                    MoraTouchWindow.mark("localAdvanced")
                    return
                }
                try await Task.sleep(for: .milliseconds(100))
            }
            throw NativeShellError.timeout
        } catch {
            MoraTouchWindow.mark("setupFailed-\((error as NSError).code)")
            print("MORA touch fixture failed: \(error)")
        }
    }

    @MainActor private func checkWaveNetwork() async {
        let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let result = folder.appendingPathComponent("wave-network-check.txt")
        let downloads = NativeDownloadManager.shared
        let queue = NativeQueueController.shared
        let host = NativeMixHost.shared
        var status = "boot"
        var boundary = [String]()
        var detail = ""
        let observe = shell.$banner.compactMap { $0 }.sink { detail = $0 }
        defer { observe.cancel() }
        func wait(_ label: String, _ seconds: Int, _ ready: () -> Bool) async throws {
            status = label
            for _ in 0..<(seconds * 10) {
                if ready() { return }
                try await Task.sleep(nanoseconds: 100_000_000)
            }
            throw URLError(.timedOut)
        }
        func checkDoubleNext(_ label: String) async throws {
            status = label
            let target = queue.index + 2
            guard queue.entries.indices.contains(target), let epoch = host.snapshot["epoch"] as? Int else { throw NativeShellError.page }
            let entry = queue.entries[target].entryId
            let taps = (0..<2).map { _ in Task { @MainActor in await host.onRemoteNext?() } }
            for tap in taps { guard await tap.value == true else { throw NativeShellError.page } }
            try await Task.sleep(nanoseconds: 300_000_000)
            // Each select rebuilds the audio renderer and increments its epoch.
            guard queue.index == target, host.snapshot["entryId"] as? String == entry,
                  host.snapshot["epoch"] as? Int == epoch + 1, host.snapshot["playing"] as? Bool == true else { throw NativeShellError.page }
        }
        do {
            try await wait("native server", 40) { self.shell.sharedLibrary && self.shell.ui.loaded }
            let file = folder.appendingPathComponent("saved.wav")
            let fileB = folder.appendingPathComponent("saved-b.wav")
            let provider = NativeServerApp.root.appendingPathComponent("data/rotor-fixture.wav")
            try NativeProbeWave.make(track: 0, seconds: 24).write(to: file)
            try NativeProbeWave.make(track: 1, seconds: 24).write(to: fileB)
            try NativeProbeWave.make(track: 1, seconds: 8).write(to: provider)
            let ids = ["edge-a", "edge-b"]
            for id in ids { downloads.installPlaybackFile(id == ids[0] ? file : fileB, id: id, duration: 24) }
            let original = shell.offline
            defer {
                shell.setNetworkFixture(original)
                queue.waveFixture = nil
                for id in ids { downloads.removePlaybackFile(id) }
                try? FileManager.default.removeItem(at: file)
                try? FileManager.default.removeItem(at: fileB)
                try? FileManager.default.removeItem(at: provider)
            }
            var rotorCalls = 0, onlineLookups = 0
            var rotorCancelled = false
            queue.waveFixture = { path, body in
                if path == "/api/providers/yandex/wave" {
                    rotorCalls += 1
                    if rotorCalls == 1 {
                        do { try await Task.sleep(nanoseconds: 40_000_000_000) }
                        catch { rotorCancelled = true; throw error }
                    }
                    return ["items": (1...4).map { ["trackId": "rotor-\($0)"] }]
                }
                guard path == "/api/mobile/native-sources" else { return nil }
                let entries = body["entries"] as? [[String: Any]] ?? []
                let items = entries.map { row -> [String: Any] in
                    var item = row
                    let id = row["trackId"] as? String ?? ""
                    if ids.contains(id) && body["offlineOnly"] as? Bool != true { onlineLookups += 1 }
                    item["mixingAllowed"] = false
                    item["duration"] = ids.contains(id) ? 24.0 : 8.0
                    var source: [String: Any] = ["kind": "upload", "trackId": id]
                    if !ids.contains(id) { source["serverPath"] = "/data/rotor-fixture.wav" }
                    item["source"] = source
                    return item
                }
                // Missing library metadata must not hide a completed native job.
                return ["items": items.filter { !ids.contains($0["trackId"] as? String ?? "") },
                        "settings": ["enabled": false]]
            }
            var state = NativeDownloadsState()
            try state.receiveNative(downloads.list())
            let list = state.downloaded(in: [], byId: [:]) { downloads.localFile($0) != nil }.filter { ids.contains($0.id) }
            guard list.count == 2, list.allSatisfy({ $0.ok }) else { throw NativeShellError.page }
            for index in [0, 1] {
                shell.setNetworkFixture(index == 0)
                status = "start download \(index)"
                try await shell.playDownload(list, at: index)
                try await wait("download identity \(index)", 5) {
                    queue.currentEntry?.trackId == list[index].id && host.snapshot["playing"] as? Bool == true &&
                    host.snapshot["entryId"] as? String == queue.currentEntry?.entryId
                }
                guard queue.entries.map(\.trackId) == list.map(\.id), onlineLookups == 0 else { throw NativeShellError.page }
                if index == 0 && ProcessInfo.processInfo.arguments.contains("--party-check") {
                    let before = queue.entries.map(\.entryId)
                    let position = (host.snapshot["position"] as? NSNumber)?.doubleValue ?? 0
                    NativeLyricsService.shared.installFixture(list[index].id, NativeLyricsResult(
                        status: "synced", lines: (0..<12).map { NativeLyricLine(time: Double(2 * $0), text: "На волне \($0 + 1)") },
                        plain: "", source: nil))
                    defer { NativeLyricsService.shared.removeFixtures() }
                    try await wait("mini player", 4) { self.shell.miniTitle != nil }
                    guard let window = view.window, let scene = window.windowScene,
                          let delegate = UIApplication.shared.delegate as? AppDelegate,
                          delegate.application(.shared, supportedInterfaceOrientationsFor: window) == .portrait else {
                        throw NativeShellError.page
                    }
                    (window as? MoraTouchWindow)?.startSampling()
                    shell.openPlayer()
                    try await wait("full player", 4) {
                        guard let sheet = self.presentedViewController as? NativePlayerHostingController else { return false }
                        return sheet.view.window != nil && !sheet.isBeingPresented
                    }
                    guard let sheet = presentedViewController as? NativePlayerHostingController else { throw NativeShellError.page }
                    let model = sheet.rootView.model
                    try await wait("centered offline heading", 4) {
                        model.offline && model.visualHeadingMidX > 0 && abs(model.visualHeadingMidX - model.visualHeaderMidX) <= 0.5
                    }
                    status = "party rotation"
                    try await checkPartyRotation(sheet, folder: folder, name: "native-playback")
                    guard presentedViewController === sheet, sheet.rootView.model === model,
                          host.snapshot["entryId"] as? String == before.first, host.snapshot["playing"] as? Bool == true,
                          ((host.snapshot["position"] as? NSNumber)?.doubleValue ?? 0) > position,
                          queue.entries.map(\.entryId) == before else { throw NativeShellError.page }
                    scene.requestGeometryUpdate(.iOS(interfaceOrientations: .landscapeLeft))
                    try await wait("landscape before closing", 4) { sheet.traitCollection.verticalSizeClass == .compact && sheet.transitionCoordinator == nil }
                    model.close("close")
                    try await wait("return to portrait mini player", 4) {
                        self.presentedViewController == nil && self.shell.miniTitle != nil && window.bounds.height > window.bounds.width &&
                        delegate.application(.shared, supportedInterfaceOrientationsFor: window) == .portrait
                    }
                    guard host.snapshot["playing"] as? Bool == true, host.snapshot["entryId"] as? String == before.first else {
                        throw NativeShellError.page
                    }
                    // Reopen through the mini player and feed the pan handler before presentation completes.
                    try await wait("mini player ready for early swipe", 4) {
                        self.miniPlayerSourceView != nil && self.transitionCoordinator == nil
                    }
                    status = "early swipe during full player presentation"
                    shell.openPlayer()
                    guard let reopened = presentedViewController as? NativePlayerHostingController,
                          reopened !== sheet else { throw NativeShellError.page }
                    var finishes = 0
                    let finish = reopened.rootView.model.onFinish
                    reopened.rootView.model.onFinish = { action in
                        finishes += 1
                        finish?(action)
                    }
                    guard reopened.checkEarlySwipe() else { throw NativeShellError.page }
                    do {
                        try await wait("early swipe returns to mini player", 4) {
                            self.presentedViewController == nil && self.miniPlayerSourceView != nil && finishes == 1
                        }
                    } catch {
                        detail = "phase=\(reopened.checkSwipePhase) presented=\(self.presentedViewController != nil) mini=\(self.miniPlayerSourceView != nil) finishes=\(finishes)"
                        throw error
                    }
                    guard host.snapshot["playing"] as? Bool == true, host.snapshot["entryId"] as? String == before.first,
                          queue.entries.map(\.entryId) == before else { throw NativeShellError.page }
                }
            }
            try await queue.command("pause")
            status = "stalled rotor"
            let start = ProcessInfo.processInfo.systemUptime
            _ = try await shell.executeNativePlaybackCommand("wave", ["source": "yandex"])
            guard rotorCancelled, ProcessInfo.processInfo.systemUptime - start < 10,
                  let local = queue.currentEntry, ids.contains(local.trackId),
                  queue.waveSource == "yandex", host.snapshot["playing"] as? Bool == true else { throw NativeShellError.page }
            try await wait("prepared online tail", 19) {
                queue.entries.dropFirst().first?.trackId == "rotor-1" && rotorCalls >= 2
            }
            guard host.snapshot["entryId"] as? String == local.entryId else { throw NativeShellError.page }
            let boundaryStart = ProcessInfo.processInfo.systemUptime
            var lastBoundaryState = ""
            try await wait("natural transition", 45) {
                let snapshot = host.snapshot
                let prep = snapshot["preparation"] as? [String: Any]
                let index = snapshot["index"] as? Int ?? -1
                let ready = max(0, (snapshot["count"] as? Int ?? 0) - index - 1)
                let current = queue.currentEntry
                let matched = snapshot["entryId"] as? String == current?.entryId
                let playing = snapshot["playing"] as? Bool == true
                let online = current?.trackId == "rotor-1"
                let state = "q\(queue.index)-h\(index)-r\(ready)-match\(matched)-target\(online)-play\(playing)-waiting\(snapshot["waitingForPreparation"] as? Bool == true)-prepare\(prep?["running"] as? Bool == true)-failed\(prep?["failedCount"] as? Int ?? 0)"
                if state != lastBoundaryState {
                    lastBoundaryState = state
                    let ms = Int((ProcessInfo.processInfo.systemUptime - boundaryStart) * 1000)
                    boundary.append("\(ms)ms-\(state)")
                    if boundary.count > 24 { boundary.removeFirst() }
                }
                return online && playing && matched
            }
            let oldNext = queue.entries.first { $0.trackId == "rotor-2" }?.entryId
            queue.retuneWave(source: "yandex", basis: queue.waveBasis)
            try await wait("retuned current track", 4) {
                queue.currentEntry?.trackId == "rotor-2" && queue.currentEntry?.entryId != oldNext &&
                host.snapshot["entryId"] as? String == queue.currentEntry?.entryId && host.snapshot["playing"] as? Bool == true
            }
            if ProcessInfo.processInfo.arguments.contains("--liked-download-check") {
                try await checkDoubleNext("wave double next")
                // Exercise the same shell entry point as the button in NativeTrackListView.
                let selected = 37
                var shown = (0..<108).compactMap { NativeTrack(["id": "test-row-\($0)", "title": "Песня \($0)"]) }
                shown[selected - 2] = list[1]
                shown[selected - 1] = list[0]
                shown[selected] = list[1]
                var waitedForSelection = false
                var tailRequested = false
                let fixture = queue.waveFixture
                queue.waveFixture = { path, body in
                    if path == "/api/mobile/native-sources",
                       let row = (body["entries"] as? [[String: Any]])?.first, let id = row["trackId"] as? String {
                        if id == list[1].id { waitedForSelection = true }
                        if id.hasPrefix("test-row-") { tailRequested = true }
                        if id == list[1].id || id.hasPrefix("test-row-") {
                            try await Task.sleep(nanoseconds: 5_000_000_000)
                            return ["items": []]
                        }
                    }
                    return try await fixture?(path, body)
                }
                let tappedAt = ProcessInfo.processInfo.systemUptime
                shell.play(shown, at: selected, type: "liked", label: "Любимое")
                try await wait("liked local playback", 4) {
                    queue.currentEntry?.trackId == list[1].id && host.snapshot["playing"] as? Bool == true &&
                    host.snapshot["entryId"] as? String == queue.currentEntry?.entryId &&
                    ((host.snapshot["position"] as? NSNumber)?.doubleValue ?? 0) > 0.02
                }
                let progressMs = Int((ProcessInfo.processInfo.systemUptime - tappedAt) * 1000)
                guard !waitedForSelection, tailRequested, queue.waveSource == nil, queue.index == selected,
                      queue.entries.map(\.trackId) == shown.map(\.id) else { throw NativeShellError.page }
                queue.waveFixture = fixture
                shell.setNetworkFixture(true)
                // The second Previous has the same track ID as the first selection, but a different queue entry.
                for index in [selected - 1, selected - 2] {
                    status = "liked offline previous \(index)"
                    guard MPRemoteCommandCenter.shared().previousTrackCommand.isEnabled,
                          await host.onRemotePrevious?() == true,
                          queue.index == index, host.snapshot["playing"] as? Bool == true,
                          host.snapshot["entryId"] as? String == queue.entries[index].entryId else { throw NativeShellError.page }
                }
                try await checkDoubleNext("liked offline double next")
                let samples = (view.window as? MoraTouchWindow)?.lyricDiagnostics ?? ""
                try Data("passed likedProgressMs=\(progressMs) waveDoubleNext=passed likedDoubleNext=passed\nboundary=\(boundary)\n\(samples)".utf8)
                    .write(to: folder.appendingPathComponent("liked-playback-check.txt"), options: .atomic)
            }
            status = "passed"
        } catch {
            let snapshot = host.snapshot
            let progress = ["playing", "preparing", "failed", "count", "position", "ended"].map {
                "\($0)=\(snapshot[$0] ?? "-")"
            }.joined(separator: " ")
            status = "failed at \(status): \(error.localizedDescription) \(detail) queue=\(queue.entries.count) index=\(queue.index) matched=\(snapshot["entryId"] as? String == queue.currentEntry?.entryId) \(progress) boundary=\(boundary)"
        }
        try? Data(status.utf8).write(to: result, options: .atomic)
    }
    #endif

    @MainActor private func checkNativeUI() async {
        let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        // The empty-library backup fixture must not open the first-run restore alert over later checks.
        let restoreOffer = UserDefaults.standard.object(forKey: "mora.backup.offered")
        UserDefaults.standard.set(true, forKey: "mora.backup.offered")
        defer { UserDefaults.standard.set(restoreOffer, forKey: "mora.backup.offered") }
        func require(_ condition: Bool, _ message: String) throws {
            if !condition { throw NSError(domain: "NativeUI", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
        }
        func wait(_ condition: () -> Bool) async throws {
            for _ in 0..<240 {
                if condition() { return }
                try await Task.sleep(for: .milliseconds(250))
            }
            try require(false, "Timed out waiting for native UI")
        }
        func descendants(_ v: UIView) -> [UIView] { [v] + v.subviews.flatMap(descendants) }
        func capture(_ name: String) throws {
            // Full-screen presentation can detach the presenting controller's view.
            var visible: UIViewController = self
            while let next = visible.presentedViewController { visible = next }
            guard let window = visible.viewIfLoaded?.window ?? viewIfLoaded?.window else {
                throw NSError(domain: "NativeUI", code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing window for " + name])
            }
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
            guard let data = image.pngData() else { throw NativeShellError.page }
            try data.write(to: folder.appendingPathComponent(name + ".png"))
        }
        var report: [String: Any] = [:]
        do {
            try await wait { self.shell.ui.loaded && self.shell.webView != nil }
            try await wait { !NativeDeepLink.splashVisible }
            try require(FileManager.default.fileExists(atPath: folder.appendingPathComponent("native-splash.png").path), "Cold-launch native splash screenshot missing")
            report["splash"] = "Native launch splash (NativeSplash.swift) captured from the window"
            let web = shell.webView!
            // Wave and playback commands are native since stage 4; the deep link exercises the native router.
            NativeDeepLink.open(URL(string: "mora://liked")!)
            try await wait { self.shell.path == "/liked" }
            report["waveLink"] = "mora://liked reached the native router without the page"
            shell.go("/")
            try await wait { self.shell.ui.path == "/" }
            try await wait { self.shell.sharedLibrary }
            try await Task.sleep(for: .seconds(1))
            try capture("native-home")
            try await Task.sleep(for: .milliseconds(900))
            try capture("native-home-motion")
            // Hidden tabs retain full-height scroll views. Follow the actual hit-test path.
            let surface = content!.view!
            var target = surface.hitTest(CGPoint(x: surface.bounds.midX, y: surface.bounds.midY), with: nil)
            var vertical: UIScrollView?
            while let current = target {
                if let candidate = current as? UIScrollView, candidate.bounds.height > 300 {
                    vertical = candidate
                    break
                }
                target = current.superview
            }
            guard let scroll = vertical else { throw NativeShellError.page }
            let rest = scroll.contentOffset
            for (name, distance) in [("native-home-scroll", 180.0), ("native-home-pull", -210.0)] {
                scroll.setContentOffset(CGPoint(x: rest.x, y: rest.y + CGFloat(distance)), animated: false)
                try await Task.sleep(for: .milliseconds(180))
                try capture(name)
                report[name] = scroll.contentOffset.y - rest.y
            }
            scroll.setContentOffset(rest, animated: false)
            shell.select(.library)
            try await wait { self.shell.ui.path == "/library" && self.shell.activeTab == .library }
            try await Task.sleep(for: .seconds(1))
            try capture("native-library")
            shell.select(.home)
            try await wait { self.shell.ui.path == "/" }
            _ = try await web.evaluateJavaScript("window.__nativePagesOriginal=window.moraNativeUi;window.__nativePageCalls=[];window.moraNativeUi=async(n,a)=>{if(n==='backup'||n==='page'&&/^#\\/(settings|downloads|sound|backups|sources|import|yandex-playlists|smart-playlists|smart-playlist|duplicates|statistics|diagnostics|wave)(?:[?]|$)/.test(location.hash)){window.__nativePageCalls.push(n+':'+location.hash+':'+JSON.stringify(a||{}));throw Error('Native screen requested the page');}return window.__nativePagesOriginal(n,a);};0")
            let originalSettings = try await NativeServerApp.request("GET", "/api/settings")
            let originalAutomix = (originalSettings["automix"] as? [String: Any])?["enabled"] as? Bool ?? true
            do {
                _ = try await NativeServerApp.request("PUT", "/api/settings", body: ["automix": ["enabled": !originalAutomix]])
                try await wait { self.shell.ui.playback.automix == !originalAutomix }
                shell.go("/settings")
                try await wait { self.shell.ui.path == "/settings" && self.shell.nativeContentVisible }
                try await Task.sleep(for: .seconds(2))
                try capture("native-settings")
            } catch {
                _ = try? await NativeServerApp.request("PUT", "/api/settings", body: ["automix": ["enabled": originalAutomix]])
                throw error
            }
            _ = try await NativeServerApp.request("PUT", "/api/settings", body: ["automix": ["enabled": originalAutomix]])
            try await wait { self.shell.ui.playback.automix == originalAutomix }
            report["settings"] = "SwiftUI settings rendered without a page description; native PUT synchronized playback over server events"
            let downloadFixture = NativeDownloadManager.shared.installVisualFixture()
            defer { NativeDownloadManager.shared.removeVisualFixture(downloadFixture) }
            shell.go("/downloads")
            try await wait { self.shell.ui.path == "/downloads" }
            try await Task.sleep(for: .seconds(2))
            try capture("native-downloads")
            shell.go("/sound")
            try await wait { self.shell.ui.path == "/sound" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(2))
            try capture("native-sound")
            report["sound"] = "SwiftUI EQ and preset controls rendered without a page description"
            shell.go("/sources")
            try await wait { self.shell.ui.path == "/sources" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(2))
            try capture("native-sources")
            report["sources"] = "SwiftUI account forms rendered against the JSC API without page descriptions or account changes"
            shell.go("/import")
            try await wait { self.shell.ui.path == "/import" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(2))
            try capture("native-import")
            shell.go("/smart-playlists")
            try await wait { self.shell.ui.path == "/smart-playlists" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(2))
            try capture("native-smart-playlists")
            report["smartPlaylists"] = "SwiftUI smart playlist list rendered against the JSC API without a page description"
            shell.go("/smart-playlist/new")
            try await wait { self.shell.ui.path == "/smart-playlist/new" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(2))
            try capture("native-smart-editor")
            report["smartEditor"] = "SwiftUI rule editor rendered without a page description"
            shell.go("/duplicates")
            try await wait { self.shell.ui.path == "/duplicates" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(2))
            try capture("native-duplicates")
            report["duplicates"] = "SwiftUI duplicate groups rendered without a page description"
            shell.go("/statistics")
            try await wait { self.shell.ui.path == "/statistics" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(2))
            try capture("native-statistics")
            report["statistics"] = "SwiftUI listening statistics rendered without a page description"
            shell.go("/diagnostics")
            try await wait { self.shell.ui.path == "/diagnostics" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(2))
            try capture("native-diagnostics")
            report["diagnostics"] = "SwiftUI AutoMix diagnostics rendered against the JSC API without a page description"
            var backupTask: Task<Bool, Never>?
            try await wait {
                if backupTask == nil { backupTask = self.shell.captureBackup() }
                return backupTask != nil
            }
            let backupSaved = await backupTask!.value
            try require(backupSaved, "The native automatic backup did not finish successfully")
            shell.go("/backups")
            try await wait { self.shell.ui.path == "/backups" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(2))
            try capture("native-backups")
            report["backups"] = "Automatic backup captured through the native server; SwiftUI backups rendered without page calls"
            let pageCalls = try await web.evaluateJavaScript("window.__nativePageCalls") as? [Any] ?? []
            try require(pageCalls.isEmpty, "Native screens/backups depended on the page: " + pageCalls.map { "\($0)" }.joined(separator: " | "))
            NativeDownloadManager.shared.removeVisualFixture(downloadFixture)
            _ = try await web.evaluateJavaScript("window.moraNativeUi=window.__nativePagesOriginal;0")
            report["downloads"] = "SwiftUI downloads rendered with an in-memory native progress fixture, without a page description"
            shell.go("/more")
            try await wait { self.shell.ui.path == "/more" }
            shell.setShown(false)
            var recoveryReady = false
            for _ in 0..<40 {
                recoveryReady = try await web.evaluateJavaScript("!document.getElementById('root').inert && [...document.querySelectorAll('button')].some(b=>b.textContent.includes('Включить нативный интерфейс'))") as? Bool == true
                if recoveryReady { break }
                try await Task.sleep(for: .milliseconds(250))
            }
            try require(recoveryReady, "Web fallback has no native UI recovery action")
            _ = try await web.evaluateJavaScript("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Включить нативный интерфейс')).click();0")
            try await wait { self.shell.shown && self.shell.nativeContentVisible }
            report["nativeRecovery"] = "Switched to web fallback and returned through its real More-page button"
            func waitForQuery(_ query: String) async throws {
                let encoded = String(data: try JSONSerialization.data(withJSONObject: query, options: .fragmentsAllowed), encoding: .utf8)!
                for _ in 0..<40 {
                    if self.shell.catalog.recordedSearchQueries.contains(query) { return }
                    if try await web.evaluateJavaScript("window.__uiQueries.includes(" + encoded + ")") as? Bool == true { return }
                    try await Task.sleep(for: .milliseconds(250))
                }
                let seen = try await web.evaluateJavaScript("JSON.stringify(window.__uiQueries)") as? String ?? "unknown"
                try require(false, "Search query missing; native=" + shell.searchQuery + "; bridge=" + seen)
            }
            _ = try await web.evaluateJavaScript("window.__uiQueries=[]; window.__uiOriginal=window.moraNativeUi; window.moraNativeUi=async(n,a)=>{if(n==='search'){if(a.source==='yandex'){window.__yandexSearchPageCalls=(window.__yandexSearchPageCalls||0)+1;throw Error('Yandex search depended on the page');}window.__uiQueries.push(a.q);return {session:'fixture-'+a.source,tracks:[{id:'fixture',title:'Native Song',artist:'Native Artist',album:'Native Album',duration:180,explicit:true,ok:true}],artists:[],albums:[],more:false};}if(n==='page'&&/^#\\/catalog\\//.test(location.hash)){window.__catalogPageCalls=(window.__catalogPageCalls||0)+1;throw Error('Catalog depended on the page');}if(n==='versionTarget')return{id:'fixture',title:'Native Song',artist:'Native Artist',album:'Native Album',duration:180,ok:true};if(n==='versionSearch')return{session:'versions-fixture',rows:[{key:'yandex:1',id:'ya-1',title:'Native Song Live',artist:'Native Artist',duration:180,ok:true,source:'Яндекс Музыка',tags:'live'}],errors:[]};return window.__uiOriginal(n,a);};0")
            shell.go("/search")
            try await wait { self.shell.ui.path == "/search" && descendants(self.content!.view).contains { $0 is UISearchTextField } }
            try await Task.sleep(for: .seconds(2))
            let field = descendants(content!.view).compactMap { $0 as? UISearchTextField }.first!
            let inert = try await web.evaluateJavaScript("document.getElementById('root').inert && !document.activeElement.matches('input,textarea')") as? Bool == true
            try require(inert, "Hidden web search stole focus")
            try require(!field.isFirstResponder, "Search opened keyboard automatically")
            try require(field.becomeFirstResponder(), "Native search cannot receive focus")
            field.insertText("MORA")
            try await Task.sleep(for: .seconds(2))
            try require(field.text == "MORA", "Typed text is missing from native search")
            try await waitForQuery("MORA")
            report["nativeQuery"] = shell.searchQuery
            report["search"] = "typed MORA through UIKit into SwiftUI and bridge; no automatic focus"
            try capture("native-search")
            view.endEditing(true)
            shell.catalogFixtureLinked = true
            defer { shell.catalogFixtureLinked = false }
            shell.catalog.installSearchFixture("yandex", [
                "session": "native-yandex-fixture",
                "tracks": [["id": "fixture", "title": "Native Song", "artist": "Native Artist", "album": "Native Album", "duration": 180.0, "explicit": true, "ok": true]],
                "artists": [["id": "77", "title": "Native Artist", "detail": "Исполнитель", "path": "/catalog/artist/77"]],
                "albums": [["id": "88", "title": "Native Album", "detail": "2026", "path": "/catalog/album/88"]],
                "more": false,
            ])
            _ = shell.receive(["path": "/search", "loaded": true, "wave": ["yandex": true]])
            try require(shell.ui.wave.yandex, "Catalog fixture missing native Yandex connection")
            shell.searchSource = "yandex"; shell.searchQuery = "Каталог"
            try await wait { self.shell.catalog.recordedSearchQueries.contains("Каталог") }
            let yandexPageCalls = try await web.evaluateJavaScript("window.__yandexSearchPageCalls || 0") as? Int ?? -1
            try require(yandexPageCalls == 0, "Yandex search depended on the page")
            try await Task.sleep(for: .seconds(1))
            try capture("native-search-yandex")
            shell.catalog.removeSearchFixtures()
            shell.catalog.installFixture("/catalog/artist/77", ["title": "Native Artist", "style": "catalog", "sections": [
                ["rows": [["kind": "hero", "style": "artist", "title": "Native Artist", "subtitle": "Альтернатива · Хип-хоп", "play": ["name": "catalogPlay", "args": [:]], "shuffle": ["name": "catalogPlay", "args": ["shuffle": true]]]]],
                ["title": "Популярные треки", "rows": [["kind": "item", "title": "Native Song · 3:00", "subtitle": "Native Artist"]]],
                ["title": "Альбомы", "rows": [["kind": "shelf", "items": [["id": "88", "title": "Native Album", "detail": "2026", "path": "/catalog/album/88"]]]]]]])
            shell.catalog.installFixture("/catalog/album/88", ["title": "Native Album", "style": "catalog", "sections": [
                ["rows": [["kind": "hero", "style": "album", "title": "Native Album", "subtitle": "Native Artist", "detail": "2026 · 1 трек", "play": ["name": "catalogPlay", "args": [:]], "shuffle": ["name": "catalogPlay", "args": ["shuffle": true]]]]],
                ["rows": [["kind": "item", "title": "Native Song · 3:00", "subtitle": "Native Artist", "number": 1]]]]])
            shell.go("/catalog/artist/77")
            try await wait { self.shell.ui.path == "/catalog/artist/77" }
            try await Task.sleep(for: .seconds(1))
            try require(shell.nativeContentVisible && shell.screen == .page, "Artist fell back to a web page")
            try capture("native-catalog-artist")
            let fixtureURL = "https://example.invalid/fixture-portrait.jpg"
            shell.rememberPortrait(fixtureURL, name: "Fixture Artist", feed: .yandex, path: "/catalog/artist/77")
            try require(shell.portrait("fixture artist", feed: .yandex) == fixtureURL, "Profile photo missing in home cache")
            try require(shell.portrait("fixture artist", feed: .duo) == nil, "Profile photo leaked across catalogs")
            shell.go("/catalog/album/88")
            try await wait { self.shell.ui.path == "/catalog/album/88" }
            try await Task.sleep(for: .seconds(1))
            try capture("native-catalog-album")
            let catalogPageCalls = try await web.evaluateJavaScript("window.__catalogPageCalls || 0") as? Int ?? -1
            try require(catalogPageCalls == 0, "Catalog pages depended on the page description")
            shell.catalog.removeFixtures()
            _ = shell.receive(["path": "/catalog/album/88", "loaded": true, "wave": ["yandex": true]])
            shell.presentVersions(id: "fixture")
            try await wait { self.presentedViewController != nil }
            try await Task.sleep(for: .seconds(2))
            try capture("native-versions")
            presentedViewController?.dismiss(animated: false)
            try await wait { self.presentedViewController == nil }
            shell.catalogFixtureLinked = false
            report["catalog"] = "native Yandex search, artist, album and version sheet rendered with fixtures"
            shell.go("/")
            try await wait { self.shell.ui.path == "/" }
            shell.waveSource = .own
            shell.go("/wave")
            try await wait { self.content?.presentedViewController != nil }
            try await Task.sleep(for: .seconds(2))
            try require(shell.path == "/" && shell.ui.path == "/", "Wave settings navigated away from Home")
            let page = try await shell.wave.settingsPage("own", request: { try await NativeServerApp.request($0, $1, body: $2) })
            try require(page["title"] as? String == "Настроить волну", "Wave settings failed to load")
            // The sheet's play action is a SwiftUI accessibility element, not a UIView, so it cannot be
            // asserted through the UIKit tree; simctl's screenshot of the sheet is the visual evidence.
            report["wave"] = "native sheet presented; Home route preserved; settings loaded"
            try capture("native-wave")
            shell.waveSettingsOpen = false
            try await wait { self.content?.presentedViewController == nil }
            // The shell opens the settings sheet for /wave; the page builder is asserted directly.
            let wavePage = try await shell.wave.page(source: "own", ui: shell.ui, byId: shell.byId, libraryCount: shell.library.count,
                                                    request: { try await NativeServerApp.request($0, $1, body: $2) })
            try require(wavePage["title"] as? String == "Моя волна", "Wave page failed to build")
            report["wavePage"] = "native wave page builder rendered from the queue slice without a page description"
            let player = NativePlayerModel(host: shell.host!)
            player.installVisualFixture()
            let sheet = NativePlayerHostingController(rootView: NativePlayerView(model: player))
            sheet.overrideUserInterfaceStyle = .dark
            sheet.modalPresentationStyle = .pageSheet
            player.controller = sheet
            present(sheet, animated: true)
            try await Task.sleep(for: .seconds(2))
            try capture("native-player-mixing")
            try await Task.sleep(for: .seconds(4))
            try capture("native-player-queue")
            player.playbackMode("repeat")
            try await wait { !player.changingMode }
            try require(player.actionError == nil && player.modes.repeatMode == "all", "Repeat queue did not reach controller")
            player.playbackMode("repeat")
            try await wait { !player.changingMode }
            try require(player.actionError == nil && player.modes.repeatMode == "one", "Repeat one did not reach controller")
            player.playbackMode("shuffle")
            try await wait { !player.changingMode }
            try require(player.actionError == nil && player.modes.shuffle, "Shuffle did not reach controller")
            player.playbackMode("automix")
            try await wait { !player.changingMode }
            try require(player.actionError == nil && !player.modes.automix, "AutoMix did not save settings")
            let mixSettings = try await NativeServerApp.request("GET", "/api/settings")
            let savedMix = mixSettings["automix"] as? [String: Any]
            try require(savedMix?["enabled"] as? Bool == false && savedMix?["crossfadeEnabled"] as? Bool == true,
                        "Turning AutoMix off must activate ordinary crossfade")
            try capture("native-player-modes")
            NativeLyricsService.shared.installFixture("visual-a", NativeLyricsResult(
                status: "synced",
                lines: [
                    NativeLyricLine(time: 120, text: "Когда гаснут огни большого города"),
                    NativeLyricLine(time: 158, text: "Музыка держит нас на одной волне\nи не отпускает до самого рассвета"),
                    NativeLyricLine(time: 240, text: "Среди шума улиц слышен только этот бит"),
                    NativeLyricLine(time: 252, text: "Каждый переход звучит как одно дыхание"),
                    NativeLyricLine(time: 264, text: "Тёмный изумруд и мягкий свет в ночи"),
                    NativeLyricLine(time: 276, text: "Остаётся только слушать до конца"),
                ],
                plain: "Музыка держит нас на одной волне",
                source: "lrclib",
                matched: NativeLyricMatched(title: "Native Player", artist: "MORA", duration: 180)
            ))
            player.visualShowLyrics = true
            try await Task.sleep(for: .seconds(1))
            try capture("native-player-lyrics")
            #if targetEnvironment(simulator)
            if UIDevice.current.userInterfaceIdiom == .phone {
                try await checkPartyRotation(sheet, folder: folder, name: "native-player")
                try require(sheet.rootView.model === player && player.visualShowLyrics, "Lost portrait player after rotation")
                report["party"] = "native landscape lyrics and return to portrait on the same visual fixture"
            }
            #endif
            player.visualShowLyrics = false
            NativeLyricsService.shared.removeFixtures()
            report["player"] = "visual mixing fixture, native lyrics panel and animated queue; real shuffle, repeat all/one and AutoMix passed"
            player.open("artist")
            try await wait { self.shell.ui.path == "/catalog/artist/77" && self.presentedViewController == nil }
            try await Task.sleep(for: .seconds(1))
            try capture("native-player-artist-link")
            shell.go("/import")
            try await wait { self.shell.ui.path == "/import" }
            let file = folder.appendingPathComponent("MORA Native Import.wav")
            try NativeProbeWave.make(track: 0, seconds: 1).write(to: file)
            let before = Set(shell.library.map(\.id))
            var selected: [URL] = [], cancelled = false
            let documentPicker = NativeDocumentPicker(types: [.audio], multiple: true) { result in
                switch result {
                case .success(let urls): selected = urls
                case .failure(let error): cancelled = (error as NSError).code == CocoaError.Code.userCancelled.rawValue
                }
            }
            let picker = documentPicker.controller
            documentPicker.documentPickerWasCancelled(picker)
            try require(cancelled, "File picker did not report cancellation")
            try require(picker.allowsMultipleSelection, "File picker lost multiple selection")
            documentPicker.present(from: self)
            try await wait { self.presentedViewController === picker && picker.viewIfLoaded?.window != nil && !picker.isBeingPresented }
            try await Task.sleep(for: .seconds(2))
            try capture("native-file-picker")
            documentPicker.documentPicker(picker, didPickDocumentsAt: [file])
            try await wait { selected == [file] && self.presentedViewController == nil }
            NativePickedFile.discardTemporaryCopy(file)
            try require(FileManager.default.fileExists(atPath: file.path), "Import removed the original document")
            let temporary = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
            try NativeProbeWave.make(track: 0, seconds: 1).write(to: temporary)
            NativePickedFile.discardTemporaryCopy(temporary)
            try require(!FileManager.default.fileExists(atPath: temporary.path), "Temporary document copy was not removed")
            let selectedFile = selected[0]
            let staged = try await Task.detached { try NativeImportFiles.stage(selectedFile, root: NativeServerApp.root) }.value
            _ = try await NativeServerApp.request("POST", "/api/mobile/import-file", body: ["file": staged.file, "name": staged.name], timeout: 45)
            try await Task.sleep(for: .seconds(1))
            report["importMessage"] = shell.banner
            try await wait { self.shell.library.contains { !before.contains($0.id) && $0.duration > 0 } }
            shell.go("/library/tracks")
            try await wait { self.shell.ui.path == "/library/tracks" }
            try await Task.sleep(for: .seconds(1))
            try capture("native-import-library")
            report["import"] = "UIKit picker delegate, private file copy, direct JSC WAV import and visible library row passed without base64 or page actions"
            let restoredTrack = shell.library.first { !before.contains($0.id) && $0.duration > 0 }!
            _ = try await web.evaluateJavaScript("window.__libraryOriginal=window.moraNativeUi;window.__libraryCalls=[];window.moraNativeUi=async(n,a)=>{if(n==='reactSaved'||n==='addToPlaylist'||n==='act'&&['createPlaylist','renamePlaylist','deletePlaylist','removeFromPlaylist','reorderPlaylist','exportPlaylist','clearHistory','likeAll'].includes(a.name)||n==='page'&&/^#\\/(history|library\\/playlists|playlist\\/)/.test(location.hash)){window.__libraryCalls.push(n);throw Error('Library action depended on page');}return window.__libraryOriginal(n,a);};0")
            let createdNatively = try await shell.executeLibraryAction("createPlaylist", ["value": "Native actions fixture"])
            try require(createdNatively, "Native playlist creation fell back to page")
            guard let playlist = shell.playlists.first(where: { $0.name == "Native actions fixture" }) else { throw NativeShellError.page }
            _ = try await shell.executeLibraryAction("addToPlaylist", ["playlistId": playlist.id, "ids": [restoredTrack.id, restoredTrack.id]])
            _ = try await shell.executeLibraryAction("renamePlaylist", ["id": playlist.id, "value": "Native renamed fixture"])
            try require(shell.playlists.first(where: { $0.id == playlist.id })?.name == "Native renamed fixture", "Renamed playlist snapshot was stale")
            try await wait { self.shell.ui.path == "/playlist/" + playlist.id }
            try await Task.sleep(for: .seconds(1))
            try capture("native-playlist-actions")
            _ = try await shell.executeLibraryAction("exportPlaylist", ["id": playlist.id])
            try await wait { self.presentedViewController is UIActivityViewController }
            try await Task.sleep(for: .seconds(1))
            try capture("native-playlist-export")
            presentedViewController?.dismiss(animated: false)
            try await wait { self.presentedViewController == nil }
            let contents = try await NativeServerApp.request("GET", "/api/playlists/" + playlist.id)
            let entries = (contents["entries"] as! [[String: Any]]).map { ($0["entryId"] as! NSNumber).intValue }
            try require(entries.count == 2 && entries[0] != entries[1], "Duplicate playlist occurrences were lost")
            _ = try await shell.executeLibraryAction("reorderPlaylist", ["id": playlist.id, "entries": entries, "from": 0, "to": 2])
            _ = try await shell.executeLibraryAction("removeFromPlaylist", ["id": playlist.id, "entry": entries[0]])
            let afterRemoval = try await NativeServerApp.request("GET", "/api/playlists/" + playlist.id)
            let keptEntries = afterRemoval["entries"] as! [[String: Any]]
            try require(keptEntries.count == 1 && (keptEntries[0]["entryId"] as? NSNumber)?.intValue == entries[1], "Removal deleted another playlist occurrence")
            func waitForSavedReaction(_ value: Int) async throws {
                for _ in 0..<40 {
                    let result = try await NativeServerApp.request("GET", "/api/library")
                    let tracks = result["tracks"] as? [[String: Any]] ?? []
                    if tracks.contains(where: { $0["id"] as? String == restoredTrack.id && ($0["reaction"] as? NSNumber)?.intValue == value }) { return }
                    try await Task.sleep(for: .milliseconds(250))
                }
                try require(false, "Native reaction did not reach SQLite")
            }
            shell.react(id: restoredTrack.id, value: 1)
            try await waitForSavedReaction(1)
            shell.react(id: restoredTrack.id, value: 0)
            try await waitForSavedReaction(0)
            _ = try await shell.executeLibraryAction("likeAll", ["ids": [restoredTrack.id, restoredTrack.id]])
            try await waitForSavedReaction(1)
            _ = try await NativeServerApp.request("POST", "/api/plays", body: ["trackId": restoredTrack.id, "context": "native-ui-check"])
            try await shell.refreshLibraryAfterMutation()
            shell.go("/history")
            try await wait { self.shell.ui.path == "/history" }
            try await Task.sleep(for: .seconds(1))
            try capture("native-history-actions")
            _ = try await shell.executeLibraryAction("clearHistory")
            let historyAfterClear = try await NativeServerApp.request("GET", "/api/history")
            try require((historyAfterClear["items"] as? [Any])?.isEmpty == true && shell.reaction(restoredTrack.id) == 1, "Clearing history changed likes or kept plays")
            _ = try await shell.executeLibraryAction("deletePlaylist", ["id": playlist.id])
            try require(!shell.playlists.contains(where: { $0.id == playlist.id }) && shell.byId[restoredTrack.id] != nil, "Deleting playlist deleted its track")
            let libraryCalls = try await web.evaluateJavaScript("window.__libraryCalls.length") as? Int ?? -1
            try require(libraryCalls == 0, "Native library actions depended on page")
            _ = try await web.evaluateJavaScript("window.moraNativeUi=window.__libraryOriginal;0")
            report["libraryActions"] = "Direct playlist create/add/rename/export/reorder/remove/delete, duplicate occurrence IDs, reactions/bulk likes and clear history passed with page commands forbidden"
            _ = try await shell.executeLibraryAction("saveTrackMetadata", [
                "id": restoredTrack.id,
                "defaults": ["title": "MORA Native Song", "artist": "MORA Artist", "album": "MORA Album",
                             "albumArtist": "MORA Artist", "genre": "Test", "year": "2026"]])
            try require(shell.byId[restoredTrack.id]?.album == "MORA Album", "Native metadata save was not applied")
            _ = try await web.evaluateJavaScript("window.__musicOriginal=window.moraNativeUi;window.__musicPageCalls=[];window.moraNativeUi=async(n,a)=>{if(n==='page'){window.__musicPageCalls.push(location.hash);throw Error('Music page depended on the page');}return window.__musicOriginal(n,a);};0")
            shell.go("/library")
            try await wait { self.shell.path == "/library" && self.shell.nativeContentVisible }
            try await Task.sleep(for: .seconds(1))
            try capture("native-library")
            let musicScreens: [(String, String)] = [("/library/albums", "native-albums"), ("/library/artists", "native-artists"),
                ("/album/MORA%20Artist/MORA%20Album", "native-album"), ("/artist/MORA%20Artist", "native-artist"),
                ("/track-edit/\(restoredTrack.id)", "native-track-editor")]
            for (path, shot) in musicScreens {
                shell.go(path)
                try await wait { self.shell.path == path && self.shell.nativeContentVisible }
                try await Task.sleep(for: .seconds(1))
                try capture(shot)
            }
            let musicCalls = try await web.evaluateJavaScript("window.__musicPageCalls") as? [Any] ?? []
            try require(musicCalls.isEmpty, "Music pages depended on the page: " + musicCalls.map { "\($0)" }.joined(separator: " | "))
            _ = try await web.evaluateJavaScript("window.moraNativeUi=window.__musicOriginal;0")
            report["musicPages"] = "Native album and artist lists, album and artist pages and the track editor rendered without page descriptions"
            let saved: [String: Any] = ["items": [["entryId": "restored-fixture", "trackId": restoredTrack.id, "origin": "user"]],
                "index": 0, "position": 0.25, "context": ["type": "library", "label": "Медиатека"], "shuffle": false, "repeat": "off", "volume": 1]
            _ = try await web.callAsyncJavaScript("const r = await fetch('/api/queue',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(saved)}); if(!r.ok)throw Error(r.status); return 0;", arguments: ["saved": saved], in: nil, contentWorld: .page)
            // The worker writes its database image up to 60 s later; leaving the page (pagehide) flushes it,
            // as going to the background does on a phone. A reload alone would drop the saved queue.
            _ = try await web.evaluateJavaScript("window.dispatchEvent(new Event('pagehide'));0")
            try await Task.sleep(for: .seconds(3))
            _ = try await web.evaluateJavaScript("location.reload();0")
            try await wait { self.shell.ui.now?.entryId == "restored-fixture" && self.shell.ui.loaded }
            try require(shell.ui.now?.playing == false, "Restore started music automatically")
            shell.openPlayer()
            try await wait { self.presentedViewController is UIHostingController<NativePlayerView> }
            try await Task.sleep(for: .seconds(2))
            guard let restoredPlayer = (presentedViewController as? UIHostingController<NativePlayerView>)?.rootView.model else { throw NativeShellError.page }
            try require(restoredPlayer.state.trackId == restoredTrack.id && restoredPlayer.state.active, "Restored native player lost track")
            try require(abs(restoredPlayer.state.position - 0.25) < 0.01 && !restoredPlayer.state.playing, "Restored player lost paused position")
            try require(!shell.ui.overlay, "Restore opened the web full player")
            try capture("native-restored-player")
            restoredPlayer.close("close")
            report["restore"] = "Persisted paused queue, WebContent reload and native player presentation without autoplay passed"
            report["status"] = "passed"
        } catch {
            report["status"] = "failed"; report["error"] = error.localizedDescription
            report["startup"] = ["loaded": shell.ui.loaded, "webViewAttached": shell.webView != nil,
                                 "shellInstalled": content != nil, "serverBooted": NativeServerApp.booted]
            report["nativeServerTrace"] = NativeServerApp.shared?.trace ?? []
        }
        try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]).write(to: folder.appendingPathComponent("native-ui-check.json"))
    }
}
#endif

enum NativeShellError: LocalizedError {
    case page, timeout
    var errorDescription: String? { self == .timeout ? "Медиатека не отвечает" : "Медиатека ещё загружается" }
}

final class NativePlaybackProgress: ObservableObject {
    @Published private(set) var sample = NativeMiniProgressSample()
    var position: Double { sample.position }
    var duration: Double { sample.duration }
    var blending: Bool { sample.blending }

    func update(_ next: NativePlayerState) {
        if let nextSample = sample.updating(next) { sample = nextSample }
    }

    func reset() { sample = NativeMiniProgressSample() }

    var fraction: Double { duration > 0 ? min(1, max(0, position / duration)) : 0 }
}

final class NativeNowPlayingBadgeState: ObservableObject {
    @Published var trackId: String? = nil
    @Published var playing: Bool = false
}

struct NativeCatalogPreview: Equatable {
    let path: String
    let title: String
    let detail: String
    let cover: String?
    let isArtist: Bool
}

/// Swift reads library data from the server's SQLite; the page still owns routing and commands.
final class NativeShellStore: ObservableObject {
    static weak var shared: NativeShellStore?
    private static let yandexLinkedKey = "mora.yandexLinked.v1"
    /// Screens drawn in Swift: a page view left over from a route change must not ask WebContent for them.
    static let ownScreens: Set<String> = ["/settings", "/sources", "/downloads", "/sound", "/backups", "/statistics", "/lan-sync"]
    @Published private(set) var library: [NativeTrack] = []
    private(set) var byId: [String: NativeTrack] = [:] { didSet { playerQueueRevision &+= 1 } }
    private(set) var cachedLiked: [NativeTrack] = []
    private(set) var offlineTrackCount = 0
    private(set) var recentlyPlayedTracks: [NativeTrack] = []
    private(set) var favoriteArtists: [(name: String, cover: String?)] = []
    private(set) var artistStations: [NativeArtistStation] = []
    private(set) var likedArtists: [String] = []
    private(set) var artistCount = 0
    private(set) var albumCount = 0
    private(set) var playlistCoversById: [String: [String]] = [:]
    private(set) var recentLibraryTracks: [NativeTrack] = []
    let playbackProgress = NativePlaybackProgress()
    let nowPlaying = NativeNowPlayingBadgeState()
    let imports = NativeImportState()
    let smart = NativeSmartState()
    var pendingYandexWarm: Task<Void, Never>?
    let wave = NativeWaveState()
    let catalog = NativeCatalogState()
    let diagnostics = NativeDiagnosticsState()
    /// Bumped on every snapshot: native pages reload their description from the page.
    @Published private(set) var revision = 0
    // The full player merges library metadata, reactions and queue order.
    // A playhead tick alone must not rebuild that list.
    private(set) var playerQueueRevision: UInt = 0
    private var syncedQueueRevision: UInt?
    private(set) var queue: [NativeQueuedTrack] = [] {
        didSet {
            syncedQueueRevision = nil
            playerQueueRevision &+= 1
        }
    }
    @Published private(set) var playlists: [NativePlaylist] = []
    @Published private(set) var ui = NativeUiState()
    /// The route on screen: the page's, or the one native just asked for (until the page confirms it).
    @Published private(set) var path = "/"
    @Published var activeTab: NativeTab = .home
    @Published var tabPaths: [NativeTab: [String]] = [.home: [], .library: [], .search: [], .settings: []]
    @Published private(set) var onlineEpoch = 0
    @Published private(set) var shown = UserDefaults.standard.object(forKey: "mora.nativeShell") as? Bool ?? true
    @Published private(set) var player = NativePlayerState()
    @Published private(set) var artwork: UIImage?
    @Published private(set) var ambientColor: Color = .moraMint
    @Published private var profiles: [String: MoraArtistProfile] = [:]
    @Published var banner: String?
    @Published var catalogPreview: NativeCatalogPreview?
    weak var webView: WKWebView?
    weak var presenter: UIViewController?
    var host: NativeMixHost?
    private var timer: Timer?
    private var libraryPollTick = 0
    private var userPickedSearchSource = false
    private var artworkKey: NativeMiniArtworkKey?
    private var artworkTask: Task<Void, Never>?
    private var ambientTask: Task<Void, Never>?
    private var ambientKey = ""
    private var ambientMissed = false
    private var libraryArtistPaths: [String: String] = [:]
    private var artistRequests: [String: Task<MoraArtistProfile?, Never>] = [:]
    private var artistNavigation: Task<Void, Never>?
    private var artistPrefetch: Task<Void, Never>?
    private var artistMisses: [String: Date] = [:]
    private var bannerTask: DispatchWorkItem?
    private var reactions = NativeReactionOutbox() { didSet { playerQueueRevision &+= 1 } }
    private var sendingReactions = false
    @Published private(set) var sheetOpen = false
    private var pending: (path: String, at: Date)?
    private var navHistory: [String] = []
    private var stationWrite: DispatchWorkItem?
    private let stationIO = DispatchQueue(label: "ru.mora.station")
    private var station: NativeStationSnapshot?
    private var backupTimer: Timer?
    private var backingUp = false
    private var checkingRestore = false
    private var backupRevision = -1
    private let libraryIO = DispatchQueue(label: "ru.mora.library", qos: .userInitiated)
    private var libraryReader: NativeLibraryStore? // accessed only on libraryIO
    private var libraryReading = false
    private(set) var librarySnapshot: NativeLibraryStore.Snapshot?
    private var savedIds: Set<String> = []
    private var libraryFailure: String?
    var playlistSort: [String: String] = [:]
    var diagnosticExport: (@MainActor () async throws -> URL)?
    @MainActor func exportDiagnostics() async throws -> URL {
        guard let diagnosticExport else { throw NativeShellError.page }
        return try await diagnosticExport()
    }
    func remapReactions(_ mapping: [String: String]) { reactions.remap(mapping); flushReactions() }

    @discardableResult func captureBackup() -> Task<Bool, Never>? {
        guard (sharedLibrary || ui.loaded), !backingUp, sharedLibrary || revision != backupRevision else { return nil }
        backingUp = true
        let revision = self.revision
        return Task { @MainActor in
            let lease = UIApplication.shared.beginBackgroundTask(withName: "MORA backup", expirationHandler: nil)
            defer { self.backingUp = false; if lease != .invalid { UIApplication.shared.endBackgroundTask(lease) } }
            do {
                let text: String
                if self.sharedLibrary {
                    // This also runs on resign-active. Encode the library in the
                    // same utility task that owns the immutable server response.
                    text = try await Task.detached(priority: .utility) {
                        let backup = try await NativeServerApp.request("GET", "/api/backup/playlists?library=1")
                        return String(decoding: try JSONSerialization.data(withJSONObject: backup), as: UTF8.self)
                    }.value
                } else {
                    guard let snapshot = try await self.call("backup", timeout: 15) as? String else { throw CocoaError(.fileReadCorruptFile) }
                    text = snapshot
                }
                try await Task.detached(priority: .utility) {
                    _ = try NativeBackupStore.save(text)
                    #if MORA_ICLOUD
                    _ = try NativeBackupStore.save(text, folder: NativeBackupStore.cloudFolder())
                    #endif
                }.value
                self.backupRevision = revision
                return true
            } catch { self.show("Бэкап: \(error.localizedDescription)"); return false }
        }
    }

    private func offerBackupRestore() {
        guard library.isEmpty, !checkingRestore, !UserDefaults.standard.bool(forKey: "mora.backup.offered") else { return }
        checkingRestore = true
        Task { @MainActor in
            defer { self.checkingRestore = false }
            let available = await Task.detached(priority: .utility) {
                (try? NativeBackupStore.files().isEmpty) == false
            }.value
            guard available else { return }
            for _ in 0..<80 {
                if !NativeDeepLink.splashVisible { break }
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            }
            // A library import or another scene can finish during the splash.
            guard !NativeDeepLink.splashVisible, self.library.isEmpty,
                  !UserDefaults.standard.bool(forKey: "mora.backup.offered"),
                  let presenter = self.presenter, presenter.presentedViewController == nil else { return }
            let alert = UIAlertController(title: "Восстановить медиатеку?", message: "Найдены резервные копии настроек, плейлистов, лайков и истории.", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Выбрать копию", style: .default) { _ in self.go("/backups") })
            alert.addAction(UIAlertAction(title: "Позже", style: .cancel))
            UserDefaults.standard.set(true, forKey: "mora.backup.offered")
            presenter.present(alert, animated: true)
        }
    }

    private func scheduleStation(_ value: [String: Any]) {
        guard let raw = value["station"] as? [String: Any], let data = try? JSONSerialization.data(withJSONObject: raw),
              let incoming = try? JSONDecoder().decode(NativeStationPayload.self, from: data) else { return }
        let tracks = incoming.tracks.map { row -> NativeStationSnapshot.Track in
            var track = row
            track.localFile = NativeStationFiles.name(track.trackId)
            return track
        }
        var next = NativeStationSnapshot(context: incoming.context, source: incoming.source, index: incoming.index,
            position: incoming.position, settings: incoming.settings, tracks: tracks)
        next.contextId = incoming.contextId
        guard (try? next.validate()) != nil else { return }
        station = next
        guard stationWrite == nil else { return } // Throttle continuous position ticks rather than postponing forever.
        let task = DispatchWorkItem { [weak self] in
            guard let self, let snapshot = self.station else { return }
            self.stationWrite = nil
            self.stationIO.async {
                do { try NativeStationFiles.save(snapshot) }
                catch { NSLog("MORA station autosave failed: %@", error.localizedDescription) } // a background autosave must not toast every 1.5 s
            }
        }
        stationWrite = task
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: task)
    }

    @Published var searchQuery = ""
    @Published var searchSource = "all"
    @Published var searchScope = "all"
    @Published var waveSource: NativeWaveSource?
    @Published var waveSettingsOpen = false
    @Published private(set) var homeBasis: NativeQueueController.WaveBasis?
    @Published private(set) var homeFilters = NativeWaveState.Filters()
    @Published private(set) var waveResetBusy = false
    @Published private(set) var canUndoWave = false
    private var undoWaveTask: Task<Void, Never>?
    private var priorWave: (source: String, request: Int, basis: NativeQueueController.WaveBasis?, filters: NativeWaveState.Filters?, resetBasis: Bool)?
    private var filterRead = 0
    /// «Добавить в плейлист» from a track menu or a selection: the sheet picks a playlist for these tracks.
    @Published var playlistTarget: [NativeTrack] = []
    /// No usable network path: online searches and streams fail, downloads still play.
    @Published private(set) var offline = false
    private let network = NWPathMonitor()
    #if DEBUG
    // A simulator fixture has no credentials. Keep the override in memory and
    // scoped to the catalog test, independently of native account polling.
    fileprivate var catalogFixtureLinked = false
    #if targetEnvironment(simulator)
    fileprivate func setNetworkFixture(_ value: Bool) { offline = value }
    #endif
    #endif
    private var nativeYandexLinked: Bool?
    private var nativeYandexLinkChecked = false
    private var yandexLinkChecking = false
    private var yandexLinkVersion = 0
    @MainActor var nativeContentVisible: Bool { shown && !ui.overlay && screen != .web && !NativeDeepLink.splashVisible }
    var screen: NativeScreen { NativeRoute.screen(path) }
    var tab: NativeTab { NativeRoute.tab(path) }
    var liked: [NativeTrack] { cachedLiked }

    private func rebuildLibraryCaches() {
        cachedLiked = NativeTrack.favorites(library)
        offlineTrackCount = library.filter(\.offline).count
        recentlyPlayedTracks = Array(
            library
                .filter { $0.lastPlayedAt > 0 && $0.ok }
                .sorted { $0.lastPlayedAt == $1.lastPlayedAt ? $0.id < $1.id : $0.lastPlayedAt > $1.lastPlayedAt }
                .prefix(24)
        )
        recentLibraryTracks = NativeTrack.recentlyAdded(library)
        likedArtists = Array(Set(cachedLiked.map { NativeArtistStation.primaryArtist($0.artist).lowercased() }.filter { !$0.isEmpty }))
        var artistSet = Set<String>()
        var albumSet = Set<String>()
        var seen = Set<String>()
        var artists: [(name: String, cover: String?)] = []
        for track in library {
            let trimmed = track.artist.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { artistSet.insert(trimmed.lowercased()) }
            let alb = track.album.trimmingCharacters(in: .whitespacesAndNewlines)
            if !alb.isEmpty { albumSet.insert(alb.lowercased()) }
        }
        artistCount = artistSet.count
        albumCount = albumSet.count
        for track in cachedLiked + library {
            let trimmed = NativeArtistStation.primaryArtist(track.artist)
            guard !trimmed.isEmpty, seen.insert(trimmed.lowercased()).inserted else { continue }
            artists.append((trimmed, track.cover))
            if artists.count >= 10 { break }
        }
        favoriteArtists = artists
        var paths: [String: String] = [:]
        for track in library where !track.catalogArtists.isEmpty {
            let feed: MoraFeed = track.provider == "yandex" ? .yandex : track.provider == "soundcloud" ? .soundcloud : .duo
            for link in track.catalogArtists {
                let key = profileKey(link.title, feed: feed)
                if let path = paths[key], path != link.path { paths[key] = "" }
                else { paths[key] = link.path }
            }
        }
        libraryArtistPaths = paths
        artistStations = NativeArtistStation.build(Array(byId.values))
        var coversMap: [String: [String]] = [:]
        for p in playlists {
            var seenCovers = Set<String>()
            var urls: [String] = []
            for entry in librarySnapshot?.entries[p.id] ?? [] {
                guard let cover = byId[entry.trackId]?.cover, !cover.isEmpty, seenCovers.insert(cover).inserted else { continue }
                urls.append(cover)
                if urls.count >= 4 { break }
            }
            if urls.isEmpty, let cover = p.cover, !cover.isEmpty { urls = [cover] }
            coversMap[p.id] = urls
        }
        playlistCoversById = coversMap
        prefetchArtistPhotosIfNeeded()
    }

    var discoveryFeed: MoraFeed {
        MoraFeed.resolve(UserDefaults.standard.string(forKey: "mora.discovery.source") ?? "duo", linked: ui.wave.yandex)
    }

    private func profileKey(_ name: String, feed: MoraFeed) -> String {
        feed.rawValue + ":" + MoraArtistProfile.key(name)
    }

    func portrait(_ name: String, feed: MoraFeed? = nil) -> String? {
        profiles[profileKey(name, feed: feed ?? discoveryFeed)]?.portrait
    }

    func rememberPortrait(_ url: String, name: String, feed: MoraFeed, path: String) {
        guard !url.isEmpty, let id = path.split(separator: "/").last,
              MoraFeed.artistPath(["artistId": String(id)], catalog: feed.catalogs[0]) == path else { return }
        let key = profileKey(name, feed: feed)
        if let known = libraryArtistPaths[key], known != path { return }
        if let existing = profiles[key], existing.path != path || existing.portrait == url { return }
        if profiles.count >= 72, let victim = profiles.keys.first { profiles[victim] = nil }
        profiles[key] = MoraArtistProfile(path: path, portrait: url)
        artistMisses[key] = nil
    }

    func prefetchArtistPhotosIfNeeded() {
        artistPrefetch?.cancel()
        guard !offline else { return }
        let feed = discoveryFeed
        let names = artistStations.prefix(8).map(\.artist) + favoriteArtists.prefix(10).map(\.name)
        artistPrefetch = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(320))
            var seen = Set<String>()
            let unique = names.filter { seen.insert(MoraArtistProfile.key($0)).inserted }
            // Limit parallel lookups and avoid blocking the whole arc on one slow catalog call.
            await withTaskGroup(of: Void.self) { group in
                for (index, name) in unique.enumerated() {
                    if index >= 3 { await group.next() }
                    guard !Task.isCancelled else { break }
                    group.addTask { @MainActor [weak self] in
                        guard let self, !Task.isCancelled, self.discoveryFeed == feed, !self.offline else { return }
                        _ = await self.profile(name, feed: feed)
                    }
                }
            }
        }
    }

    @MainActor private func profile(_ name: String, feed: MoraFeed) async -> MoraArtistProfile? {
        let key = profileKey(name, feed: feed)
        let known = libraryArtistPaths[key].flatMap { $0.isEmpty ? nil : $0 }
        if let hit = profiles[key], hit.portrait != nil, known == nil || hit.path == known { return hit }
        if let running = artistRequests[key] { return await running.value }
        if let date = artistMisses[key], Date().timeIntervalSince(date) < 60 { return profiles[key] }
        let request = Task<MoraArtistProfile?, Never> { @MainActor [weak self] in
            guard let self, !self.offline else { return nil }
            do {
                switch feed {
                case .yandex:
                    guard self.ui.wave.yandex, let client = self.catalog.yandex else { return nil }
                    if let known, let id = known.split(separator: "/").last {
                        let photos = await client.artistPhotos(ids: [String(id)])
                        if let url = photos[String(id)] { return MoraArtistProfile(path: known, portrait: url) }
                    }
                    let data = try await client.search(name, page: 0, type: "artist")
                    guard let match = MoraArtistProfile.match(name, feed: feed, rows: data["artists"] as? [[String: Any]] ?? []),
                          known == nil || known == match.path else { return nil }
                    if match.portrait == nil, let id = match.path.split(separator: "/").last {
                        let photos = await client.artistPhotos(ids: [String(id)])
                        if let url = photos[String(id)] { return MoraArtistProfile(path: match.path, portrait: url) }
                    }
                    return match
                case .duo, .soundcloud:
                    let rows: [[String: Any]]
                    if known != nil { rows = [] }
                    else if feed == .soundcloud {
                        guard let client = self.catalog.soundcloud else { return nil }
                        rows = try await client.search(name)
                    } else {
                        guard let client = self.catalog.publicCatalog else { return nil }
                        rows = try await client.search(name, kind: "song")
                    }
                    guard let match = known.map({ MoraArtistProfile(path: $0, portrait: nil) }) ?? MoraArtistProfile.match(name, feed: feed, rows: rows),
                          let id = match.path.split(separator: "/").last else { return nil }
                    let page: [String: Any]
                    if feed == .soundcloud, let client = self.catalog.soundcloud {
                        page = try await client.artist(String(id))
                    } else if feed == .duo, let client = self.catalog.publicCatalog {
                        page = try await client.artist(String(id))
                    } else { return nil }
                    guard let title = page["title"] as? String,
                          MoraArtistProfile.key(title) == MoraArtistProfile.key(name) else { return nil }
                    return MoraArtistProfile(path: match.path, portrait: page["coverUrl"] as? String)
                }
            } catch { return nil }
        }
        artistRequests[key] = request
        let result = await request.value
        artistRequests[key] = nil
        // A page opened during prefetch can already have supplied the canonical portrait.
        if let hit = profiles[key], hit.portrait != nil, known == nil || hit.path == known { return hit }
        if let result {
            if profiles.count >= 72, let victim = profiles.keys.first { profiles[victim] = nil }
            profiles[key] = result
        }
        if result?.portrait == nil {
            if artistMisses.count >= 72 { artistMisses.removeAll() }
            artistMisses[key] = Date()
        }
        return result
    }

    func openArtist(_ name: String, feed: MoraFeed? = nil) {
        let selected = feed ?? discoveryFeed
        let initial = discoveryFeed
        let encoded = Self.catalogPathComponent(name)
        artistNavigation?.cancel()
        if offline {
            go("/artist/" + encoded)
            return
        }
        let key = profileKey(name, feed: selected)
        if let route = libraryArtistPaths[key], !route.isEmpty {
            openCatalog(route, title: name, cover: profiles[key]?.path == route ? profiles[key]?.portrait : nil, isArtist: true)
            return
        }
        let origin = path
        artistNavigation = Task { @MainActor [weak self] in
            guard let self else { return }
            let result = await self.profile(name, feed: selected)
            guard !Task.isCancelled, self.path == origin, self.discoveryFeed == initial,
                  selected != .yandex || self.ui.wave.yandex else { return }
            if let result {
                self.openCatalog(result.path, title: name, cover: result.portrait, isArtist: true)
            } else {
                self.pickSearchSource(selected.rawValue)
                self.go("/search?q=\(encoded)&src=\(selected.rawValue)&type=artist")
            }
        }
    }

    func pickSearchSource(_ source: String) {
        userPickedSearchSource = true
        searchSource = source
    }

    private func syncDefaultSearchSource(yandexLinked: Bool) {
        if yandexLinked && !userPickedSearchSource && searchSource == "all" {
            searchSource = "yandex"
        } else if !yandexLinked && searchSource == "yandex" {
            searchSource = "all"
        }
    }

    func openCatalog(_ path: String, title: String, detail: String = "", cover: String? = nil, isArtist: Bool = false) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        catalogPreview = NativeCatalogPreview(path: path, title: title, detail: detail, cover: cover, isArtist: isArtist)
        go(path)
    }

    var sharedLibrary: Bool { NativeServerApp.booted && NativeServerApp.shared != nil }

    func refreshLibrary() {
        guard sharedLibrary, !libraryReading else { return }
        libraryReading = true
        readLibrary(force: false) { [weak self] _ in self?.libraryReading = false }
    }

    // Queue a fresh read behind any poll already in flight before showing the mutation's result.
    @MainActor func refreshLibraryAfterMutation() async throws {
        try await withCheckedThrowingContinuation { continuation in
            readLibrary(force: true) { continuation.resume(with: $0) }
        }
    }

    private func readLibrary(force: Bool, completion: @escaping (Result<Void, Error>) -> Void) {
        libraryIO.async { [weak self] in
            guard let self else { completion(.failure(CancellationError())); return }
            let result: Result<NativeLibraryStore.Snapshot?, Error> = Result {
                if self.libraryReader == nil { self.libraryReader = try NativeLibraryStore(path: NativeServerApp.root.appendingPathComponent("data/automix.sqlite").path) }
                return try self.libraryReader!.readIfChanged(force: force)
            }
            DispatchQueue.main.async {
                switch result {
                case .success(let snapshot):
                    self.libraryFailure = nil
                    guard let snapshot else { completion(.success(())); return }
                    self.librarySnapshot = snapshot
                    self.library = snapshot.library
                    self.savedIds = Set(snapshot.library.map(\.id))
                    self.byId = Dictionary(uniqueKeysWithValues: snapshot.tracks.map { ($0.id, $0) })
                    self.playlists = snapshot.playlists
                    self.applyPendingReactions()
                    self.rebuildLibraryCaches()
                    self.revision &+= 1
                    NativeSpotlight.update(self.library)
                    self.publishWidget()
                    if self.ui.now == nil && NativeQueueController.shared.entries.isEmpty && !NativeMixHost.shared.active {
                        Task { @MainActor in await NativeQueueController.shared.restoreSavedQueueIfNeeded() }
                    }
                    if self.ui.loaded { self.offerBackupRestore() }
                    completion(.success(()))
                case .failure(let error):
                    let message = error.localizedDescription
                    if self.libraryFailure != message { self.show("Медиатека: \(message)") }
                    self.libraryFailure = message
                    completion(.failure(error))
                }
            }
        }
    }

    func libraryPage(for overridePath: String? = nil) throws -> [String: Any]? {
        let targetPath = overridePath ?? path
        let parts = targetPath.split(separator: "/")
        let local = targetPath == "/history" || targetPath == "/library/playlists" || targetPath == "/library/albums" || targetPath == "/library/artists"
            || (parts.count == 2 && (parts[0] == "playlist" || parts[0] == "artist" || parts[0] == "track-edit"))
            || (parts.count == 3 && parts[0] == "album")
        guard sharedLibrary, local else { return nil }
        guard let snapshot = librarySnapshot else { throw NativeLibraryStore.Failure(message: libraryFailure ?? "Медиатека загружается") }
        let current = NativeLibraryStore.Snapshot(tracks: Array(byId.values), library: library, playlists: playlists, entries: snapshot.entries, history: snapshot.history)
        let id = parts.last.flatMap { String($0).removingPercentEncoding } ?? ""
        return try current.page(targetPath, sort: playlistSort[id] ?? "")
    }

    private func applyPendingReactions() {
        for (id, value) in reactions.pending where byId[id]?.reaction != value {
            byId[id]?.reaction = value
        }
        if let updated = NativeLibraryReactions.overlay(reactions.pending, on: library) { library = updated }
    }

    init() {
        nativeYandexLinked = UserDefaults.standard.object(forKey: Self.yandexLinkedKey) as? Bool
        ui.wave.yandex = nativeYandexLinked ?? false
        catalog.yandex = NativeYandexCatalog(credentialsLoader: {
            let res = try await NativeServerApp.request("GET", "/api/mobile/yandex-credentials")
            guard let token = res["token"] as? String, !token.isEmpty else {
                throw NativeYandexCatalog.Failure(statusCode: 409, message: "Подключите аккаунт Яндекс Музыки")
            }
            let apiBase = (res["apiBase"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "https://api.music.yandex.net"
            return (token, apiBase)
        })
        let nc = NotificationCenter.default
        nc.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.captureBackup()
            Task { @MainActor in NativeQueueController.shared.saveCurrentPosition() }
        }
        backupTimer = Timer.scheduledTimer(withTimeInterval: 600, repeats: true) { [weak self] _ in self?.captureBackup() }
        nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.stopPolling()
            Task { @MainActor in NativeQueueController.shared.saveCurrentPosition() }
        }
        nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in self?.startPolling(); self?.refreshYandexLink(); self?.flushReactions(); self?.sendNetwork() }
        nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.startPolling(); self?.flushReactions() }
        network.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async {
                let offline = path.status != .satisfied
                guard let self, offline != self.offline else { return }
                self.offline = offline
                if !self.offline {
                    self.catalog.resetNetworkBreakers()
                    self.onlineEpoch &+= 1
                    self.checkNewYandexLikes()
                    if self.ambientMissed { self.ambientKey = ""; self.updateAmbientColor() }
                    NotificationCenter.default.post(name: NativeCovers.retryNotification, object: nil)
                    self.flushReactions()
                    self.show("Сеть снова доступна")
                }
                self.sendNetwork()
                NativeQueueController.shared.handleNetworkChange(offline: offline)
            }
        }
        network.start(queue: DispatchQueue(label: "ru.mora.network"))
        Task { @MainActor in
            NativeQueueController.shared.onStateChange = { [weak self] in
                Task { @MainActor in self?.syncQueueControllerState() }
            }
        }
    }

    @MainActor private func syncQueueControllerState() {
        let qc = NativeQueueController.shared
        if homeBasis != qc.waveBasis { homeBasis = qc.waveBasis }
        let playing = qc.isWave && player.playing && qc.currentEntry?.entryId == player.entryId
        // The page's snapshot knows nothing about the Swift queue: only override what the controller owns.
        if !qc.entries.isEmpty, syncedQueueRevision != qc.entriesRevision {
            let mapped = qc.entries.map { NativeQueuedTrack(entryId: $0.entryId, trackId: $0.trackId) }
            if mapped != self.queue { self.queue = mapped }
            syncedQueueRevision = qc.entriesRevision
        }
        var nextUi = self.ui
        if !qc.entries.isEmpty || NativeMixHost.shared.active {
            nextUi.playback.shuffle = qc.shuffle
            nextUi.playback.repeatMode = qc.repeatMode
            nextUi.playback.automix = qc.automixEnabled
            nextUi.playback.canShuffle = qc.entries.count > 1
        }
        if sharedLibrary || qc.waveSource != nil || qc.waveLoading || qc.waveError != nil || nextUi.wave.loading {
            nextUi.wave.loading = qc.waveLoading
            nextUi.wave.error = qc.waveError
            nextUi.wave.active = qc.waveSource.flatMap(NativeWaveSource.init(rawValue:))
            nextUi.wave.playing = playing
        }
        if let cur = qc.currentEntry, let track = byId[cur.trackId] ?? qc.downloadedTrack(cur.trackId) {
            let pos = NativeMixHost.shared.active ? player.position : (qc.restoredPosition > 0 ? qc.restoredPosition : player.position)
            nextUi.now = NativeNow(id: track.id, title: track.title, artist: track.artist, label: qc.context.label,
                                   cover: track.cover, playing: player.playing, entryId: cur.entryId,
                                   position: pos, duration: track.duration)
        }
        if nextUi != self.ui { self.ui = nextUi }
        updateNowPlayingBadge()
        updateAmbientColor()
    }

    private func updateNowPlayingBadge() {
        let currentId: String? = miniTitle == nil ? nil : (nativePlaying ? player.trackId : ui.now?.id)
        let isPlaying = miniTitle != nil && miniPlaying
        if nowPlaying.trackId != currentId { nowPlaying.trackId = currentId }
        if nowPlaying.playing != isPlaying { nowPlaying.playing = isPlaying }
    }

    private func updateAmbientColor() {
        guard timer != nil else { return }
        // A supplied MPMediaItemArtwork is being resized. Wait for it instead
        // of fetching a second image or attributing the old color to the new ID.
        if nativePlaying, artworkTask != nil { return }
        let cover = nativePlaying ? artwork : nil
        let currentId = nativePlaying ? player.trackId : ui.now?.id
        let url = (!nativePlaying ? ui.now?.cover : nil) ?? currentId.flatMap { byId[$0]?.cover }
        guard miniTitle != nil, cover != nil || url?.isEmpty == false else {
            ambientTask?.cancel()
            ambientTask = nil
            ambientKey = ""
            ambientMissed = false
            if ambientColor != .moraMint { ambientColor = .moraMint }
            return
        }
        let key = cover.map { "img|\(ObjectIdentifier($0))" } ?? "url|\(url ?? "")"
        guard key != ambientKey else { return }
        ambientKey = key
        ambientMissed = false
        ambientTask?.cancel()
        ambientTask = Task.detached(priority: .utility) { [weak self] in
            guard !Task.isCancelled else { return }
            let image: UIImage?
            if let cover { image = cover }
            else if let url { image = await NativeCovers.image(url) }
            else { image = nil }
            guard !Task.isCancelled else { return }
            let color = image.map { NativeCovers.dominantColor(from: $0) } ?? .moraMint
            if let image { _ = NativeCoverPalette.colors(for: image) }
            await MainActor.run { [weak self] in
                guard !Task.isCancelled, let self, self.ambientKey == key else { return }
                self.ambientTask = nil
                self.ambientMissed = image == nil
                if let image { MoraThemeManager.shared.updateDynamic(from: image) }
                if self.ambientColor != color { self.ambientColor = color }
            }
        }
    }

    @MainActor func refreshWaveFilters() async {
        filterRead &+= 1
        let read = filterRead
        if let result = try? await NativeServerApp.request("GET", "/api/settings"),
           let value = result["wave"] as? [String: Any], read == filterRead {
            let filters = NativeWaveState.Filters(value)
            if homeFilters != filters { homeFilters = filters }
        }
    }

    @MainActor func waveSettingsDismissed(request: Int, retune: Bool = true) {
        let sources = wave.takeChanges()
        guard !sources.isEmpty else { return }
        let qc = NativeQueueController.shared
        if request == qc.waveRequestId {
            canUndoWave = false
            if retune, let source = qc.waveSource, sources.contains(source) {
                qc.retuneWave(source: source, basis: qc.waveBasis)
            }
        }
        Task { await refreshWaveFilters() }
    }

    @MainActor func resetWave(_ source: String, basis: Bool, filters: Bool, undo: Bool = false) {
        let qc = NativeQueueController.shared
        guard !waveResetBusy, !qc.waveLoading else { return }
        let old = priorWave
        if undo && (old?.request != qc.waveRequestId || old?.source != source) {
            canUndoWave = false
            return
        }
        let resetBasis = undo ? old?.resetBasis == true : basis
        let resetFilters = undo ? old?.filters != nil : filters
        let initialBasis = qc.waveSource == source ? qc.waveBasis : nil
        let request = qc.waveRequestId
        let account = catalog.yandexGeneration
        waveResetBusy = true
        Task { @MainActor in
            defer { waveResetBusy = false }
            do {
                var previous: NativeWaveState.Filters?
                if resetFilters {
                    await refreshWaveFilters()
                    guard qc.waveRequestId == request, source != "yandex" || catalog.yandexGeneration == account else { return }
                    previous = homeFilters
                    let target: NativeWaveState.Filters = undo ? (old?.filters ?? .init()) : .init()
                    let patch = target.patch(yandex: source == "yandex")
                    let raw = try await NativeServerApp.request("PUT", "/api/settings", body: ["wave": patch])
                    guard source != "yandex" || catalog.yandexGeneration == account else { return }
                    filterRead &+= 1
                    if let updated = raw["wave"] as? [String: Any] { homeFilters = .init(updated) }
                    else { await refreshWaveFilters() }
                }
                guard qc.waveRequestId == request else { return }
                let nextBasis = resetBasis ? (undo ? old?.basis : nil) : initialBasis
                qc.retuneWave(source: source, basis: nextBasis)
                if waveSettingsOpen {
                    _ = wave.consumeChange()
                    waveSettingsOpen = false
                }
                undoWaveTask?.cancel()
                canUndoWave = !undo
                priorWave = undo ? nil : (source, qc.waveRequestId, initialBasis, previous, resetBasis)
                if !undo {
                    undoWaveTask = Task { @MainActor in
                        do { try await Task.sleep(for: .seconds(5)) } catch { return }
                        canUndoWave = false
                        priorWave = nil
                    }
                }
            } catch { show("Не удалось сбросить настройки волны") }
        }
    }

    @MainActor func undoWaveReset() {
        if let source = priorWave?.source { resetWave(source, basis: false, filters: false, undo: true) }
    }

    /// A snapshot from the page (main thread). Returns whether the shell is on screen.
    // Kept out of line: inlined into receive(), Swift 6.2's CopyPropagation pass crashes on these optional chains (Release).
    @inline(never) private static func trackChanged(_ old: NativeNow?, _ new: NativeNow?) -> Bool {
        old?.id != new?.id || old?.playing != new?.playing
    }

    /// A successful re-link can replace an account without toggling the
    /// "linked" bit. Background status polls should not invalidate warm pages.
    @MainActor func updateYandexConnection(_ linked: Bool, credentialsChanged: Bool = false) {
        #if DEBUG
        guard !catalogFixtureLinked else { return }
        #endif
        yandexLinkVersion &+= 1
        let changed = credentialsChanged || (nativeYandexLinked == true && !linked)
        let checkLikes = linked && (changed || !nativeYandexLinkChecked || nativeYandexLinked != true)
        nativeYandexLinkChecked = true
        if nativeYandexLinked != linked {
            nativeYandexLinked = linked
            UserDefaults.standard.set(linked, forKey: Self.yandexLinkedKey)
        }
        if changed || ui.wave.yandex != linked {
            likesCheck?.task.cancel()
            likesCheck = nil
            pendingYandexWarm?.cancel()
            pendingYandexWarm = nil
            if catalogPreview?.path.hasPrefix("/catalog/") == true { catalogPreview = nil }
            catalog.clearYandex()
            wave.accountChanged()
            if changed {
                NativeQueueController.shared.yandexAccountChanged(linked: linked)
            }
            ui.wave.yandex = linked
            syncDefaultSearchSource(yandexLinked: linked)
            if !linked && waveSource == .yandex { waveSource = nil }
            prefetchArtistPhotosIfNeeded()
        }
        if checkLikes { checkNewYandexLikes() }
    }

    private func refreshYandexLink() {
        guard sharedLibrary, !yandexLinkChecking else { return }
        yandexLinkChecking = true
        let version = yandexLinkVersion
        Task { @MainActor in
            defer { yandexLinkChecking = false }
            guard let result = try? await NativeServerApp.request("GET", "/api/mobile/yandex-link", timeout: 3),
                  version == yandexLinkVersion, let linked = result["linked"] as? Bool else { return }
            updateYandexConnection(linked)
        }
    }

    func localCatalogTrack(provider: String, externalId: String) -> (trackId: String, saved: Bool, reaction: Int)? {
        guard let trackId = librarySnapshot?.remoteIndex["\(provider):\(externalId)"],
              byId[trackId] != nil else { return nil }
        return (trackId, savedIds.contains(trackId), reaction(trackId))
    }

    private var pendingCatalogTrack: (provider: String, external: String, id: String)?

    func isCurrentCatalogRow(_ act: NativePageAct?) -> Bool {
        guard let track = act?.catalogTrack else { return false }
        if let local = track["libraryTrackId"] as? String, isCurrentTrack(local) { return true }
        let provider = (track["audioProvider"] as? String) ?? (track["provider"] as? String) ?? "yandex"
        guard let external = (track["externalId"] ?? track["id"]) as? String else { return false }
        if let local = localCatalogTrack(provider: provider, externalId: external) {
            return isCurrentTrack(local.trackId)
        }
        guard let pending = pendingCatalogTrack, pending.provider == provider, pending.external == external else { return false }
        return isCurrentTrack(pending.id)
    }

    @MainActor func registerOptimisticCatalogTrack(id: String, raw: [String: Any], provider: String) {
        if let external = (raw["externalId"] ?? raw["id"]) as? String {
            pendingCatalogTrack = (provider, external, id)
        }
        guard byId[id] == nil else { return }
        var dict: [String: Any] = [
            "id": id,
            "title": raw["title"] as? String ?? "",
            "artist": raw["artist"] as? String ?? "",
            "album": raw["album"] as? String ?? "",
            "duration": (raw["duration"] as? NSNumber)?.doubleValue ?? 0,
            "provider": provider,
            "sourceKind": "remote",
            "ok": raw["playable"] as? Bool != false,
        ]
        if let cover = (raw["coverUrl"] as? String) ?? (raw["cover"] as? String), !cover.isEmpty {
            dict["cover"] = cover
        }
        dict["catalogArtists"] = raw["artists"]
        if provider != "yandex", let artistId = (raw["artistId"] ?? raw["artist_id"]) as? String {
            dict["catalogArtists"] = [["id": artistId, "name": raw["artist"] as? String ?? ""]]
        }
        if let track = NativeTrack(dict) {
            byId[id] = track
        }
    }

    @MainActor func ensureCatalogTrack(_ track: [String: Any], provider: String, priority: Int = 0, awaitRefresh: Bool = true, batch: Bool = false) async throws -> String {
        let externalId = (track["externalId"] as? String) ?? (track["id"] as? String) ?? ""
        if let known = track["libraryTrackId"] as? String, !known.isEmpty, byId[known]?.ok == true { return known }
        if !externalId.isEmpty, let local = localCatalogTrack(provider: provider, externalId: externalId), byId[local.trackId]?.ok == true {
            return local.trackId
        }
        guard !externalId.isEmpty else { throw NativeLibraryActions.Failure(message: "Трек не найден") }
        let trackId: String
        if provider == "yandex" {
            var payload = track
            if payload["externalId"] == nil { payload["externalId"] = externalId }
            let res = try await NativeServerApp.request("POST", "/api/providers/yandex/import", body: ["track": payload], timeout: 60)
            guard let id = res["trackId"] as? String, !id.isEmpty else { throw NativeLibraryActions.Failure(message: "Не удалось загрузить трек") }
            trackId = id
        } else {
            let resolvedProvider = provider == "soundcloud" ? "soundcloud" : "youtube"
            let res = try await NativeServerApp.request("POST", "/api/public/prepare",
                                                        body: ["provider": resolvedProvider, "externalId": externalId, "priority": priority], timeout: 120)
            guard let id = res["trackId"] as? String, !id.isEmpty else { throw NativeLibraryActions.Failure(message: "Не удалось подготовить трек") }
            trackId = id
        }
        try Task.checkCancellation()
        if batch { return trackId }
        if awaitRefresh {
            try? await refreshLibraryAfterMutation()
        } else {
            registerOptimisticCatalogTrack(id: trackId, raw: track, provider: provider)
            refreshLibrary()
        }
        return trackId
    }

    @MainActor func playCatalogTracks(_ rawTracks: [[String: Any]], startIndex: Int, shuffle: Bool,
                                      context: NativeQueueController.Context) async throws {
        let selected = rawTracks.indices.contains(startIndex) ? rawTracks[startIndex] : nil
        let playable = rawTracks.filter { $0["playable"] as? Bool != false }
        guard !playable.isEmpty else { return }

        var ordered: [[String: Any]]
        if shuffle {
            var list = playable
            if let selected, selected["playable"] as? Bool != false,
               let selectedId = (selected["externalId"] as? String) ?? (selected["id"] as? String),
               !selectedId.isEmpty,
               let idx = list.firstIndex(where: { (($0["externalId"] as? String) ?? ($0["id"] as? String)) == selectedId }) {
                let first = list.remove(at: idx)
                list.shuffle()
                list.insert(first, at: 0)
            } else {
                list.shuffle()
            }
            ordered = list
        } else {
            let clamped = max(0, min(rawTracks.count - 1, startIndex))
            let tail = rawTracks[clamped...].filter { $0["playable"] as? Bool != false }
            ordered = tail.isEmpty ? playable : Array(tail)
        }

        try await NativeQueueController.shared.playCatalogQueue(ordered, defaultProvider: "yandex", context: context,
                                                                shuffle: shuffle, refresh: { try? await self.refreshLibraryAfterMutation() }) { row, provider, first in
            if first && provider == "yandex" { self.primeYandex([row], tapped: true) }
            return try await self.ensureCatalogTrack(row, provider: provider, priority: first ? 0 : 2, awaitRefresh: false, batch: !first)
        }
    }

    @MainActor func executeCatalogPageAction(_ name: String, _ args: [String: Any]) async throws -> Bool {
        guard sharedLibrary else { return false }
        if name == "catalogPlay" {
            let tracks = args["tracks"] as? [[String: Any]] ?? []
            let ctxRaw = args["context"] as? [String: Any] ?? [:]
            let type = ctxRaw["type"] as? String == "artist" ? "artist" : "album"
            let label = (ctxRaw["label"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "Каталог"
            let ctx = NativeQueueController.Context(type: type, id: ctxRaw["id"] as? String, label: label)
            let shuffle = args["shuffle"] as? Bool == true
            let index = shuffle ? -1 : ((args["index"] as? NSNumber)?.intValue ?? 0)
            try await playCatalogTracks(tracks, startIndex: index, shuffle: shuffle, context: ctx)
            return true
        }
        guard name == "catalogTrack", let track = args["track"] as? [String: Any] else { return false }
        let kind = args["kind"] as? String ?? ""
        let provider = (track["audioProvider"] as? String) ?? (track["provider"] as? String) ?? "yandex"
        let externalId = (track["externalId"] as? String) ?? (track["id"] as? String) ?? ""

        if kind == "album", let path = NativeCatalogState.albumPath(for: track, provider: provider) {
            go(path)
            return true
        }

        if (kind == "like" || kind == "dislike"), provider == "yandex",
           localCatalogTrack(provider: "yandex", externalId: externalId) == nil,
           !externalId.isEmpty {
            let currentReaction = (track["reaction"] as? NSNumber)?.intValue ?? 0
            let wanted = kind == "like" ? 1 : -1
            let next = currentReaction == wanted ? 0 : wanted
            if next == 1, NativeDownloadManager.shared.autoLiked {
                let id = try await ensureCatalogTrack(track, provider: provider)
                react(id: id, value: 1)
                catalog.setExternalReaction(provider: provider, externalId: externalId, value: 1)
                return true
            }
            let escaped = Self.catalogPathComponent(externalId)
            let res = try await NativeServerApp.request("POST", "/api/catalog/yandex/tracks/\(escaped)/reaction", body: ["value": next])
            let finalValue = (res["value"] as? NSNumber)?.intValue ?? next
            if let sync = res["sync"] as? [String: Any], let st = sync["status"] as? String, st == "error" || st == "pending" {
                show(sync["error"] as? String ?? "Реакция сохранена. Отправка в Яндекс продолжится автоматически.")
            }
            catalog.setExternalReaction(provider: "yandex", externalId: externalId, value: finalValue)
            return true
        }

        let trackId = try await ensureCatalogTrack(track, provider: provider, priority: kind == "download" ? 2 : 0)
        switch kind {
        case "next", "queue":
            try await NativeQueueController.shared.enqueue(trackIds: [trackId], next: kind == "next")
            show(kind == "next" ? "Сыграет следующим" : "Добавлено в очередь")
        case "like", "dislike":
            let wanted = kind == "like" ? 1 : -1
            let next = reaction(trackId) == wanted ? 0 : wanted
            react(id: trackId, value: next)
            catalog.invalidate()
        case "save":
            _ = try await NativeServerApp.request("POST", "/api/tracks/\(Self.catalogPathComponent(trackId))/save", body: ["saved": true])
            try? await refreshLibraryAfterMutation()
            catalog.invalidate()
            show("Сохранено в медиатеку")
        case "download":
            _ = try await NativeServerApp.request("POST", "/api/downloads", body: ["trackId": trackId])
            show("Добавлено в загрузки")
        case "versions":
            presentVersions(id: trackId)
        default:
            throw NativeLibraryActions.Failure(message: "Неизвестное действие каталога")
        }
        return true
    }

    @MainActor func executeCatalogSearchAction(kind: String, trackId externalId: String, sessionId: String,
                                               playlist: String? = nil) async throws -> (go: String?, versions: String?, updated: NativeSearchResults?) {
        guard let session = catalog.searchSession(sessionId),
              let index = session.items.firstIndex(where: { (($0["externalId"] as? String) ?? ($0["id"] as? String)) == externalId }) else {
            throw NativeLibraryActions.Failure(message: "Результаты устарели. Повторите поиск.")
        }
        let item = session.items[index]
        let ctxType = (session.context["type"] as? String) ?? "search"
        let ctxLabel = (session.context["label"] as? String) ?? "Поиск"
        let ctx = NativeQueueController.Context(type: ctxType, id: session.context["id"] as? String, label: ctxLabel)

        if kind == "artist" || kind == "album" {
            let artistId = (item["artists"] as? [[String: Any]])?.first?["id"] as? String ?? (item["artistId"] as? String)
            let albumId = item["albumId"] as? String
            if kind == "artist", let artistId, !artistId.isEmpty {
                return ("/catalog/artist/\(Self.catalogPathComponent(artistId))", nil, nil)
            }
            if kind == "album", let albumId, !albumId.isEmpty {
                return ("/catalog/album/\(Self.catalogPathComponent(albumId))", nil, nil)
            }
            let fallbackQuery = kind == "artist" ? (item["artist"] as? String ?? "") : (item["album"] as? String ?? "")
            return ("/search?q=\(Self.catalogPathComponent(fallbackQuery))&src=\(session.source)", nil, nil)
        }
        if kind == "play" {
            try await playCatalogTracks(session.items, startIndex: index, shuffle: false, context: ctx)
            return (nil, nil, nil)
        }
        if kind == "radio" {
            try await playSearchRadio(item, externalId: externalId, source: session.source, provider: "yandex")
            return (nil, nil, nil)
        }

        let local = localCatalogTrack(provider: "yandex", externalId: externalId)
        if (kind == "like" || kind == "dislike"), local == nil {
            let current = (item["reaction"] as? NSNumber)?.intValue ?? 0
            let wanted = kind == "like" ? 1 : -1
            let next = current == wanted ? 0 : wanted
            if next == 1, NativeDownloadManager.shared.autoLiked {
                let id = try await ensureCatalogTrack(item, provider: "yandex")
                react(id: id, value: 1)
                let updated = catalog.updateSearchSessionTrack(sessionId: sessionId, externalId: externalId, reaction: 1,
                    libraryTrackId: id, saved: true, lookup: { self.localCatalogTrack(provider: $0, externalId: $1) })
                return (nil, nil, updated.flatMap(NativeSearchResults.init))
            }
            let res = try await NativeServerApp.request("POST", "/api/catalog/yandex/tracks/\(Self.catalogPathComponent(externalId))/reaction", body: ["value": next])
            let finalValue = (res["value"] as? NSNumber)?.intValue ?? next
            if let sync = res["sync"] as? [String: Any], let st = sync["status"] as? String, st == "error" || st == "pending" {
                show(sync["error"] as? String ?? "Реакция сохранена. Отправка в Яндекс продолжится автоматически.")
            }
            let rawUpdated = catalog.updateSearchSessionTrack(sessionId: sessionId, externalId: externalId, reaction: finalValue,
                                                              lookup: { self.localCatalogTrack(provider: $0, externalId: $1) })
            return (nil, nil, rawUpdated.flatMap(NativeSearchResults.init))
        }

        let id = try await ensureCatalogTrack(item, provider: "yandex", priority: kind == "download" ? 2 : 0)
        switch kind {
        case "next", "queue":
            try await NativeQueueController.shared.enqueue(trackIds: [id], next: kind == "next")
            show(kind == "next" ? "Сыграет следующим" : "Добавлено в очередь")
            return (nil, nil, nil)
        case "versions":
            return (nil, id, nil)
        case "save":
            _ = try await NativeServerApp.request("POST", "/api/tracks/\(Self.catalogPathComponent(id))/save", body: ["saved": true])
            try? await refreshLibraryAfterMutation()
            catalog.invalidate()
            show("Трек сохранён в медиатеку")
            let rawUpdated = catalog.updateSearchSessionTrack(sessionId: sessionId, externalId: externalId, libraryTrackId: id, saved: true,
                                                              lookup: { self.localCatalogTrack(provider: $0, externalId: $1) })
            return (nil, nil, rawUpdated.flatMap(NativeSearchResults.init))
        case "download":
            _ = try await NativeServerApp.request("POST", "/api/downloads", body: ["trackId": id])
            show("Скачиваем — прогресс в «Загрузках»")
            return (nil, nil, nil)
        case "playlist":
            guard let playlist, playlists.contains(where: { $0.id == playlist }) else {
                throw NativeLibraryActions.Failure(message: "Плейлист не найден")
            }
            _ = try await NativeServerApp.request("POST", "/api/playlists/\(Self.catalogPathComponent(playlist))/tracks", body: ["trackIds": [id]])
            try? await refreshLibraryAfterMutation()
            show("Добавлено в плейлист")
            let rawUpdated = catalog.updateSearchSessionTrack(sessionId: sessionId, externalId: externalId, libraryTrackId: id, saved: true,
                                                              lookup: { self.localCatalogTrack(provider: $0, externalId: $1) })
            return (nil, nil, rawUpdated.flatMap(NativeSearchResults.init))
        case "like", "dislike":
            let wanted = kind == "like" ? 1 : -1
            let next = reaction(id) == wanted ? 0 : wanted
            react(id: id, value: next)
            catalog.invalidate()
            let rawUpdated = catalog.updateSearchSessionTrack(sessionId: sessionId, externalId: externalId, reaction: next, libraryTrackId: id,
                                                              lookup: { self.localCatalogTrack(provider: $0, externalId: $1) })
            return (nil, nil, rawUpdated.flatMap(NativeSearchResults.init))
        default:
            throw NativeLibraryActions.Failure(message: "Неизвестное действие")
        }
    }

    private static func catalogPathComponent(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")) ?? value
    }

    @MainActor func localTrackLinks(id: String) -> (album: String?, artists: [NativeCatalogLink])? {
        guard let track = byId[id] else { return nil }
        let source = track.artist.isEmpty ? "Неизвестный исполнитель" : track.artist
        let separated = source.replacingOccurrences(of: "\\s*[,;]\\s*|\\s+(?:feat\\.?|ft\\.?)\\s+", with: "\u{1}", options: .regularExpression)
        var seen = Set<String>(), names: [String] = []
        for name in separated.split(separator: "\u{1}").map({ $0.trimmingCharacters(in: .whitespaces) }) where !name.isEmpty {
            if seen.insert(name.lowercased()).inserted { names.append(name) }
        }
        if names.isEmpty { names = ["Неизвестный исполнитель"] }
        let artists = names.compactMap { name -> NativeCatalogLink? in
            let path = "/artist/\(Self.catalogPathComponent(name))"
            return NativeCatalogLink(["id": path, "title": name, "path": path])
        }
        let album: String?
        if !track.album.isEmpty {
            let credit = track.albumArtist.isEmpty ? (track.artist.isEmpty ? "—" : track.artist) : track.albumArtist
            album = "/album/\(Self.catalogPathComponent(credit))/\(Self.catalogPathComponent(track.album))"
        } else {
            album = nil
        }
        return (album, track.catalogArtists.isEmpty ? artists : track.catalogArtists)
    }

    func receive(_ value: [String: Any]) -> Bool {
        scheduleStation(value)
        if value["enable"] as? Bool == true { setShown(true, resync: false) }
        var libraryOrAccountChanged = false
        if sharedLibrary { refreshLibrary() }
        else { // Pre-migration OPFS fallback: there is no shared SQLite file yet.
            if let rows = value["library"] as? [[String: Any]] {
                let nextLib = rows.compactMap(NativeTrack.init)
                if nextLib != library {
                    library = nextLib
                    byId = Dictionary(library.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
                    applyPendingReactions()
                    rebuildLibraryCaches()
                    DispatchQueue.main.async { NativeSpotlight.update(self.library) }
                    libraryOrAccountChanged = true
                }
            }
            if let rows = value["playlists"] as? [[String: Any]] {
                let nextPl = rows.compactMap(NativePlaylist.init)
                if nextPl != playlists { playlists = nextPl; libraryOrAccountChanged = true }
            }
        }
        if let rows = value["queue"] as? [[String: Any]] {
            let nextQueue = rows.compactMap(NativeQueuedTrack.init)
            if nextQueue != queue { queue = nextQueue }
        }
        var next = NativeUiState(value)
        if sharedLibrary, let nativeYandexLinked { next.wave.yandex = nativeYandexLinked }
        #if DEBUG
        if catalogFixtureLinked { next.wave.yandex = true }
        #endif
        if next.loaded && !ui.loaded && (!sharedLibrary || librarySnapshot != nil) { offerBackupRestore() }
        let widgetChanged = value["library"] != nil || value["playlists"] != nil || Self.trackChanged(ui.now, next.now)
        if next.loaded && !ui.loaded && offline { sendNetwork() } // a page that (re)loaded without a network
        if next.toast != ui.toast, let toast = next.toast, screen != .web { show(toast.text) }
        if next.path != ui.path || next.searchQuery != ui.searchQuery || next.searchSource != ui.searchSource || next.searchScope != ui.searchScope {
            if let query = next.searchQuery { searchQuery = query }
            if let source = next.searchSource { searchSource = source }
            if let scope = next.searchScope { searchScope = scope }
        }
        if next.wave.yandex != ui.wave.yandex {
            catalog.clearYandex()
            wave.accountChanged()
            libraryOrAccountChanged = true
            prefetchArtistPhotosIfNeeded()
        }
        let uiChanged = next != ui
        if uiChanged { ui = next }
        syncDefaultSearchSource(yandexLinked: next.wave.yandex)
        // Stage 4: the Swift queue controller owns playback; the page's snapshot must not reset wave/queue state.
        if sharedLibrary { Task { @MainActor in self.syncQueueControllerState() } }
        else if uiChanged { updateNowPlayingBadge(); updateAmbientColor() }
        // A push sent before the page saw native's own navigation must not jump back.
        if let pending, pending.path != next.path, Date().timeIntervalSince(pending.at) < 2 {} else {
            pending = nil
            if path != next.path {
                syncStack(for: next.path)
                path = next.path
            }
        }
        flushReactions()
        if widgetChanged { publishWidget() }
        if libraryOrAccountChanged { revision &+= 1 }
        startPolling()
        return shown
    }

    func setShown(_ on: Bool, resync: Bool = true) {
        UserDefaults.standard.set(on, forKey: "mora.nativeShell")
        shown = on
        // The page shows or hides its own tab bar from the reply to its next push.
        if resync { run("resync") }
    }

    // MARK: page calls

    /// Runs `window.moraNativeUi(name, args)` in the page. Only works while WebContent runs, which is
    /// whenever the app is in the foreground; a timeout covers a page that is reloading.
    @MainActor func call(_ name: String, _ args: [String: Any] = [:], timeout: Double = 20) async throws -> Any? {
        guard let webView else { throw NativeShellError.page }
        return try await withCheckedThrowingContinuation { continuation in
            var done = false
            let finish: (Result<Any?, Error>) -> Void = { result in
                guard !done else { return }
                done = true
                continuation.resume(with: result.mapError(Self.pageFailure))
            }
            webView.callAsyncJavaScript("if (!window.moraNativeUi) throw new Error('page'); return await window.moraNativeUi(name, args)",
                                        arguments: ["name": name, "args": args], in: nil, in: .page) { result in
                finish(result.map { $0 is NSNull ? nil : $0 })
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { finish(.failure(NativeShellError.timeout)) }
        }
    }

    /// WebKit's own text for a JS exception is generic; the page's message names the actual problem.
    private struct PageFailure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }
    /// A page command cancelled by a newer one (fast skipping, another station) is not a failure to show.
    struct PageCancelled: LocalizedError { var errorDescription: String? { "Отменено" } }
    private static func pageFailure(_ error: Error) -> Error {
        if error is CancellationError { return PageCancelled() }
        let userInfo = (error as NSError).userInfo
        if let text = userInfo["WKJavaScriptExceptionMessage"] as? String, !text.isEmpty {
            if text.lowercased().contains("abort") { return PageCancelled() }
            return PageFailure(message: text == "page" ? "Интерфейс ещё загружается — попробуйте ещё раз" : text)
        }
        if (error as NSError).domain == "WKErrorDomain" { return PageFailure(message: "Интерфейс не ответил — попробуйте ещё раз") }
        return error
    }
    static func isCancelled(_ error: Error) -> Bool {
        if case NativeMediaHTTP.Failure.cancelled = error { return true }
        if case NativePCMDecoder.Failure.cancelled = error { return true }
        return error is PageCancelled || error is CancellationError
    }

    /// A command: its own errors reach the listener as the page's toasts.
    func run(_ name: String, _ args: [String: Any] = [:]) {
        if name == "versions", let id = args["id"] as? String { presentVersions(id: id); return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        Task { @MainActor in
            do {
                if try await executeLibraryAction(name, args) { return }
                if sharedLibrary, try await executeNativePlaybackCommand(name, args) { return }
                _ = try await call(name, args, timeout: 60)
            } catch {
                if Self.isCancelled(error) { return }
                var fields: [String: Any] = ["command": name]
                if case NativeMediaHTTP.Failure.transport(let code) = error { fields["transportCode"] = code }
                if case NativeMediaHTTP.Failure.http(let status) = error { fields["httpStatus"] = status }
                MoraPlaybackJournal.record("native.page.failure", fields)
                show(error.localizedDescription)
            }
        }
    }

    @MainActor func executeNativePlaybackCommand(_ name: String, _ args: [String: Any]) async throws -> Bool {
        let qc = NativeQueueController.shared
        switch name {
        case "wave":
            let source = args["source"] as? String ?? "own"
            if qc.waveSource == source, qc.waveBasis != nil, !qc.waveLoading, qc.waveError == nil {
                try await qc.command("toggle")
            } else {
                try await qc.startWave(source: source, offline: offline)
            }
            return true
        case "artistRadio":
            let artist = (args["artist"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !artist.isEmpty else { return true }
            let source = (args["source"] as? String) ?? (waveSource ?? ui.wave.preferred).rawValue
            try await qc.startArtistRadio(artist: artist, source: source, tracks: Array(byId.values))
            return true
        case "queue":
            let ids = (args["ids"] as? [String] ?? []).filter { !$0.isEmpty }
            guard !ids.isEmpty else { return true }
            try await qc.enqueue(trackIds: ids, next: args["next"] as? Bool == true)
            show(args["next"] as? Bool == true ? "Сыграет следующим" : "Добавлено в очередь")
            return true
        case "toggle":
            try await qc.command("toggle")
            return true
        case "next":
            if let ifId = args["ifTrackId"] as? String, !ifId.isEmpty {
                guard qc.isWave, qc.currentEntry?.trackId == ifId else { return true }
            }
            try await qc.command("nexttrack")
            return true
        case "playerCommand":
            let action = args["action"] as? String ?? ""
            try await qc.command(action, seekTime: (args["time"] as? NSNumber)?.doubleValue)
            return true
        case "queueEdit":
            let action = args["action"] as? String ?? ""
            let entry = args["entry"] as? String ?? ""
            try await qc.editQueue(action: action, entryId: entry, after: args["after"] as? String)
            return true
        case "open":
            guard args["to"] as? String == "album", let id = args["id"] as? String,
                  let album = localTrackLinks(id: id)?.album else { return false }
            go(album)
            return true
        case "playbackMode":
            let mode = args["mode"] as? String ?? ""
            try await qc.setMode(mode)
            return true
        default:
            return false
        }
    }

    func presentVersions(id: String, from parent: UIViewController? = nil) {
        Task { @MainActor in
            if sharedLibrary, let track = byId[id] {
                presentVersions(track, from: parent)
                return
            }
            do {
                guard let value = try await call("versionTarget", ["target": id]) as? [String: Any], let track = NativeTrack(value) else { throw NativeShellError.page }
                presentVersions(track, from: parent)
            } catch { show(error.localizedDescription) }
        }
    }

    private func presentVersions(_ track: NativeTrack, from parent: UIViewController? = nil) {
        Task { @MainActor in
            guard let parent = parent ?? presenter?.presentedViewController ?? presenter, parent.presentedViewController == nil, parent.viewIfLoaded?.window != nil else { return }
            let controller = UIHostingController(rootView: NativeVersionView(track: track, store: self))
            controller.modalPresentationStyle = .pageSheet
            controller.sheetPresentationController?.prefersGrabberVisible = true
            controller.overrideUserInterfaceStyle = MoraThemeStore.shared.theme == .light ? .light : .dark
            controller.view.backgroundColor = UIColor(Color.moraBackground)
            controller.view.tintColor = UIColor(Color.moraMint)
            parent.present(controller, animated: true)
        }
    }

    private func bridgeDestination(_ stack: [String], tab: NativeTab) -> String {
        guard let last = stack.last else { return NativeRoute.root(tab) }
        return MoraPreference.resolve(last) == nil ? last : "/settings"
    }

    func navigationBinding(for tab: NativeTab) -> Binding<[String]> {
        Binding(
            get: { self.tabPaths[tab] ?? [] },
            set: { newStack in
                guard self.tabPaths[tab] != newStack else { return }
                self.tabPaths[tab] = newStack
                guard self.activeTab == tab else { return }
                let next = self.bridgeDestination(newStack, tab: tab)
                if self.path != next {
                    self.catalogPreview = nil
                    self.path = next
                    self.pending = (next, Date())
                    self.run("go", ["path": next])
                }
            }
        )
    }

    private func syncStack(for next: String) {
        if next.isEmpty || next == "/" {
            activeTab = .home
            tabPaths[.home] = []
            return
        }
        if next == "/settings" {
            activeTab = .settings
            tabPaths[.settings] = []
            return
        }
        if next == "/library" {
            activeTab = .library
            tabPaths[.library] = []
            return
        }
        if next == "/search" || next == "/yandex" {
            activeTab = .search
            tabPaths[.search] = []
            return
        }
        guard NativeRoute.screen(next) != .web else { return }
        var stack = tabPaths[activeTab] ?? []
        if let existing = stack.lastIndex(of: next) {
            if existing != stack.count - 1 {
                stack = Array(stack.prefix(existing + 1))
                tabPaths[activeTab] = stack
            }
        } else {
            stack.append(next)
            if stack.count > 24 { stack.removeFirst() }
            tabPaths[activeTab] = stack
        }
    }

    func go(_ path: String) {
        artistNavigation?.cancel()
        presenter?.view.endEditing(true)
        if path == "/wave" { waveSettingsOpen = true; return }
        let url = URLComponents(string: path)
        if let query = url?.queryItems?.first(where: { $0.name == "q" })?.value { searchQuery = String(query.prefix(200)) }
        if path.hasPrefix("/yandex") { searchSource = "yandex" }
        else if let source = url?.queryItems?.first(where: { $0.name == "src" })?.value, ["all", "local", "duo", "ytmusic", "youtube", "soundcloud", "yandex"].contains(source) { searchSource = source }
        if let scope = url?.queryItems?.first(where: { $0.name == "type" })?.value, ["all", "track", "artist", "album", "playlist"].contains(scope) { searchScope = scope }
        let next = path.components(separatedBy: "?")[0]
        if next != catalogPreview?.path { catalogPreview = nil }
        if !next.isEmpty && next != self.path {
            if navHistory.last != self.path {
                navHistory.append(self.path)
                if navHistory.count > 64 { navHistory.removeFirst() }
            }
        }
        syncStack(for: next)
        self.path = next
        pending = (self.path, Date())
        run("go", ["path": path])
    }
    // A destination presented via a Boolean binding need not be in tabPaths.
    var homeRootPresented = false
    let homeScrollToTop = PassthroughSubject<Void, Never>()

    @MainActor func tapTab(_ tab: NativeTab) {
        guard homeRootPresented, NativeRoute.repeatsHome(tab, active: activeTab, path: path, homeStack: tabPaths[.home] ?? []) else {
            select(tab)
            return
        }
        // Deliver each tap directly to the current feed. Going through select(_:)
        // would republish navigation and send another go("/") to the web bridge.
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("homeRetap")
        #endif
        homeScrollToTop.send()
    }

    func select(_ tab: NativeTab) {
        UIAccessibility.post(notification: .screenChanged, argument: nil)
        catalogPreview = nil
        let resume = tab != activeTab && tab == .settings && tabPaths[tab]?.isEmpty == false
        activeTab = tab
        navHistory.removeAll()
        if resume {
            presenter?.view.endEditing(true)
            path = bridgeDestination(tabPaths[tab] ?? [], tab: tab)
            pending = (path, Date())
            run("go", ["path": path])
        } else {
            tabPaths[tab] = []
            go(NativeRoute.root(tab))
        }
    }

    @MainActor func playDownload(_ list: [NativeTrack], at index: Int) async throws {
        guard list.indices.contains(index), list[index].ok else { throw NativeShellError.page }
        guard sharedLibrary else {
            play(list, at: index, type: "library", label: "Загрузки", id: "downloads")
            return
        }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        try await NativeQueueController.shared.play(trackIds: list.map(\.id), at: index,
            context: .init(type: "library", id: "downloads", label: "Загрузки"))
    }

    func playRecentLibraryTrack(_ id: String) {
        // A context menu may have stayed open across an import or a deletion.
        let tracks = recentLibraryTracks
        guard let index = tracks.firstIndex(where: { $0.id == id }) else {
            show("Список недавно добавленных треков изменился.")
            return
        }
        guard tracks[index].ok else { show("Трек сейчас недоступен."); return }
        play(tracks, at: index, type: "library", label: "Медиатека")
    }

    func play(_ list: [NativeTrack], at index: Int, type: String, label: String, id: String? = nil) {
        guard list.indices.contains(index), list[index].ok else { return }
        if sharedLibrary {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            Task { @MainActor in
                do {
                    try await NativeQueueController.shared.play(
                        trackIds: list.map(\.id),
                        at: index,
                        context: .init(type: type, id: id, label: label)
                    )
                } catch {
                    if !Self.isCancelled(error) { show(error.localizedDescription) }
                }
            }
            return
        }
        var args: [String: Any] = ["ids": list.map(\.id), "index": index, "type": type, "label": label]
        if let id { args["id"] = id }
        run("play", args)
    }
    /// The page's history: native pages sit on top of the route they were opened from.
    func back() {
        catalogPreview = nil
        if var stack = tabPaths[activeTab], !stack.isEmpty {
            stack.removeLast()
            tabPaths[activeTab] = stack
            let previous = bridgeDestination(stack, tab: activeTab)
            if navHistory.last == self.path || !navHistory.isEmpty { navHistory.removeLast() }
            self.path = previous
            pending = (previous, Date())
            run("go", ["path": previous])
        } else if let previous = navHistory.popLast() {
            syncStack(for: previous)
            self.path = previous
            pending = (previous, Date())
            run("go", ["path": previous])
        } else {
            pending = nil
            run("back")
        }
    }
    func queue(_ track: NativeTrack, next: Bool) {
        if sharedLibrary {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            Task { @MainActor in
                do {
                    try await NativeQueueController.shared.enqueue(trackIds: [track.id], next: next)
                    show(next ? "Сыграет следующим" : "Добавлено в очередь")
                } catch {
                    show(error.localizedDescription)
                }
            }
            return
        }
        run("queue", ["ids": [track.id], "next": next])
    }
    func react(_ track: NativeTrack, _ value: Int) {
        react(id: track.id, value: value)
    }
    func reaction(_ id: String) -> Int { reactions.pending[id] ?? byId[id]?.reaction ?? 0 }
    func react(id: String, value: Int, queueEntry: NativeQueueController.Entry? = nil) {
        guard !id.isEmpty, id.utf8.count <= 512, [-1, 0, 1].contains(value) else { return }
        reactions.set(id, value)
        byId[id]?.reaction = value
        if let index = library.firstIndex(where: { $0.id == id }) { library[index].reaction = value }
        rebuildLibraryCaches()
        if sharedLibrary && value != 0 {
            Task { @MainActor in NativeQueueController.shared.sendYandexReactionFeedback(trackId: id, value: value, entry: queueEntry) }
        }
        flushReactions()
    }
    @MainActor func likeAll(_ ids: [String]) {
        let todo = NativeLibraryReactions.toLike(ids) { byId[$0] == nil ? nil : reaction($0) }
        let kept = Set(ids).filter { byId[$0] != nil && reaction($0) < 0 }.count
        if !todo.isEmpty {
            reactions.set(todo, 1)
            applyPendingReactions()
            rebuildLibraryCaches()
            if sharedLibrary { NativeQueueController.shared.sendYandexLikeFeedback(todo) }
            flushReactions()
        }
        let summary = todo.isEmpty ? "Новых лайков нет" : "В любимое добавлено: \(todo.count)"
        show(summary + (kept > 0 ? " · с дизлайком оставлено как есть: \(kept)" : ""))
    }
    private func flushReactions() {
        guard !sendingReactions, !offline, UIApplication.shared.applicationState == .active, sharedLibrary || webView != nil, !reactions.pending.isEmpty else { return }
        sendingReactions = true
        Task { @MainActor in
            defer { sendingReactions = false }
            do {
                try await NativeLibraryReactions.drain(next: {
                    self.reactions.pending.first.map { ($0.key, $0.value) }
                }, send: { id, value in
                    if self.sharedLibrary {
                        let result = try await NativeServerApp.request("POST", NativeLibraryReactions.path(id), body: ["value": value])
                        try NativeLibraryReactions.validate(result, value: value)
                        if value < 0, self.reaction(id) < 0, (self.player.trackId == id || self.ui.now?.id == id), (NativeQueueController.shared.isWave || self.ui.wave.active != nil) {
                            self.run("next", ["ifTrackId": id, "reason": "dislike"])
                        }
                    } else { _ = try await self.call("reactSaved", ["id": id, "value": value]) }
                }, acknowledge: { id, value in self.reactions.acknowledge(id, value) })
                if sharedLibrary { refreshLibrary() }
            } catch { show("Реакция сохранена на iPhone. Синхронизация повторится при открытии приложения.") }
        }
    }

    func show(_ text: String) {
        banner = text
        UIAccessibility.post(notification: .announcement, argument: text)
        bannerTask?.cancel()
        let task = DispatchWorkItem { [weak self] in self?.banner = nil }
        bannerTask = task
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.5, execute: task)
    }

    // MARK: album transitions

    @Published private(set) var albumTransitions = NativeAlbumTransitions()
    private var albumRead: UUID?

    @MainActor func beginAlbumRead() -> UUID? {
        guard albumTransitions.pending == nil else { return nil }
        let ticket = UUID()
        albumRead = ticket
        return ticket
    }

    @MainActor func applyAlbumRead(_ raw: [String: Any], ticket: UUID?) {
        guard let ticket, ticket == albumRead, !Task.isCancelled,
              let on = NativeAlbumTransitions.enabled(in: raw),
              albumTransitions.confirmed != on else { return }
        albumTransitions.load(on)
    }

    @MainActor func saveAlbumTransitions(_ on: Bool) {
        albumRead = nil
        guard albumTransitions.request(on) else { return }
        // Own the writer in the shell, not the album that happened to start it.
        Task { @MainActor in
            var changed = false
            defer { if changed { NativeQueueController.shared.refreshUpcomingTransitions() } }
            while let target = albumTransitions.pending {
                do {
                    let raw = try await NativeServerApp.request("PUT", "/api/settings", body: ["automix": ["respectAlbums": !target]])
                    guard NativeAlbumTransitions.enabled(in: raw) == target else {
                        throw NativeSettingsState.Failure(message: "Сервер не подтвердил выбор")
                    }
                    changed = true
                    if albumTransitions.finish(target, saved: true) { return }
                } catch {
                    if albumTransitions.finish(target, saved: false) {
                        show("Не удалось сохранить переходы: \(error.localizedDescription)")
                        return
                    }
                }
            }
        }
    }

    // MARK: mini player

    /// Native playback state, polled once a second while the app is in the foreground; the page's
    /// `now` stands in when the web engine plays.
    private var syncedSettingsOnce = false
    private var likesCheck: (id: UUID, task: Task<Void, Never>)?
    private func checkNewYandexLikes() {
        guard sharedLibrary, nativeYandexLinked == true, !offline, likesCheck == nil else { return }
        let account = catalog.yandexGeneration
        let id = UUID()
        let task = Task { @MainActor in
            defer { if likesCheck?.id == id { likesCheck = nil } }
            guard !Task.isCancelled, account == catalog.yandexGeneration,
                  let result = try? await NativeServerApp.request("POST", "/api/providers/yandex/likes/check", body: [:], timeout: 120),
                  !Task.isCancelled, account == catalog.yandexGeneration,
                  let ids = result["added"] as? [String], !ids.isEmpty else { return }
            try? await refreshLibraryAfterMutation()
            for id in ids {
                guard !Task.isCancelled, account == catalog.yandexGeneration, NativeDownloadManager.shared.autoLiked else { break }
                try? await NativeDownloadManager.shared.enqueue(trackId: id, album: byId[id]?.album ?? "")
            }
        }
        likesCheck = (id, task)
    }

    func startPolling() {
        guard timer == nil, UIApplication.shared.applicationState != .background else { return }
        if !syncedSettingsOnce && sharedLibrary {
            syncedSettingsOnce = true
            Task { @MainActor in
                let manager = NativeDownloadManager.shared
                let revision = manager.settingsRevision
                guard let raw = try? await NativeServerApp.request("GET", "/api/settings") else {
                    self.syncedSettingsOnce = false
                    return
                }
                MoraThemeManager.shared.applyServerAppearance(raw["ui"] as? [String: Any])
                if revision == manager.settingsRevision, let dl = raw["downloads"] as? [String: Any] {
                    manager.applySettings(dl)
                }
            }
        }
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.refreshPlayer()
            self.libraryPollTick &+= 1
            if self.libraryPollTick % 6 == 0 { self.refreshLibrary() }
            if self.libraryPollTick % 30 == 0 || !self.nativeYandexLinkChecked && self.libraryPollTick % 3 == 0 {
                self.refreshYandexLink()
            }
        }
        RunLoop.main.add(timer, forMode: .default)
        self.timer = timer
        refreshPlayer()
        updateAmbientColor()
        refreshLibrary()
        refreshYandexLink()
        if nativeYandexLinkChecked { checkNewYandexLikes() }
    }
    func stopPolling() {
        timer?.invalidate(); timer = nil
        if let task = artworkTask {
            task.cancel()
            artworkTask = nil
            artworkKey = nil
        }
        if ambientTask != nil || ambientMissed {
            ambientTask?.cancel()
            ambientTask = nil
            ambientKey = ""
        }
    }

    /// The polling reply and the Now Playing event must invalidate the same
    /// image, even when the new song has no artwork at all.
    private func updateMiniArtwork(_ next: NativePlayerState, item: MPMediaItemArtwork?) -> Bool {
        let key = NativeMiniArtworkKey(entry: next.entryId, track: next.trackId, item: item.map(ObjectIdentifier.init))
        guard artworkKey != key else { return false }
        artworkTask?.cancel()
        artworkTask = nil
        ambientTask?.cancel()
        ambientTask = nil
        ambientKey = ""
        if artwork != nil { artwork = nil }
        artworkKey = timer == nil ? nil : key
        guard timer != nil, let item else { return true }
        artworkTask = Task.detached(priority: .userInitiated) { [weak self] in
            guard !Task.isCancelled else { return }
            let rendered = item.image(at: CGSize(width: 120, height: 120))
            await MainActor.run { [weak self] in
                guard !Task.isCancelled, let self, self.artworkKey == key else { return }
                self.artworkTask = nil
                if let rendered { self.artwork = rendered }
                self.updateAmbientColor()
            }
        }
        return true
    }

    private func refreshPlayer() {
        guard let timer else { return }
        guard let host, host.active else {
            if player.active {
                player = NativePlayerState()
                _ = updateMiniArtwork(player, item: nil)
                playbackProgress.reset()
                updateNowPlayingBadge()
                updateAmbientColor()
            }
            return
        }
        host.playerState(includeQueue: false) { [weak self, weak timer] result in
            guard let self, let timer, self.timer === timer, case .success(let value) = result,
                  NativeMixTimeline.currentHostUpdate(value, latest: NativeMixHost.shared.snapshot) else { return }
            Task { @MainActor in NativeQueueController.shared.syncFromHost(value) }
            let next = NativePlayerState(value)
            let metaChanged = next.trackId != self.player.trackId || next.entryId != self.player.entryId || next.title != self.player.title || next.artist != self.player.artist || next.playing != self.player.playing || next.active != self.player.active
            self.playbackProgress.update(next)
            let artChanged = self.updateMiniArtwork(next, item: value["artwork"] as? MPMediaItemArtwork)
            if metaChanged {
                self.player = next
                self.updateNowPlayingBadge()
                self.publishWidget()
            }
            if metaChanged || artChanged { self.updateAmbientColor() }
        }
    }

    /// The page's offline wave (lib/offline-wave.ts) follows this monitor; sent again on return to the foreground,
    /// since a suspended page misses the call.
    private func sendNetwork() {
        let offline = self.offline
        Task { @MainActor in _ = try? await call("network", ["offline": offline], timeout: 10) }
    }

    @MainActor func nativePlaybackChanged(_ state: [String: Any], ended: Bool) {
        guard NativeMixTimeline.currentHostUpdate(state, latest: NativeMixHost.shared.snapshot) else { return }
        NativeQueueController.shared.syncFromHost(state)
        // The mini player and the lock-screen widget read `player`: keep them current in the foreground too.
        var next = NativePlayerState(state)
        if ended { next.playing = false }
        let artChanged = updateMiniArtwork(next, item: state["artwork"] as? MPMediaItemArtwork)
        let metaChanged = next.trackId != player.trackId || next.playing != player.playing || next.title != player.title
            || next.artist != player.artist || next.active != player.active || next.entryId != player.entryId
        playbackProgress.update(next)
        if metaChanged { player = next }
        if metaChanged || artChanged { updateAmbientColor() }
        guard metaChanged else { return }
        updateNowPlayingBadge()
        publishWidget()
        if sharedLibrary || next.trackId != ui.now?.id { syncQueueControllerState() }
    }

    /// Home-screen widgets: the playing (or last) track and the newest likes; redrawn only when they change.
    private var widget: NativeWidgetData?
    private func publishWidget() {
        let liked = self.liked
        let currentId = nativePlaying ? player.trackId : ui.now?.id
        var next = NativeWidgetData(playing: miniPlaying, liked: liked.prefix(6).map { .init(title: $0.title, artist: $0.artist) }, likedCount: liked.count)
        next.playlists = playlists.map { .init(id: $0.id, name: $0.name) }
        next.currentTrackLiked = currentId.map { reaction($0) > 0 }
        if let title = miniTitle, !title.isEmpty { next.now = .init(title: title, artist: miniArtist) } else { next.now = widget?.now }
        next.updatedAt = widget?.updatedAt
        guard next != widget else { return }
        next.updatedAt = .now
        widget = next
        next.save()
        WidgetCenter.shared.reloadAllTimelines()
    }

    var nativePlaying: Bool { host?.active == true && player.active }
    func isCurrentTrack(_ id: String) -> Bool { nativePlaying ? player.trackId == id : ui.now?.id == id }
    @Published var homeScrolled = false
    var compactDock: Bool { homeScrolled && screen == .home && miniTitle != nil }
    var miniTitle: String? { nativePlaying ? player.title : ui.now?.title }
    var miniArtist: String { nativePlaying ? player.artist : ui.now?.artist ?? "" }
    var miniPlaying: Bool { nativePlaying ? player.playing : ui.now?.playing == true }
    var miniCoverURL: String? {
        guard nativePlaying else { return ui.now?.cover }
        guard artwork == nil, artworkTask == nil else { return nil }
        return byId[player.trackId]?.cover
    }
    var miniProgress: Double {
        guard nativePlaying, player.duration > 0 else { return 0 }
        return min(1, max(0, player.position / player.duration))
    }

    func togglePlayback() {
        if MainActor.assumeIsolated({ StationSelection.shared.routeExternal("toggle", hostEntry: player.entryId) }) { return }
        if nativePlaying, let host {
            if host.snapshot["failed"] as? Bool == true { run("toggle"); return }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            let action = player.playing ? "pause" : "play"
            if action == "pause" { Task { @MainActor in NativeQueueController.shared.saveCurrentPosition() } }
            player.playing.toggle()
            host.command(action, source: "player") { [weak self] _ in self?.refreshPlayer() }
        } else { run("toggle") }
    }
    func next() {
        if MainActor.assumeIsolated({ StationSelection.shared.routeExternal("nexttrack", hostEntry: player.entryId) }) { return }
        if nativePlaying, let host {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            if MainActor.assumeIsolated({ NativeQueueController.shared.handlesNext }) { run("next") }
            else { host.command("nexttrack", source: "player") { [weak self] _ in self?.refreshPlayer() } }
        } else { run("next") }
    }
    func previous() {
        if MainActor.assumeIsolated({ StationSelection.shared.routeExternal("previoustrack", hostEntry: player.entryId) }) { return }
        if nativePlaying, !sharedLibrary, let host {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            host.command("previoustrack", source: "player") { [weak self] _ in self?.refreshPlayer() }
        } else { run("playerCommand", ["action": "previoustrack"]) }
    }
    func playlistCovers(for playlistId: String) -> [String] {
        playlistCoversById[playlistId] ?? []
    }
    var miniOpenFrame = CGRect.zero

    // Reverse a live collapse in place. Only a UIKit-owned dismissal needs
    // to defer a tap until it has detached the original player.
    @MainActor func openPlayerFromMini() {
        #if DEBUG && targetEnvironment(simulator)
        MoraTouchWindow.mark("miniOpen")
        #endif
        if let current = presenter?.presentedViewController as? NativePlayerHostingController {
            guard shown, miniTitle != nil, presenter?.viewIfLoaded?.window != nil,
                  UIApplication.shared.applicationState == .active else { return }
            if current.reverseCloseFromMini() { return }
        }
        guard let player = presenter?.presentedViewController as? NativePlayerHostingController,
              player.isBeingDismissed, let transition = player.transitionCoordinator else {
            openPlayer()
            return
        }
        let entry = self.player.entryId
        let previousTitle = miniTitle
        transition.animate(alongsideTransition: nil) { [weak self] context in
            guard !context.isCancelled else { return }
            DispatchQueue.main.async {
                guard let self, self.player.entryId == entry, self.miniTitle == previousTitle,
                      self.presenter?.viewIfLoaded?.window != nil, self.shown,
                      UIApplication.shared.applicationState == .active else { return }
                self.openPlayer()
            }
        }
    }

    /// A restored track opens natively before the audio engine starts.
    @MainActor func openPlayer() {
        guard miniTitle != nil, let host, let presenter, presenter.presentedViewController == nil, !sheetOpen else { return }
        sheetOpen = true
        NativePlayerSheet.present(host: host, from: presenter) { [weak self] action in
            self?.sheetOpen = false
            #if DEBUG && targetEnvironment(simulator)
            MainActor.assumeIsolated { MoraTouchWindow.mark("sheetCleared") }
            #endif
            if action == "more" { self?.run("player") }
        }
    }
}

/// Library covers come from the page (/api/... lives in its worker); remote ones over HTTPS.
enum NativeCovers {
    static let retryNotification = Notification.Name("ru.mora.coverRetry")
    private static let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 280
        c.totalCostLimit = 64 * 1024 * 1024
        return c
    }()
    private static let blurCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 40
        c.totalCostLimit = 32 * 1024 * 1024
        return c
    }()
    @MainActor private static let embeddedCache = NativeEmbeddedArtworkCache<UIImage>(cost: bitmapCost) { b64 in
        guard let cg = NativeArtworkImage.decode(b64) else { return nil }
        return UIImage(cgImage: cg)
    }
    private static let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    // Match the artwork API's 8 MiB budget at all three image entry points.
    private static let coverLimit = 8 * 1024 * 1024
    private static let transport = NativeBoundedHTTP(publicArtwork: true) { _, _ in URLError(.badServerResponse) }
    private static let session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.urlCache = URLCache(memoryCapacity: 40 * 1024 * 1024, diskCapacity: 150 * 1024 * 1024, diskPath: "mora-covers")
        cfg.requestCachePolicy = .returnCacheDataElseLoad
        cfg.httpMaximumConnectionsPerHost = 6
        cfg.timeoutIntervalForRequest = 12
        cfg.timeoutIntervalForResource = 25
        cfg.httpShouldSetCookies = false
        cfg.httpCookieStorage = nil
        cfg.urlCredentialStorage = nil
        return URLSession(configuration: cfg, delegate: transport, delegateQueue: nil)
    }()
    @MainActor private static let loading = NativeArtworkRequests<UIImage>()
    @MainActor private static let blurLoading = NativeArtworkRequests<UIImage>()

    private static func bitmapCost(_ image: UIImage) -> Int {
        Int(image.size.width * image.scale * image.size.height * image.scale * 4)
    }

    static func cached(_ url: String?) -> UIImage? {
        guard let url else { return nil }
        return cache.object(forKey: url as NSString)
    }

    static func cachedBlur(_ url: String?) -> UIImage? {
        guard let url else { return nil }
        return blurCache.object(forKey: url as NSString)
    }

    @MainActor static func cachedEmbedded(_ b64: String?) -> UIImage? {
        guard let b64 else { return nil }
        return embeddedCache.cached(b64)
    }

    private static func downsample(_ data: Data, maxPixelSize: CGFloat = 480) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else {
            return UIImage(data: data)
        }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary) else {
            return UIImage(data: data)
        }
        return UIImage(cgImage: cg)
    }

    /// Computes a saturated accent color on a 16x16 downsample off the main thread.
    static func dominantColor(from image: UIImage) -> Color {
        guard let cg = image.cgImage else { return .moraMint }
        let width = 16, height = 16
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        guard let ctx = CGContext(
            data: &pixels,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return .moraMint }
        ctx.interpolationQuality = .low
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))
        var sumR = 0.0, sumG = 0.0, sumB = 0.0, totalW = 0.0
        for i in stride(from: 0, to: pixels.count, by: 4) {
            let r = Double(pixels[i]) / 255.0
            let g = Double(pixels[i + 1]) / 255.0
            let b = Double(pixels[i + 2]) / 255.0
            let a = Double(pixels[i + 3]) / 255.0
            guard a > 0.25 else { continue }
            let hi = max(r, g, b), lo = min(r, g, b)
            let sat = hi > 0 ? (hi - lo) / hi : 0
            if hi < 0.08 || (lo > 0.92 && sat < 0.1) { continue }
            let weight = (0.3 + sat * 2.2) * (0.4 + hi * 0.6)
            sumR += r * weight
            sumG += g * weight
            sumB += b * weight
            totalW += weight
        }
        guard totalW > 0.01 else { return .moraMint }
        let avgR = sumR / totalW, avgG = sumG / totalW, avgB = sumB / totalW
        var hue: CGFloat = 0, saturation: CGFloat = 0, brightness: CGFloat = 0, alpha: CGFloat = 0
        UIColor(red: avgR, green: avgG, blue: avgB, alpha: 1).getHue(&hue, saturation: &saturation, brightness: &brightness, alpha: &alpha)
        let boostedSat = min(0.88, max(0.32, saturation * 1.15))
        let boostedBright = min(0.86, max(0.46, brightness * 1.1))
        return Color(hue: Double(hue), saturation: Double(boostedSat), brightness: Double(boostedBright))
    }

    @MainActor static func embeddedImage(_ b64: String) async -> UIImage? {
        await embeddedCache.image(b64)
    }

    /// The page loads /api covers; the player sheet uses this without the shell's environment.
    @MainActor static func image(_ url: String) async -> UIImage? {
        guard !Task.isCancelled else { return nil }
        if let image = cache.object(forKey: url as NSString) { return image }
        return await loading.load(url) {
            let isShared = NativeShellStore.shared?.sharedLibrary == true
            var data: Data?
            if url.hasPrefix("https://"), let remote = URL(string: url) {
                guard remote.user == nil, remote.password == nil, remote.host?.isEmpty == false,
                      let (status, bytes) = try? await transport.fetch(session.dataTask(with: remote), limit: coverLimit),
                      status == 200 else { return nil }
                data = bytes
            } else if url.hasPrefix("/api/") {
                if url.hasPrefix("/api/covers/"), isShared {
                    let fileName = String(url.dropFirst("/api/covers/".count))
                    if !fileName.contains("\n"), fileName.range(of: "^[a-f0-9]{40}\\.(jpg|png|webp)$", options: .regularExpression) != nil {
                        let coverURL = NativeServerApp.root.appendingPathComponent("data/covers/" + fileName)
                        data = await Task.detached(priority: .userInitiated) { () -> Data? in
                            guard let file = try? FileHandle(forReadingFrom: coverURL) else { return nil }
                            defer { try? file.close() }
                            return try? file.read(upToCount: coverLimit + 1)
                        }.value
                        if data?.isEmpty == true { data = nil }
                    }
                }
                if !Task.isCancelled, data == nil, let store = NativeShellStore.shared, let base64 = try? await store.call("cover", ["url": url]) as? String {
                    guard !Task.isCancelled, base64.utf8.count <= ((coverLimit + 2) / 3) * 4 else { return nil }
                    data = await Task.detached(priority: .userInitiated) { Data(base64Encoded: base64) }.value
                }
            }
            guard !Task.isCancelled, let rawData = data, !rawData.isEmpty, rawData.count <= coverLimit else { return nil }
            let image: UIImage? = await Task.detached(priority: .userInitiated) {
                downsample(rawData, maxPixelSize: 480)
            }.value
            guard !Task.isCancelled else { return nil }
            if let image { cache.setObject(image, forKey: url as NSString, cost: bitmapCost(image)) }
            return image
        }
    }

    @MainActor static func blurredImage(_ url: String, radius: CGFloat = 22) async -> UIImage? {
        guard !Task.isCancelled else { return nil }
        if let hit = blurCache.object(forKey: url as NSString) { return hit }
        return await blurLoading.load(url) {
            guard let base = await image(url), !Task.isCancelled, let cgInput = base.cgImage else { return nil }
            let blurred: UIImage? = await Task.detached(priority: .utility) {
                let ciInput = CIImage(cgImage: cgInput)
                let maxDim = max(ciInput.extent.width, ciInput.extent.height)
                let scale = maxDim > 120 ? 120.0 / maxDim : 1.0
                let scaled = scale < 1.0 ? ciInput.transformed(by: CGAffineTransform(scaleX: scale, y: scale)) : ciInput
                guard let filter = CIFilter(name: "CIGaussianBlur") else { return nil }
                filter.setValue(scaled.clampedToExtent(), forKey: kCIInputImageKey)
                filter.setValue(radius * scale * 1.4, forKey: kCIInputRadiusKey)
                guard let out = filter.outputImage,
                      let cgOut = ciContext.createCGImage(out, from: scaled.extent) else { return nil }
                return UIImage(cgImage: cgOut)
            }.value
            guard !Task.isCancelled else { return nil }
            if let blurred {
                blurCache.setObject(blurred, forKey: url as NSString, cost: bitmapCost(blurred))
            }
            return blurred
        }
    }
}

struct NativeCover: View {
    let url: String?
    var size: CGFloat = 48
    var radius: CGFloat = 8
    var image: UIImage? = nil
    var embedded: String? = nil
    var monogram: String? = nil
    var aspectSquare: Bool = false
    var topAligned: Bool = false
    // Keep the source and retry separate. Interpolating a base64 payload into
    // a task identifier would copy the whole string on every body evaluation.
    private enum Source: Equatable { case embedded(String), url(String) }
    private struct Request: Equatable { let source: Source?; let retry: Int }
    @State private var loaded: (key: Source, image: UIImage)?
    @State private var retryTick = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let source = embedded.map(Source.embedded) ?? url.map(Source.url)
        let cachedHit = image ?? NativeCovers.cachedEmbedded(embedded) ?? NativeCovers.cached(url)
        let shown = cachedHit ?? (loaded?.key == source ? loaded?.image : nil)
        let artwork = ZStack {
            if let shown {
                Image(uiImage: shown).resizable().scaledToFill()
                    .transition(.opacity)
            } else {
                LinearGradient(colors: [Color.moraMint.opacity(0.24), Color.moraSurface], startPoint: .topLeading, endPoint: .bottomTrailing)
                if let initial = monogram?.trimmingCharacters(in: .whitespacesAndNewlines).first {
                    Text(String(initial).uppercased())
                        .font(.system(size: aspectSquare ? 42 : max(14, size * 0.40), weight: .bold, design: .rounded))
                        .foregroundStyle(Color.moraMint.opacity(0.92))
                } else {
                    Image(systemName: "music.note")
                        .font(.system(size: aspectSquare ? 38 : size * 0.36))
                        .foregroundStyle(.white.opacity(0.42))
                }
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: shown != nil)
        Group {
            if aspectSquare {
                Color.clear.aspectRatio(1, contentMode: .fit)
                    .overlay { artwork }
            } else {
                artwork.frame(width: size, height: size, alignment: topAligned ? .top : .center)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
        .accessibilityHidden(true)
        .onReceive(NotificationCenter.default.publisher(for: NativeCovers.retryNotification)) { _ in
            if image == nil && url != nil && shown == nil {
                retryTick &+= 1
            }
        }
        .task(id: Request(source: source, retry: retryTick)) {
            guard image == nil else { return }
            guard let key = source else { loaded = nil; return }
            let result: UIImage?
            switch key {
            case .embedded(let payload): result = await NativeCovers.embeddedImage(payload)
            case .url(let path): result = await NativeCovers.image(path)
            }
            guard !Task.isCancelled else { return }
            loaded = result.map { (key, $0) }
        }
    }
}

struct NativeCollageCover: View {
    let urls: [String]
    var size: CGFloat = 48
    var radius: CGFloat = 8
    var monogram: String? = nil
    var aspectSquare: Bool = false

    var body: some View {
        if urls.count >= 4 {
            let tile = max(1, (size - 1.5) / 2)
            let grid = VStack(spacing: 1.5) {
                HStack(spacing: 1.5) {
                    tileCover(urls[0], tile: tile)
                    tileCover(urls[1], tile: tile)
                }
                HStack(spacing: 1.5) {
                    tileCover(urls[2], tile: tile)
                    tileCover(urls[3], tile: tile)
                }
            }
            .background(Color.moraBackground)
            Group {
                if aspectSquare {
                    Color.clear.aspectRatio(1, contentMode: .fit)
                        .overlay { grid }
                } else {
                    grid.frame(width: size, height: size)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .accessibilityHidden(true)
        } else {
            NativeCover(url: urls.first, size: size, radius: radius, monogram: monogram, aspectSquare: aspectSquare)
        }
    }

    @ViewBuilder private func tileCover(_ url: String, tile: CGFloat) -> some View {
        if aspectSquare {
            NativeCover(url: url, radius: 0, aspectSquare: true)
        } else {
            NativeCover(url: url, size: tile, radius: 0)
        }
    }
}

extension View {
    /// iOS 26 Liquid Glass; a material with a hairline before it.
    @ViewBuilder func moraGlass<S: Shape>(_ shape: S, interactive: Bool = true) -> some View {
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular.tint(Color.moraBackground.opacity(0.35)).interactive(interactive), in: shape)
        } else {
            self.background(.ultraThinMaterial, in: shape).overlay(shape.stroke(Color.moraBorder))
        }
    }
}

/// The native screens; `.web` shows nothing (the layer is hidden and the page shows through).
struct NativeShellContent: View {
    @ObservedObject var store: NativeShellStore
    @ObservedObject private var themeManager = MoraThemeManager.shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let scheme: ColorScheme = themeManager.theme == .light ? .light : .dark
        VStack(spacing: 0) {
            if store.offline {
                Text("Не в сети")
                    .font(.footnote.weight(.medium)).foregroundStyle(Color.moraGold)
                    .frame(maxWidth: .infinity).padding(.vertical, 6)
                    .background(Color.moraGold.opacity(0.12))
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
            screen
                .overlay(alignment: .top) {
                    if let text = store.banner {
                        Text(text).font(.subheadline.weight(.medium)).multilineTextAlignment(.center)
                            .padding(.horizontal, 16).padding(.vertical, 10)
                            .moraGlass(Capsule())
                            .padding(.horizontal, 20).padding(.top, 12)
                            .transition(.move(edge: .top).combined(with: .opacity))
                            .allowsHitTesting(false)
                            .accessibilityHidden(true) // announced when it appears
                    }
                }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.22), value: store.offline)
        .background(Color.moraBackground.ignoresSafeArea())
        .sheet(isPresented: Binding(get: { !store.playlistTarget.isEmpty }, set: { if !$0 { store.playlistTarget = [] } })) {
            NativePlaylistPicker(tracks: store.playlistTarget)
                .environmentObject(store)
                .presentationBackground(Color.moraBackground)
                .tint(.moraMint)
                .preferredColorScheme(scheme)
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: store.banner)
        .transaction { if reduceMotion { $0.animation = nil; $0.disablesAnimations = true } }
        .foregroundStyle(Color.moraTextPrimary)
        .tint(.moraMint)
        .preferredColorScheme(scheme)
        .environmentObject(store)
        .sheet(isPresented: $store.waveSettingsOpen) {
            MoraGlowWaveSheet()
                .environmentObject(store)
                .presentationDragIndicator(.visible)
                .presentationBackground(Color.black)
                .presentationCornerRadius(34)
                .preferredColorScheme(.dark)
        }
    }
    @ViewBuilder private var screen: some View {
        if store.screen == .web {
            Color.clear
        } else {
            ZStack {
                ForEach(NativeTab.allCases, id: \.self) { tab in
                    let active = store.activeTab == tab
                    NavigationStack(path: store.navigationBinding(for: tab)) {
                        tabRootView(for: tab)
                            .navigationDestination(for: String.self) { destination in
                                if let section = MoraPreference.resolve(destination) {
                                    NativeSettingsView(section: section)
                                } else {
                                    destinationView(for: destination)
                                }
                            }
                    }
                    .environment(\.moraTrackIndicatorActive, active && !store.sheetOpen)
                    .opacity(active ? 1 : 0)
                    .offset(y: active || reduceMotion ? 0 : 6)
                    .animation(reduceMotion ? nil : (active ? .smooth(duration: 0.26).delay(0.085) : .easeOut(duration: 0.095)), value: active)
                    .allowsHitTesting(active)
                    .accessibilityHidden(!active)
                    .zIndex(active ? 1 : 0)
                }
            }
        }
    }
    @ViewBuilder private func tabRootView(for tab: NativeTab) -> some View {
        switch tab {
        case .home: NativeHomeView()
        case .library: NativeLibraryView()
        case .search: NativeSearchView()
        case .settings:
            if store.sharedLibrary { MoraSettingsHome() }
            else if store.activeTab == .settings { NativePageView(routePath: "/settings") }
        }
    }
    @ViewBuilder private func destinationView(for route: String) -> some View {
        switch NativeRoute.screen(route) {
        case .home: NativeHomeView()
        case .more: NativeMoreView()
        case .liked: NativeTrackListView(title: "Любимое", type: "liked", tracks: store.liked)
        case .library:
            if route == "/library" { NativeLibraryView() }
            else { NativeTrackListView(title: "Песни", type: "library", tracks: store.library) }
        case .search: NativeSearchView()
        case .page:
            if store.sharedLibrary && NativeShellStore.ownScreens.contains(route) {
                switch route {
                case "/settings": MoraSettingsHome()
                case "/sources": NativeSourcesView()
                case "/downloads": NativeDownloadsView()
                case "/sound": NativeSoundView()
                case "/statistics": NativeStatisticsView()
                case "/lan-sync": NativeLanSyncView()
                default: NativeBackupsView()
                }
            } else {
                NativePageView(routePath: route)
            }
        case .web:
            Color.clear
        }
    }
}

extension NativeTab {
    var item: (String, String) {
        switch self {
        case .home: return ("Главная", "house")
        case .library: return ("Медиатека", "books.vertical")
        case .search: return ("Поиск", "magnifyingglass")
        case .settings: return ("Настройки", "gearshape")
        }
    }
}

/// System tabs with the native mini player above them.
struct NativeShellBar: View {
    @ObservedObject private var station = StationSelection.shared
    private var playing: Bool { station.playback?.playing ?? store.miniPlaying }
    private var artist: String { station.changedTrack ? station.playback?.artist ?? "" : store.miniArtist }
    @ObservedObject var store: NativeShellStore
    @ObservedObject private var themeManager = MoraThemeManager.shared
    @GestureState private var miniDrag: CGSize = .zero
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 7) {
            if store.compactDock { dockButton(.home, "house.fill", "Главная") }
            if let title = store.miniTitle { mini(station.changedTrack ? station.playback?.title ?? title : title) }
            if store.compactDock { dockButton(.settings, "gearshape", "Настройки") }
        }
        .coordinateSpace(name: "MoraMiniBar")
        .animation(reduceMotion ? nil : .smooth(duration: 0.32), value: store.compactDock)
        .onChange(of: store.player.entryId) { _, id in
            if station.device != nil && !id.isEmpty && station.entry != id { station.clear() }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge) // the bar keeps its height; screens scale fully
        .foregroundStyle(Color.moraTextPrimary)
        .preferredColorScheme(themeManager.theme == .light ? .light : .dark)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: store.miniTitle != nil)
        .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: store.miniPlaying)
    }

    private func dockButton(_ tab: NativeTab, _ icon: String, _ label: String) -> some View {
        Button {
            if tab != .home { store.homeScrolled = false }
            store.tapTab(tab)
        } label: {
            Image(systemName: icon).font(.title3).frame(width: 50, height: 50)
                .background(Color.moraSurface, in: Circle()).moraGlass(Circle())
        }
        .buttonStyle(MoraPressStyle())
        .accessibilityLabel(label)
        .accessibilityIdentifier("mora.dock." + tab.rawValue)
    }

    private func mini(_ title: String) -> some View {
        // Keep the same icon centres. Put all insets inside the labels so even
        // the former gaps have one owner, with no overlapping hit targets.
        HStack(spacing: 0) {
            Button { store.openPlayerFromMini() } label: {
                HStack(spacing: 10) {
                    NativeCover(url: station.changedTrack ? nil : store.miniCoverURL, size: 42, radius: 9,
                                image: store.nativePlaying && !station.changedTrack ? store.artwork : nil)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title.isEmpty ? "MORA" : title).font(.subheadline.weight(.semibold)).lineLimit(1)
                        if !artist.isEmpty {
                            Text(artist).font(.caption).foregroundStyle(Color.moraTextSecondary).lineLimit(1)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.leading, 8).padding(.trailing, 5)
                .frame(minHeight: 56)
                .contentShape(Rectangle())
            }
            .buttonStyle(MiniPressStyle())
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(title), \(artist)")
            .accessibilityHint("Открыть плеер")
            .accessibilityIdentifier("mora.mini.open")
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("MoraMiniBar")) } action: { store.miniOpenFrame = $0 }
            // Only the artwork/title owns the swipe. A drag over transport buttons
            // used to cancel touch-up even when it was too short to skip or expand.
            .highPriorityGesture(miniSwipe)
            Button { if !station.route(playing ? "pause" : "play") { store.togglePlayback() } } label: {
                Image(systemName: playing ? "pause.fill" : "play.fill").contentTransition(.symbolEffect(.replace)).font(.title3).frame(width: 44, height: 44)
                    .padding(.leading, 5).padding(.trailing, store.compactDock ? 6 : 5)
                    .frame(minHeight: 56)
                    .contentShape(Rectangle())
            }
            .buttonStyle(MiniPressStyle())
            .accessibilityLabel(playing ? "Пауза" : "Играть")
            .accessibilityIdentifier("mora.mini.toggle")
            if !store.compactDock {
                Button { if !station.route("nexttrack") { store.next() } } label: {
                    Image(systemName: "forward.fill").font(.title3).frame(width: 44, height: 44)
                        .padding(.leading, 5).padding(.trailing, 6)
                        .frame(minHeight: 56)
                        .contentShape(Rectangle())
                }
                .buttonStyle(MiniPressStyle())
                .accessibilityLabel("Следующий")
                .accessibilityIdentifier("mora.mini.next")
            }
        }
        .frame(minHeight: 56)
        .overlay(alignment: .bottom) {
            if let remote = station.playback {
                if remote.duration > 0 {
                    ProgressView(value: min(remote.duration, remote.position), total: remote.duration).tint(.moraMint)
                        .allowsHitTesting(false)
                }
            } else if store.nativePlaying {
                NativeMiniProgressBar(progress: store.playbackProgress)
                    .allowsHitTesting(false)
            }
        }
        .background(LinearGradient(colors: [store.ambientColor.opacity(0.32), Color.moraSurface.opacity(0.95)], startPoint: .leading, endPoint: .trailing))
        .background(Color.moraBackground)
        .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
        // A composite bar is not a fourth button. Only the touched control highlights.
        .moraGlass(RoundedRectangle(cornerRadius: 22, style: .continuous), interactive: false)
        .offset(miniDrag)
        .animation(reduceMotion || miniDrag != .zero ? nil : .spring(response: 0.28, dampingFraction: 0.72), value: miniDrag == .zero)
        .environmentObject(store)
    }

    private var miniSwipe: some Gesture {
        DragGesture(minimumDistance: 24, coordinateSpace: .global)
            .updating($miniDrag) { value, offset, _ in
                if abs(value.translation.width) > abs(value.translation.height) {
                    offset = CGSize(width: max(-32, min(32, value.translation.width * 0.35)), height: 0)
                } else {
                    offset = CGSize(width: 0, height: min(0, max(-14, value.translation.height * 0.25)))
                }
            }
            .onEnded { value in
                if abs(value.translation.width) > abs(value.translation.height) {
                    if value.translation.width < -55 { if !station.route("nexttrack") { store.next() } }
                    else if value.translation.width > 55 { if !station.route("previoustrack") { store.previous() } }
                } else if value.translation.height < -24 {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    store.openPlayerFromMini()
                }
            }
    }
}

private struct MiniPressStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    func makeBody(configuration: Configuration) -> some View {
        MoraPressStyle.feedback(configuration, scale: 0.96, reduceMotion: reduceMotion)
            .contentShape(Rectangle())
            #if DEBUG && targetEnvironment(simulator)
            .onChange(of: configuration.isPressed) { _, pressed in MoraTouchWindow.mark(pressed ? "miniDown" : "miniUp") }
            #endif
    }
}

private struct NativeMiniProgressBar: View {
    @ObservedObject var progress: NativePlaybackProgress
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if progress.fraction > 0 {
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Rectangle().fill(Color.moraTextPrimary.opacity(0.08))
                    Rectangle()
                        .fill(
                            LinearGradient(
                                colors: progress.blending ? [.moraMint, .moraGold] : [.moraMint, .moraMint],
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                        )
                        .frame(width: geo.size.width * progress.fraction)
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: progress.fraction)
                }
            }
            .frame(height: 2)
            .allowsHitTesting(false)
        }
    }
}
