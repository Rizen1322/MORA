import UIKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {
    static var backgroundLaunch = false

    var window: UIWindow?

    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return .all }
        if let scene = window?.windowScene, scene.session.role != .windowApplication { return .allButUpsideDown }
        guard let player = window?.rootViewController?.presentedViewController as? NativePlayerHostingController,
              player.rotationWindow != nil, player.presentedViewController == nil else { return .portrait }
        return .allButUpsideDown
    }

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // The audio session is activated on first playback (MoraAudioPlugin.setPlaybackState):
        // activating it here silenced other apps' music at launch.
        NativeMixAnalysis.compiled = (NativeRustAnalysis.version, NativeRustAnalysis.analyzePCM)
        NativeMixAnalysis.levels = NativeRustAnalysis.levelsPCM
        NativePreparationCore.compiledPlan = NativeRustAnalysis.plan
        NativePlaybackHooks.install(NativeMixHost.shared)
        _ = NativeDownloadManager.shared
        _ = NativeMetrics.shared
        DispatchQueue.global(qos: .utility).async { NativeMixHost.cleanupOrphanedSessions() }
        application.shortcutItems = [
            UIApplicationShortcutItem(type: "mora.wave", localizedTitle: "Волна", localizedSubtitle: nil, icon: UIApplicationShortcutIcon(systemImageName: "waveform")),
            UIApplicationShortcutItem(type: "mora.search", localizedTitle: "Поиск", localizedSubtitle: nil, icon: UIApplicationShortcutIcon(systemImageName: "magnifyingglass")),
            UIApplicationShortcutItem(type: "mora.import", localizedTitle: "Импорт", localizedSubtitle: nil, icon: UIApplicationShortcutIcon(systemImageName: "square.and.arrow.down")),
        ]
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }
    static func handleShortcut(_ item: UIApplicationShortcutItem) -> Bool {
        guard ["mora.wave", "mora.search", "mora.import"].contains(item.type), let route = item.type.split(separator: ".").last,
              let url = URL(string: "mora://\(route)") else { return false }
        NativeDeepLink.open(url)
        return true
    }
    func application(_ application: UIApplication, performActionFor shortcutItem: UIApplicationShortcutItem, completionHandler: @escaping (Bool) -> Void) {
        completionHandler(Self.handleShortcut(shortcutItem))
    }

    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String, completionHandler: @escaping () -> Void) {
        Self.backgroundLaunch = true
        guard identifier == NativeDownloadManager.identifier else { completionHandler(); return }
        NativeDownloadManager.shared.handleEvents(completionHandler)
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        if connectingSceneSession.role == .carTemplateApplication {
            let config = UISceneConfiguration(name: "CarPlay", sessionRole: connectingSceneSession.role)
            config.delegateClass = CarPlaySceneDelegate.self
            return config
        }
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}