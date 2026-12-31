import Foundation
import CoreFoundation

enum NativeLayoutBlock: String, Hashable {
    case greeting, wave, yearReview, stations, quickLinks, history, importHint, recent, artists, liked, playlists, releases, charts
    case artwork, track, seek, transport

    var title: String {
        switch self {
        case .greeting: return "Приветствие и профиль"
        case .wave: return "Моя волна"
        case .yearReview: return "Итоги года"
        case .stations: return "Станции для вас"
        case .quickLinks: return "Быстрые ссылки"
        case .history: return "Недавно слушали"
        case .importHint: return "Добавление музыки"
        case .recent: return "Недавно добавленные"
        case .artists: return "Ваши исполнители"
        case .liked: return "Любимое"
        case .playlists: return "Плейлисты"
        case .releases: return "Новые релизы"
        case .charts: return "Чарты"
        case .artwork: return "Обложка"
        case .track: return "Название и исполнитель"
        case .seek: return "Перемотка"
        case .transport: return "Управление воспроизведением"
        }
    }

    var canHide: Bool { self != .track && self != .seek && self != .transport }
}

enum NativeLayoutScreen: String, CaseIterable {
    case home, player

    var title: String { self == .home ? "Главная" : "Полный плеер" }
    var blocks: [NativeLayoutBlock] {
        switch self {
        case .home: return [.greeting, .wave, .yearReview, .stations, .quickLinks, .history, .importHint, .recent, .artists, .liked, .playlists, .releases, .charts]
        case .player: return [.artwork, .track, .seek, .transport]
        }
    }
}

enum NativeLayoutAccent: String, CaseIterable {
    case theme, mint, rose, amber, blue, violet

    var title: String {
        switch self {
        case .theme: return "По теме"
        case .mint: return "Мята"
        case .rose: return "Роза"
        case .amber: return "Янтарь"
        case .blue: return "Небо"
        case .violet: return "Сирень"
        }
    }
}

enum NativeLayoutFont: String, CaseIterable {
    case system, rounded, serif, monospaced

    var title: String {
        switch self {
        case .system: return "Системный"
        case .rounded: return "Скруглённый"
        case .serif: return "С засечками"
        case .monospaced: return "Моноширинный"
        }
    }
}

struct NativeScreenAppearance: Equatable {
    private(set) var order: [NativeLayoutBlock]
    private(set) var hidden: Set<NativeLayoutBlock>
    var accent: NativeLayoutAccent
    var font: NativeLayoutFont

    init(_ screen: NativeLayoutScreen, _ raw: [String: Any] = [:]) {
        let allowed = screen.blocks
        let inserted = (raw["order"] as? [String] ?? []).compactMap(NativeLayoutBlock.init(rawValue:))
        var seen = Set<NativeLayoutBlock>()
        order = (inserted + allowed).filter { allowed.contains($0) && seen.insert($0).inserted }
        hidden = Set((raw["hidden"] as? [String] ?? []).compactMap(NativeLayoutBlock.init(rawValue:)).filter {
            allowed.contains($0) && $0.canHide
        })
        accent = NativeLayoutAccent(rawValue: raw["accent"] as? String ?? "") ?? .theme
        font = NativeLayoutFont(rawValue: raw["font"] as? String ?? "") ?? .system
    }

    var visible: [NativeLayoutBlock] { order.filter { !hidden.contains($0) } }

    /// Lyrics and queue pin the same two controls below their scrollable content.
    func portraitPlayerBlocks(lyrics: Bool, queue: Bool) -> [NativeLayoutBlock] {
        lyrics || queue ? [.seek, .transport] : visible
    }
    var wire: [String: Any] {
        ["order": order.map(\.rawValue), "hidden": order.filter { hidden.contains($0) }.map(\.rawValue),
         "accent": accent.rawValue, "font": font.rawValue]
    }

    mutating func move(_ block: NativeLayoutBlock, by offset: Int) {
        guard offset == -1 || offset == 1, let index = order.firstIndex(of: block),
              order.indices.contains(index + offset) else { return }
        let item = order.remove(at: index)
        order.insert(item, at: index + offset)
    }

    mutating func setVisible(_ block: NativeLayoutBlock, _ visible: Bool) {
        guard order.contains(block), block.canHide else { return }
        if visible { hidden.remove(block) } else { hidden.insert(block) }
    }
}

struct NativeAppearance: Equatable {
    private var home: NativeScreenAppearance
    private var player: NativeScreenAppearance

    init(_ raw: [String: Any] = [:]) {
        home = NativeScreenAppearance(.home, raw["home"] as? [String: Any] ?? [:])
        player = NativeScreenAppearance(.player, raw["player"] as? [String: Any] ?? [:])
    }

    subscript(screen: NativeLayoutScreen) -> NativeScreenAppearance {
        get { screen == .home ? home : player }
        set {
            switch screen {
            case .home: home = newValue
            case .player: player = newValue
            }
        }
    }

