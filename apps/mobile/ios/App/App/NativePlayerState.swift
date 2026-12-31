import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

/// One presentation owns one pending close. A gesture may end before UIKit finishes presenting.
enum NativePlayerDismissal {
    case opening, pending, visible, closing

    mutating func request(interruptible: Bool = false) -> Bool {
        switch self {
        case .opening where interruptible: self = .closing; return true
        case .opening: self = .pending
        case .visible: self = .closing; return true
        case .pending, .closing: break
        }
        return false
    }

    mutating func reopen() -> Bool {
        guard self == .closing else { return false }
        self = .opening
        return true
    }

    static func collapseFraction(start: CGFloat, distance: CGFloat, extent: CGFloat) -> CGFloat {
        min(1, max(0, start + distance / (max(320, extent) * 0.65)))
    }

    static func edgeBack(velocity: CGPoint, rightToLeft: Bool) -> Bool {
        (rightToLeft ? -velocity.x : velocity.x) > abs(velocity.y) * 1.2
    }

    mutating func presented(canDismiss: Bool = true) -> Bool {
        guard self == .opening || self == .pending else { return false }
        let queued = self == .pending && canDismiss
        self = queued ? .closing : .visible
        return queued
    }

    static func canBegin(velocity: CGPoint, custom: Bool) -> Bool {
        velocity.y > abs(velocity.x) * (custom ? 1.25 : 1.2)
    }

    /// SwiftUI buttons need not have a UIControl ancestor. Keep their entire tap targets
    /// and the seek bar out of both the fallback pan and the system zoom interaction.
    static func ownsControl(_ point: CGPoint, scrubber: CGRect, buttons: [CGRect]) -> Bool {
        scrubber.contains(point) || buttons.contains { $0.contains(point) }
    }

    /// Only the artwork claims horizontal drags. Leave edge swipes outside it to UIKit.
    static func coverOwnsPan(_ point: CGPoint, velocity: CGPoint, cover: CGRect) -> Bool {
        cover.contains(point) && NativeCoverSwipe.isHorizontal(velocity)
    }

    static func confirms(ended: Bool, distance: CGFloat, velocity: CGFloat, customHeight: CGFloat?) -> Bool {
        guard ended else { return false }
        if let height = customHeight { return distance > max(320, height) * 0.45 * 0.28 || velocity > 700 }
        return distance > 80 || velocity > 600
    }
}

enum NativeCoverSwipe {
    case next, previous

    static func isHorizontal(_ velocity: CGPoint) -> Bool {
        abs(velocity.x) > abs(velocity.y) * 1.15
    }

    static func action(ended: Bool, distance: CGFloat, velocity: CGFloat) -> Self? {
        guard ended else { return nil }
        if distance < -60 || velocity < -420 { return .next }
        if distance > 60 || velocity > 420 { return .previous }
        return nil
    }
}

/// What the native full player shows, mapped from NativeMixHost.playerState. Foundation only (swiftc test).
struct NativePlayerRow: Equatable, Identifiable {
    let id: String
    let trackId: String
    let title: String
    let artist: String
    let automix: Bool
    var mixLabel: String? = nil
    var plannedStyle: String? = nil
    /// HTTPS, or a library cover (/api/...) that the page serves.
    let cover: String?
    /// Embedded cover from the native queue manifest (local files).
    let artwork: String?
}

/// The same queue occurrence can acquire metadata after source preparation.
/// Compare the payload itself, never a prefix or just the song's ID.
struct NativeNextArtwork: Equatable {
    let entry: String
    let track: String
    let cover: String?
    let embedded: String?

    init?(_ row: NativePlayerRow?, fallback: String?) {
        guard let row else { return nil }
        entry = row.id
        track = row.trackId
        cover = row.cover ?? fallback
        if let bytes = row.artwork, !bytes.isEmpty, bytes.utf8.count <= 2_800_000 {
            embedded = bytes
        } else {
            embedded = nil
        }
        if cover == nil && embedded == nil { return nil }
    }
}

