import Foundation

/// What the app shows in its widgets (MORAWidgets), shared through the App Group.
/// Compiled into both the app and the widget extension. Without the group (a signature that
/// lacks it) each side gets its own defaults: the widgets then show their launch buttons only.
struct NativeWidgetData: Codable, Equatable {
    struct Song: Codable, Equatable { var title: String, artist: String }
    struct Playlist: Codable, Equatable { var id: String, name: String }
    var now: Song?
    var playing = false
    var liked: [Song] = []
    var likedCount = 0
    var updatedAt: Date?
    var playlists: [Playlist]?
    var currentTrackLiked: Bool?

    static let group = "group.ru.mora.player"
    private static let key = "mora.widget"

    static func load() -> NativeWidgetData? {
        guard let data = UserDefaults(suiteName: group)?.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(NativeWidgetData.self, from: data)
    }

    func save() {
        guard let data = try? JSONEncoder().encode(self) else { return }
        UserDefaults(suiteName: Self.group)?.set(data, forKey: Self.key)
    }
}

#if os(iOS)
import AppIntents

/// The Control Center & Widget actions: run in the app, where NativePlaybackHooks installs handlers.
@MainActor enum NativePlaybackActions {
    static var handler: (() async -> Void)?
    static var nextHandler: (() async -> Void)?
    static var mixNowHandler: (() async -> Void)?
    static var likeHandler: (() async -> Void)?
    static var startWaveHandler: ((String?) async -> Void)?
}

struct NativePlaybackToggleIntent: AudioPlaybackIntent {
    static var title: LocalizedStringResource = "Пауза / продолжить MORA"
    static var openAppWhenRun = false
    @MainActor func perform() async throws -> some IntentResult {
        await NativePlaybackActions.handler?()
        return .result()
    }
}

struct NativePlaybackNextIntent: AudioPlaybackIntent {
    static var title: LocalizedStringResource = "Следующий трек MORA"
    static var openAppWhenRun = false
    @MainActor func perform() async throws -> some IntentResult {
        await NativePlaybackActions.nextHandler?()
        return .result()
    }
}

struct NativeMixNowIntent: AudioPlaybackIntent {
    static var title: LocalizedStringResource = "Свести сейчас MORA"
    static var openAppWhenRun = false
    @MainActor func perform() async throws -> some IntentResult {
        await NativePlaybackActions.mixNowHandler?()
        return .result()
    }
}

struct NativeLikeTrackIntent: AudioPlaybackIntent {
    static var title: LocalizedStringResource = "Нравится трек MORA"
    static var openAppWhenRun = false
    @MainActor func perform() async throws -> some IntentResult {
        await NativePlaybackActions.likeHandler?()
        return .result()
    }
}

struct NativeStartWaveIntent: AudioPlaybackIntent {
    static var title: LocalizedStringResource = "Запустить волну MORA"
    static var openAppWhenRun = false
    @Parameter(title: "Источник") var source: String?

    init() {}
    init(source: String?) {
        self.source = source
    }

    @MainActor func perform() async throws -> some IntentResult {
        await NativePlaybackActions.startWaveHandler?(source)
        return .result()
    }
}
#endif