    var wire: [String: Any] { ["home": home.wire, "player": player.wire] }
}

struct NativeTrackListAppearance: Equatable {
    let compact: Bool
    let artwork: Bool
    let duration: Bool

    init(_ ui: [String: Any] = [:]) {
        compact = ui["compactTrackRows"] as? Bool ?? false
        artwork = ui["showTrackArtwork"] as? Bool ?? true
        duration = ui["showTrackDuration"] as? Bool ?? true
    }
}

/// A full settings reply may predate a successful player edit. Keep just the
/// fields actually changed since the read, including an on–off–on sequence.
struct NativeMixEdits {
    private var mode: (id: UUID, enabled: Bool)?
    private var style: (id: UUID, value: String)?

    mutating func note(enabled: Bool, style: String? = nil) {
        mode = (UUID(), enabled)
        if let style { self.style = (UUID(), style) }
    }

    func applying(to raw: [String: Any], since read: Self) -> [String: Any] {
        guard mode?.id != read.mode?.id, var mix = raw["automix"] as? [String: Any] else { return raw }
        if let mode { mix["enabled"] = mode.enabled }
        if let style, style.id != read.style?.id { mix["style"] = style.value }
        var updated = raw
        updated["automix"] = mix
        return updated
    }
}

/// The album switch and AutoMix preferences edit one global setting with
/// opposite labels. Keep the last confirmed value separate from fast taps.
struct NativeAlbumTransitions {
    private(set) var confirmed: Bool?
    private(set) var pending: Bool?
    var enabled: Bool { pending ?? confirmed ?? false }

    static func enabled(in raw: [String: Any]) -> Bool? {
        guard let group = raw["automix"] as? [String: Any],
              let respect = group["respectAlbums"] as? Bool else { return nil }
        return !respect
    }

    mutating func load(_ on: Bool) {
        if pending == nil { confirmed = on }
    }

    /// Only the first tap starts a writer. Later taps replace its destination.
    mutating func request(_ on: Bool) -> Bool {
        if pending == nil, confirmed == on { return false }
        let start = pending == nil
        pending = on
        return start
    }

    /// A superseded failure has no UI effect. Send the last requested value
    /// even if it matches the old snapshot, as a timed-out PUT may have landed.
    mutating func finish(_ on: Bool, saved: Bool) -> Bool {
        if saved { confirmed = on }
        guard pending == on else { return false }
        pending = nil
        return true
    }
}

/// Keep the server's full settings object, including fields this screen does not edit.
struct NativeSettingsState {
    let raw: [String: Any]
    var nativeAppearance: NativeAppearance { NativeAppearance(value("ui", "nativeAppearance") as? [String: Any] ?? [:]) }