struct NativePlayerState: Equatable {
    var active = false, playing = false, blending = false, artworkReady = false
    var title = "", artist = "", entryId = "", trackId = ""
    var position = 0.0, duration = 0.0
    var upcoming: [NativePlayerRow] = []
    func artworkSources(cover: String?, yandex: Bool) -> [String] {
        var sources = cover.map { [$0] } ?? []
        if yandex, !trackId.isEmpty, trackId.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil {
            let path = "/api/tracks/\(trackId)/cover"
            if !sources.contains(path) { sources.append(path) }
        }
        return sources
    }
    /// Where the AutoMix transition into the next track starts and how long it lasts (seconds), if planned.
    var mixStart: Double?, mixLength = 0.0
    var mixBEntry: Double?
    var blendProgress = 0.0
    var activeMixLabel: String?
    var activeDjStyle: String?
    var activeMixMethod: String?
    var lastTransitionLogId: Int?
    var lastTransitionEntryId: String?
    var lastTransitionStyleName: String?

    init() {}
    init(_ value: [String: Any]) {
        let current = value["currentTrack"] as? [String: Any] ?? [:]
        active = value["active"] as? Bool == true && !(value["preparing"] as? Bool == true && current.isEmpty && (value["entryId"] as? String ?? "").isEmpty)
        playing = value["playing"] as? Bool == true
        let blendDict = value["blend"] as? [String: Any]
        blending = blendDict != nil
        if let p = (blendDict?["progress"] as? NSNumber)?.doubleValue, p.isFinite {
            blendProgress = min(1, max(0, p))
        }
        artworkReady = value["artworkReady"] as? Bool == true
        title = current["title"] as? String ?? ""
        artist = current["artist"] as? String ?? ""
        entryId = value["entryId"] as? String ?? current["entryId"] as? String ?? ""
        trackId = current["trackId"] as? String ?? ""
        duration = max(0, value["duration"] as? Double ?? 0)
        position = min(duration, max(0, value["position"] as? Double ?? 0))
        let prepared = value["upcoming"] as? [[String: Any]] ?? []
        if let start = (value["transitionStart"] as? NSNumber)?.doubleValue, start.isFinite, start >= 0, start < duration {
            mixStart = start
            // The native mixer runs at 48 kHz (NativeMixHost refuses other rates).
            let tr = (prepared.first?["transition"] as? [String: Any]) ?? [:]
            let frames = (tr["durationFrames"] as? NSNumber)?.doubleValue ?? 0
            mixLength = min(duration - start, max(0, frames.isFinite ? frames / 48000 : 0))
            let bDelayFrames = (tr["bDelayFrames"] as? NSNumber)?.doubleValue ?? 0
            let swapFrames = (tr["swapFrame"] as? NSNumber)?.doubleValue ?? 0
            let bOffset = (bDelayFrames > 0 ? bDelayFrames : swapFrames) / 48000
            if bOffset.isFinite && bOffset > 0 {
                mixBEntry = min(duration, start + bOffset)
            }
        }
        if let blendDict {
            let hostIndex = (value["index"] as? NSNumber)?.intValue
            let blendIndex = (blendDict["index"] as? NSNumber)?.intValue
            let activeItem: [String: Any] = (hostIndex != nil && blendIndex == hostIndex)
                ? current
                : (prepared.first ?? current)
            activeDjStyle = Self.djStyleId(activeItem)
            activeMixMethod = Self.mixMethod(activeItem)
            activeMixLabel = Self.styleDisplayName(activeItem)
        }
        if let logId = (value["lastTransitionLogId"] as? NSNumber)?.intValue, logId > 0 {
            lastTransitionLogId = logId
            lastTransitionEntryId = value["lastTransitionEntryId"] as? String
        }
        if current["plan"] is [String: Any] || current["transition"] is [String: Any] {
            lastTransitionStyleName = Self.styleDisplayName(current)
        }
        upcoming = Self.queue(current: entryId, prepared: prepared,
                              manifest: value["manifestItems"] as? [[String: Any]] ?? [])
    }

    static func djStyleId(_ item: [String: Any]) -> String? {
        let plan = item["plan"] as? [String: Any] ?? [:]
        let style = ((plan["debug"] as? [String: Any])?["djLab"] as? [String: Any])?["style"] as? String
        return (style?.isEmpty == false) ? style : nil
    }

    static func mixMethod(_ item: [String: Any]) -> String? {
        let plan = item["plan"] as? [String: Any] ?? [:]
        let transition = item["transition"] as? [String: Any] ?? [:]
        let method = plan["method"] as? String ?? transition["method"] as? String
        return (method?.isEmpty == false) ? method : nil
    }

