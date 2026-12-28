import UIKit
import Capacitor
import CoreSpotlight

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private static var coldLaunchClaimed = false
    private static let background = UIColor(red: 5 / 255, green: 13 / 255, blue: 10 / 255, alpha: 1)

    /// An AirPlay receiver shows this instead of a second copy of the app: the sound keeps playing on the iPhone.
    private static func externalDisplay() -> UIViewController {
        let controller = UIViewController()
        controller.view.backgroundColor = background
        let mark = UILabel()
        mark.text = "MORA"
        mark.textColor = UIColor(red: 74 / 255, green: 222 / 255, blue: 154 / 255, alpha: 1)
        mark.font = .systemFont(ofSize: 64, weight: .bold)
        mark.translatesAutoresizingMaskIntoConstraints = false
        let note = UILabel()
        note.text = "Играет на iPhone"
        note.textColor = .white.withAlphaComponent(0.6)
        note.font = .systemFont(ofSize: 20, weight: .medium)
        note.translatesAutoresizingMaskIntoConstraints = false
        controller.view.addSubview(mark)
        controller.view.addSubview(note)
        NSLayoutConstraint.activate([
            mark.centerXAnchor.constraint(equalTo: controller.view.centerXAnchor),
            mark.centerYAnchor.constraint(equalTo: controller.view.centerYAnchor, constant: -18),
            note.centerXAnchor.constraint(equalTo: controller.view.centerXAnchor),
            note.topAnchor.constraint(equalTo: mark.bottomAnchor, constant: 10),
        ])
        return controller
    }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        // AirPlay and other external displays connect a second scene. Building the whole app there would
        // give one process two shells, two Capacitor pages and two stores around one native server.
        guard session.role == .windowApplication else {
            window = UIWindow(windowScene: windowScene)
            window?.backgroundColor = Self.background
            window?.rootViewController = Self.externalDisplay()
            window?.makeKeyAndVisible()
            return
        }

        #if DEBUG && targetEnvironment(simulator)
        window = (ProcessInfo.processInfo.arguments.contains("--native-touch-check") || ProcessInfo.processInfo.arguments.contains("--party-check"))
            ? MoraTouchWindow(windowScene: windowScene) : UIWindow(windowScene: windowScene)
        #else
        window = UIWindow(windowScene: windowScene)
        #endif
        // During foreground scene connection UIApplication can still report .background.
        let showSplash = !Self.coldLaunchClaimed && !AppDelegate.backgroundLaunch
            && connectionOptions.urlContexts.isEmpty && connectionOptions.userActivities.isEmpty
            && connectionOptions.shortcutItem == nil
        Self.coldLaunchClaimed = true
        let root = MoraRootViewController()
        NativeDeepLink.splashVisible = showSplash
        window?.rootViewController = root
        window?.makeKeyAndVisible()
        if showSplash, let window { NativeSplashView.present(in: window) { [weak root] in root?.shell.ui.loaded == true } }

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
        // A widget that launched the app: handled once the page is up.
        connectionOptions.urlContexts.forEach { NativeDeepLink.open($0.url) }
        if let shortcut = connectionOptions.shortcutItem { _ = AppDelegate.handleShortcut(shortcut) }
        connectionOptions.userActivities.forEach { handleSearch($0) }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        let ours = URLContexts.filter { $0.url.scheme == NativeDeepLink.scheme }
        ours.forEach { NativeDeepLink.open($0.url) }
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts.subtracting(ours))
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        if handleSearch(userActivity) { return }
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }

    @discardableResult private func handleSearch(_ activity: NSUserActivity) -> Bool {
        guard activity.activityType == CSSearchableItemActionType,
              let id = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String,
              let url = URL(string: "mora://track/\(id)"), NativeTrackLink(url) != nil else { return false }
        NativeDeepLink.open(url)
        return true
    }
    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem, completionHandler: @escaping (Bool) -> Void) {
        completionHandler(AppDelegate.handleShortcut(shortcutItem))
    }
}