    init(_ raw: [String: Any]) throws {
        guard raw["automix"] is [String: Any], raw["wave"] is [String: Any], raw["ui"] is [String: Any] else {
            throw Failure(message: "Сервер вернул неполные настройки")
        }
        self.raw = raw
    }
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }
    func value(_ group: String, _ key: String) -> Any? { (raw[group] as? [String: Any])?[key] }
    func bool(_ group: String, _ key: String, fallback: Bool) -> Bool { value(group, key) as? Bool ?? fallback }
    func string(_ group: String, _ key: String, fallback: String) -> String { value(group, key) as? String ?? fallback }
    func stringArray(_ group: String, _ key: String) -> [String] { value(group, key) as? [String] ?? [] }

    static let djProfiles: [(id: String, title: String, subtitle: String)] = [
        ("chill", "Чилл", "Плавные и аккуратные переходы без резких трюков"),
        ("balanced", "Баланс", "Сбалансированный подбор техник под характер пары"),
        ("club", "Клуб", "Энергичные луп-роллы, фильтры и дропы"),
        ("chaos", "Хаос", "Максимум разнообразия и смелых приёмов"),
    ]

    static let djStyles: [(id: String, name: String, category: String, description: String)] = [
        ("club-beatmatch-blend", "Клубный beatmatch-blend", "Классика", "Кроссовер 250 Гц, моно-бас и смена баса в долю."),
        ("club-loop-roll", "Клубный loop-roll (1 → 1/16)", "Классика", "Сужающийся луп A под HPF и NoiseRiser перед входом B."),
        ("club-echo-drop", "Клубный echo-drop", "Классика", "Пинг-понг эхо с сайдчейн-дакингом от бочки B."),
        ("club-slowing-echo", "Замедляющееся эхо", "Классика", "Повторы эха растягиваются при входе B через фильтр."),
        ("club-vinyl-brake", "Виниловый тормоз + реверб", "Классика", "Tape-stop тормоз A в короткий реверб перед сильной долей B."),
        ("fakeout-drop-swap", "Fakeout Drop Swap", "Клуб", "Разгон на луп-ролле A → вакуум реверба → удар в дроп B."),
        ("loop-b-intro-lock", "Loop-B Intro Lock", "Клуб", "Захват чистого интро-лупа B под A и релиз в дроп B."),
        ("space-reverb-wash", "Space Reverb Wash (Freeze)", "Атмосфера", "Заморозка реверба A и мягкий вход B сквозь LPF."),
        ("cross-filter-x-swap", "Cross-Filter X-Swap", "Фильтры", "Встречные HPF на A и LPF на B со сменой баса."),
        ("beat-gate-cut", "Beat-Gate Cut", "Ритм", "Гейт рубит A на восьмые в последнем такте. Первый удар B проходит с открытым спектром."),
        ("beat-gate-vocal-first", "Бит-гейт: вокал → бит", "Ритм", "Сначала вступает вокал B поверх бита A, затем вступает бит B."),
        ("beat-gate-beat-first", "Бит-гейт: бит → вокал", "Ритм", "Сначала вступает бит B под вокалом A, затем вступает вокал B."),
        ("sidechain-pump-blend", "Sidechain Pump Blend", "Ритм", "Длинное сведение, где бочка B качает хвост A."),
        ("double-drop", "Double Drop", "Клуб", "Совмещение дропов A и B с перекличкой баса."),
        ("teaser-stabs", "Teaser Stabs", "Клуб", "Ритмичные эхо-тизеры B на тактах разгона."),
        ("slam-on-the-one", "Слэм в сильную долю", "Слэм", "Короткий HPF-разгон с шумом, эхо и реверберацией перед сильной долей B."),
        ("submerge-emerge", "Подводный фильтр", "Фильтры", "Погружение A под тёплый LPF и всплытие B."),
        ("eq-ghost-blend", "Призрачный EQ-микс", "Атмосфера", "Незаметная ротация верхов и середины с вокальным карманом."),
        ("half-double-gearshift", "Двойной / половинный темп", "Темп", "Переход 2:1 / 1:2 со стыковкой сильных долей."),
        ("filter-stutter-drop", "Фильтр-чоппер", "Фильтры", "Пульсация резонансным фильтром без зацикливания аудио."),
        ("tempo-ladder-ride", "Разгон темпа (Pitch-Ride)", "Темп", "Совместное ведение темпа от BPM A к BPM B."),
        ("riser-tension-hijack", "Райзер-дроп", "Клуб", "Нарастающий HPF + NoiseRiser с раскрытием дропа B."),
        ("phrase-bass-relay", "Эстафета баса", "Классика", "Верх B появляется первым, а бас переходит к B на общей сильной доле."),
        ("last-beat-dub", "Даб-эхо последней доли", "Атмосфера", "Короткий посыл A оставляет пару тёплых триольных повторов, пока раскрывается B."),
        ("dry-phrase-cut", "Сухой стык по фразе", "Клуб", "A заканчивает музыкальную фразу, B начинает с сильной доли без эффектов."),
        ("pickup-answer-cut", "Ответ затактом", "Клуб", "Короткая вступительная фраза B звучит перед его первой сильной долей."),
    ]
    func number(_ group: String, _ key: String, fallback: Double) -> Double {
        guard let value = value(group, key) as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite else { return fallback }
        return value.doubleValue
    }
    func picker(_ group: String, _ key: String, fallback: String) -> String {
        guard let value = value(group, key) else { return fallback }
        if value is NSNull { return "off" }
        if let number = value as? NSNumber { return number.stringValue }
        return value as? String ?? fallback
    }
    func replacing(_ group: String, _ key: String, with value: Any) throws -> NativeSettingsState {
        var next = raw, fields = raw[group] as? [String: Any] ?? [:]
        fields[key] = value
        next[group] = fields
        return try NativeSettingsState(next)
    }
    /// PUT merges each group on the server: send only the edited key, never a stale full snapshot.
    static func patch(_ group: String, _ key: String, _ value: Any) -> [String: Any] { [group: [key: value]] }
    static func pickerValue(_ value: String, numeric: Bool) throws -> Any {
        guard numeric else { return value }
        if value == "off" { return NSNull() }
        guard let number = Double(value), number.isFinite else { throw Failure(message: "Некорректное число") }
        return number
    }
}

struct NativeSettingsBackup {
    let raw: [String: Any], name: String, count: Int
    init(data: Data, name: String) throws {
        guard data.count <= 16 * 1024 * 1024 else { throw NativeSettingsState.Failure(message: "Файл больше 16 МБ") }
        guard let raw = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              raw["format"] as? String == "mora-playlists", let version = raw["version"] as? NSNumber,
              CFGetTypeID(version) != CFBooleanGetTypeID(), version.doubleValue == 1,
              let playlists = raw["playlists"] as? [Any] else {
            throw NativeSettingsState.Failure(message: "Выберите резервную копию MORA")
        }
        self.raw = raw; self.name = name; count = playlists.count
    }
}