    static func isHardImpact(djStyle: String?, method: String?) -> Bool {
        let hardStyles: Set<String> = [
            "slam-on-the-one", "club-vinyl-brake", "fakeout-drop-swap",
            "double-drop", "riser-tension-hijack", "filter-stutter-drop", "beat-gate-cut", "beat-gate-vocal-first",
            "beat-gate-beat-first", "club-echo-drop"
        ]
        if let djStyle, hardStyles.contains(djStyle) { return true }
        return method == "drop_mix" || method == "phrase_cut"
    }

    static func styleDisplayName(_ item: [String: Any]) -> String {
        let djStyle = djStyleId(item) ?? ""
        let djNames = [
            "club-beatmatch-blend": "Клубный битматч",
            "club-loop-roll": "Луп-ролл",
            "club-echo-drop": "Эхо-дроп",
            "club-slowing-echo": "Замедляющееся эхо",
            "club-vinyl-brake": "Виниловый тормоз",
            "fakeout-drop-swap": "Фейкаут-дроп",
            "loop-b-intro-lock": "Луп-интро",
            "space-reverb-wash": "Реверб-фриз",
            "cross-filter-x-swap": "Кросс-фильтр",
            "beat-gate-cut": "Бит-гейт",
            "beat-gate-vocal-first": "Бит-гейт: вокал → бит",
            "beat-gate-beat-first": "Бит-гейт: бит → вокал",
            "sidechain-pump-blend": "Сайдчейн-сведение",
            "double-drop": "Дабл-дроп",
            "teaser-stabs": "Тизер-стабы",
            "slam-on-the-one": "Слэм в сильную долю",
            "submerge-emerge": "Подводный фильтр",
            "eq-ghost-blend": "Призрачный EQ-микс",
            "half-double-gearshift": "Двойной / половинный темп",
            "filter-stutter-drop": "Фильтр-чоппер",
            "tempo-ladder-ride": "Разгон темпа",
            "riser-tension-hijack": "Райзер-дроп",
            "phrase-bass-relay": "Эстафета баса",
            "last-beat-dub": "Даб-эхо последней доли",
            "dry-phrase-cut": "Сухой стык по фразе",
            "pickup-answer-cut": "Ответ затактом",
        ]
        if let label = djNames[djStyle] { return label }
        let method = mixMethod(item) ?? ""
        let names = ["fallback_crossfade": "Резервный кроссфейд", "beatmatch_blend": "Битматч", "tempo_bridge": "Смена темпа", "drop_mix": "Дроп", "phrase_cut": "Срез по фразе", "crossfade": "Кроссфейд", "echo_out": "Эхо", "gapless": "Без паузы", "skip_fade": "Быстрый переход"]
        return names[method] ?? (method.isEmpty ? "Плавный переход" : method.replacingOccurrences(of: "_", with: " ").capitalized)
    }

    static func plannedStyle(_ item: [String: Any]) -> String? {
        guard item["transition"] is [String: Any] else { return nil }
        let method = mixMethod(item) ?? ""
        guard !["gapless", "fallback_crossfade", "crossfade", "skip_fade", "none"].contains(method),
              djStyleId(item) != nil || ["beatmatch_blend", "tempo_bridge", "drop_mix", "phrase_cut", "echo_out"].contains(method) else { return nil }
        return styleDisplayName(item)
    }

    static func mixLabel(_ item: [String: Any]) -> String {
        "AutoMix · " + styleDisplayName(item)
    }

    var automix: Bool { blending || upcoming.first?.automix == true }
    /// A late host manifest must not advertise entries that Next can no longer select.
    /// Use the same entry ids as the Wave controller, even for repeated recordings.
    mutating func alignWaveUpcoming(_ order: [(entryId: String, trackId: String)]) {
        mergeUpcoming(order, metadata: { _, _ in nil })
    }