#if DEBUG && targetEnvironment(simulator)
// Passive observation only. No gesture recognizer or view between XCUITest and the app.
final class MoraTouchWindow: UIWindow {
    private static weak var active: MoraTouchWindow?
    static var sampling: Bool { active != nil }
    private var link: CADisplayLink?
    private var lastFrame: CFTimeInterval?
    private var frames = [Double]()
    private var rows = [String]()
    private let writer = DispatchQueue(label: "ru.mora.fixture.touches", qos: .utility)
    private var scheduled = false
    private lazy var reportURL: URL = {
        if ProcessInfo.processInfo.arguments.contains("--touch-phase-control") {
            return URL.documentsDirectory.appendingPathComponent("mora-touches-phases.txt")
        }
        let idle = ProcessInfo.processInfo.arguments.contains("--home-without-track")
        return URL.documentsDirectory.appendingPathComponent(idle ? "mora-touches-idle.txt" : "mora-touches.txt")
    }()

    var lyricDiagnostics: String {
        let probes = rows.filter { $0.hasPrefix("emphasis-") || $0.hasPrefix("lyric") || $0.hasPrefix("cueMs") }
        return probes.prefix(25).joined(separator: "\n")
    }
    func startSampling() {
        Self.active = self
        if ProcessInfo.processInfo.arguments.contains("--home-without-track") {
            MoraTideRenderCheck.run()
        }
        link = CADisplayLink(target: self, selector: #selector(sample))
        link?.add(to: .main, forMode: .common)
        Self.mark("ready")
        DispatchQueue.main.asyncAfter(deadline: .now() + 600) { [weak self] in
            self?.link?.invalidate()
            self?.link = nil
        }
    }

    @objc private func sample(_ link: CADisplayLink) {
        if let lastFrame { frames.append((link.timestamp - lastFrame) * 1000) }
        lastFrame = link.timestamp
    }

    override func sendEvent(_ event: UIEvent) {
        if event.type == .touches, let touch = event.allTouches?.first {
            switch touch.phase {
            case .began:
                Self.mark("touch", input: touch.timestamp)
                if let root = rootViewController as? MoraRootViewController {
                    let mini = root.miniPlayerSourceView
                    let inBar = mini.map { touch.view?.isDescendant(of: $0) == true } ?? false
                    let inTitle = mini.map { root.shell.miniOpenFrame.contains(touch.location(in: $0)) } ?? false
                    let modal = root.presentedViewController
                    let surface = modal == nil ? "root" : (modal is NativePlayerHostingController ? "player" : "modal")
                    Self.mark("hit-\(surface)-bar\(inBar ? 1 : 0)-title\(inTitle ? 1 : 0)-sheet\(root.shell.sheetOpen ? 1 : 0)")
                }
            case .ended: Self.mark("release", input: touch.timestamp)
            case .cancelled: Self.mark("cancel", input: touch.timestamp)
            default: break
            }
        }
        super.sendEvent(event)
    }

    static func mark(_ name: String, input: TimeInterval? = nil) {
        guard let window = active else { return }
        let stamp = CACurrentMediaTime() * 1000
        let host = NativeMixHost.shared.snapshot
        let playing = host["playing"] as? Bool == true ? 1 : 0
        let position = (host["position"] as? NSNumber)?.doubleValue ?? -1
        let index = NativeQueueController.shared.index
        let count = window.frames.count
        let sorted = window.frames.sorted()
        let p95 = count > 0 ? sorted[(count - 1) * 95 / 100] : 0
        window.frames.removeAll(keepingCapacity: true)
        let delivered = input.map { $0 * 1000 } ?? stamp
        window.rows.append("\(name) \(stamp) \(index) \(playing) \(position) \(count) \(p95) \(sorted.last ?? 0) \(delivered)")
        guard !window.scheduled else { return }
        window.scheduled = true
        // Throttle rather than debounce. Continuous opacity samples should not
        // prevent persistence, and file writes should not perturb the display.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
            window.scheduled = false
            let rows = window.rows
            let file = window.reportURL
            window.writer.async {
                do { try (rows.joined(separator: "\n") + "\n").write(to: file, atomically: true, encoding: .utf8) }
                catch { NSLog("Touch trace write error %ld", (error as NSError).code) }
            }
        }
    }
}
#endif