    /// The requested order can be newer than the prepared window. Both
    /// recordings and their adjacency must still match to show a transition.
    mutating func mergeUpcoming<Rows: Collection>(_ order: Rows,
        metadata: (String, String) -> NativePlayerRow?, includeExtra: (String) -> Bool = { _ in false })
    where Rows.Element == (entryId: String, trackId: String) {
        var available = Dictionary(upcoming.enumerated().map { ($0.element.id, $0.offset) },
                                   uniquingKeysWith: { first, _ in first })
        var output: [NativePlayerRow] = []
        output.reserveCapacity(order.count)
        var previous = (entryId: entryId, trackId: trackId)
        func appendPlanned(_ i: Int) {
            let row = upcoming[i]
            let preceded = i == 0 ? (entryId, trackId) : (upcoming[i - 1].id, upcoming[i - 1].trackId)
            if preceded == previous {
                output.append(row)
            } else {
                output.append(NativePlayerRow(id: row.id, trackId: row.trackId, title: row.title, artist: row.artist,
                                              automix: false, cover: row.cover, artwork: row.artwork))
            }
        }
        for entry in order {
            if let i = available.removeValue(forKey: entry.entryId), upcoming[i].trackId == entry.trackId {
                appendPlanned(i)
            } else if let row = metadata(entry.entryId, entry.trackId) {
                output.append(row)
            }
            previous = entry
        }
        // Ordinary queues may still have prepared extras from the manifest.
        // Wave uses the default predicate, excluding all such extras.
        for (i, row) in upcoming.enumerated() where available[row.id] == i && includeExtra(row.trackId) {
            appendPlanned(i)
            previous = (row.id, row.trackId)
        }
        upcoming = output
    }

    /// The «Далее» pill; nil hides it.
    var nextLabel: String? {
        if blending { return "Уже входит в микс" }
        guard let next = upcoming.first else { return nil }
        return next.automix ? "AutoMix · далее «\(next.title)»" : "Далее: \(next.title)"
    }

    /// Prepared tracks after the audible one, then the manifest items not prepared yet.
    static func queue(current: String, prepared: [[String: Any]], manifest: [[String: Any]]) -> [NativePlayerRow] {
        var covers: [String: String] = [:], artworks: [String: String] = [:]
        for item in manifest {
            guard let id = item["entryId"] as? String else { continue }
            if let text = item["coverUrl"] as? String, text.hasPrefix("https://") || text.hasPrefix("/api/") { covers[id] = text }
            if let embedded = item["artwork"] as? [String: Any], let base64 = embedded["base64"] as? String { artworks[id] = base64 }
        }
        var rows: [NativePlayerRow] = [], seen: Set<String> = [current]
        func add(_ item: [String: Any], automix: Bool) {
            guard let id = item["entryId"] as? String, !id.isEmpty, seen.insert(id).inserted else { return }
            rows.append(NativePlayerRow(id: id, trackId: item["trackId"] as? String ?? "", title: item["title"] as? String ?? "", artist: item["artist"] as? String ?? "",
                                        automix: automix, mixLabel: automix ? Self.mixLabel(item) : nil, plannedStyle: Self.plannedStyle(item), cover: covers[id], artwork: artworks[id]))
        }
        for track in prepared { add(track, automix: track["transition"] != nil) }
        // The manifest can still list tracks that were played since it was sent.
        let tail = manifest.lastIndex { seen.contains($0["entryId"] as? String ?? "") }.map { $0 + 1 } ?? 0
        for item in manifest[tail...] { add(item, automix: false) }
        return rows
    }
}

/// Keep only the current projection. Planning and cover changes still
/// invalidate it even when both the recorded queue and the clock are unchanged.
struct NativeUpcomingCache {
    private struct Key: Equatable {
        let source: ObjectIdentifier?
        let revision: UInt
        let waveRevision: UInt?
        let waveIndex: Int?
        let entry: String
        let track: String
        let planned: [NativePlayerRow]
    }
    private var key: Key?
    private var result: [NativePlayerRow] = []

    mutating func rows(for state: NativePlayerState, source: AnyObject?, revision: UInt,
                       waveRevision: UInt?, waveIndex: Int?,
                       build: (inout NativePlayerState) -> Void) -> [NativePlayerRow] {
        let input = Key(source: source.map(ObjectIdentifier.init), revision: revision,
                        waveRevision: waveRevision, waveIndex: waveIndex,
                        entry: state.entryId, track: state.trackId, planned: state.upcoming)
        if key == input { return result }
        var projected = state
        build(&projected)
        key = input
        result = projected.upcoming
        return result
    }
}

/// GeometryReader supplies the safe rectangle after the player's outer padding.
/// Reserve the two 44pt artwork controls and all five transport hit targets.
struct NativePartyLayout {
    let controlsWidth: CGFloat
    let gap: CGFloat
    let artwork: CGFloat
    let lyricsWidth: CGFloat
    let lyricsHeight: CGFloat
    let lyricSize: CGFloat

    init(size: CGSize) {
        let width = max(0, size.width)
        gap = width < 670 ? 16 : 28
        controlsWidth = min(336, max(232, (width * 0.405).rounded(.down)))
        lyricsWidth = max(0, width - gap - controlsWidth)
        lyricsHeight = max(0, size.height - 44)
        artwork = min(controlsWidth - 96, max(56, size.height - 184))
        lyricSize = min(40, max(26, (lyricsWidth / 11.5).rounded(.down)))
    }
}

enum NativePlayerTime {
    static func text(_ seconds: Double) -> String {
        let s = seconds.isFinite ? Int(min(max(0, seconds), 360_000)) : 0
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
    }
}

/// One coherent mini-player update even if position, duration and blend all change.
struct NativeMiniProgressSample: Equatable {
    var position = 0.0
    var duration = 0.0
    var blending = false

    func updating(_ state: NativePlayerState) -> Self? {
        guard state.blending != blending || abs(state.position - position) >= 0.25 ||
                state.duration != duration || (state.position == 0) != (position == 0) else { return nil }
        return Self(position: state.position, duration: state.duration, blending: state.blending)
    }
}

/// Foundation-only sleep decisions; gain is separate from the user's saved volume.
struct NativeSleepStep {
    let remaining: Int
    let entryId: String
    let gain: Double
    let finished: Bool
    static func fade(seconds: Double) -> Double { seconds.isFinite ? min(1, max(0, seconds / 5)) : 1 }
    static func evaluate(remaining: Int, entryId: String, state: NativePlayerState) -> Self {
        let left = remaining - (state.entryId != entryId ? 1 : 0)
        let finished = !state.active || left <= 0 || (left == 1 && state.blending)
        let end = state.mixStart ?? state.duration
        let gain = finished ? 0 : left == 1 && state.playing && end > 0 ? fade(seconds: end - state.position) : 1
        return Self(remaining: max(0, left), entryId: state.entryId, gain: gain, finished: finished)
    }
}

/// A waveform is a rendering option, independent of AutoMix analysis.
struct NativeWaveformRequest: Equatable {
    let recording: String
    let revision: UInt

    init?(recording: String, enabled: Bool, active: Bool, revision: UInt) {
        guard enabled, active, !recording.isEmpty, recording != ".", recording != ".." else { return nil }
        self.recording = recording
        self.revision = revision
    }
}

/// Scoped to one player. Read and written by the scrubber on the main actor.
final class NativeWaveformCache {
    private var cache: [String: [Double]] = [:]
    private var order: [String] = []

    subscript(_ recording: String) -> [Double]? { cache[recording] }

    func store(_ values: [Double], recording: String) -> [Double] {
        let sample = Self.downsamplePeaks(values.filter { $0.isFinite && $0 >= 0 }, targetBars: 72)
        guard !sample.isEmpty else { return [] }
        cache[recording] = sample
        order.removeAll { $0 == recording }
        order.append(recording)
        if order.count > 40 { cache.removeValue(forKey: order.removeFirst()) }
        return sample
    }

    private static func downsamplePeaks(_ input: [Double], targetBars: Int) -> [Double] {
        guard !input.isEmpty, targetBars > 0 else { return [] }
        if input.count <= targetBars {
            let peakMax = max(0.001, input.max() ?? 1)
            return input.map { min(1, max(0.08, $0 / peakMax)) }
        }
        var out: [Double] = []
        out.reserveCapacity(targetBars)
        let step = Double(input.count) / Double(targetBars)
        var maxPeak = 0.001
        for i in 0..<targetBars {
            let lo = min(input.count - 1, Int(Double(i) * step))
            let hi = min(input.count, max(lo + 1, Int(Double(i + 1) * step)))
            var m = 0.0
            for j in lo..<hi { if input[j] > m { m = input[j] } }
            out.append(m)
            if m > maxPeak { maxPeak = m }
        }
        return out.map { min(1, max(0.08, $0 / maxPeak)) }
    }
}
