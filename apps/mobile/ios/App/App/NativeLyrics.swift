import Foundation
import CryptoKit

/// One sample for both karaoke and the seek bar. Local host and Station supply
/// independent timestamps so polling the phone never restarts a remote sample.
struct NativePlaybackAnchor: Equatable {
    let position: Double
    let rate: Double
    let uptime: TimeInterval

    init(position: Double, rate: Double, uptime: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        self.position = position
        self.rate = rate
        self.uptime = uptime
    }

    init(position: Double, playing: Bool, host: [String: Any]) {
        let advancing = playing && host["streamStarved"] as? Bool != true
        self.init(position: position, rate: advancing ? (host["playbackRate"] as? Double ?? 1) : 0,
                  uptime: host["sampleUptime"] as? Double ?? ProcessInfo.processInfo.systemUptime)
    }

    func projected(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Double {
        position + max(0, now - uptime) * rate
    }
}

/// Identical timestamps still represent different commands. Only a valid
/// sample requested after this command completed may clear the target.
struct NativePlayerSeek {
    let id = UUID()
    let entry: String
    let time: Double

    func resolved(entry current: String, after command: UUID?) -> Bool {
        current != entry || command == id
    }
}

/// Single karaoke word span with exact start/end timestamps (seconds).
struct NativeLyricWord: Equatable {
    let time: Double
    let end: Double
    let text: String
}

/// One displayed lyric line and optional word-level timings (Whisper).
struct NativeLyricLine: Equatable {
    let time: Double
    let text: String
    let words: [NativeLyricWord]

    init(time: Double, text: String, words: [NativeLyricWord] = []) {
        self.time = time
        self.text = text
        self.words = words
    }

    /// Use the displayed spelling, including all spaces, as TextKit's source.
    /// A line cue alone never implies any word timestamps.
    func displayWords(next: Double?, duration: Double) -> [NativeLyricWord] {
        guard !words.isEmpty, words.count <= 128 else { return [] }
        let limit = next ?? (duration > time ? duration : .infinity)
        var aligned: [NativeLyricWord] = []
        var start = text.startIndex
        var previous = -Double.infinity
        func hasLetters(_ gap: Substring) -> Bool {
            gap.contains(where: { $0.isLetter || $0.isNumber })
        }
        for (index, word) in words.enumerated() {
            let token = word.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard word.time.isFinite, word.end.isFinite, word.end > word.time,
                  word.time >= previous, word.time < limit, word.end > time,
                  !token.isEmpty, !token.contains(where: \.isWhitespace),
                  let match = text.range(of: token, range: start..<text.endIndex),
                  !hasLetters(text[start..<match.lowerBound]) else { return [] }
            let end = index == words.count - 1 ? text.endIndex : match.upperBound
            guard !hasLetters(text[match.upperBound..<end]) else { return [] }
            aligned.append(NativeLyricWord(time: word.time, end: word.end, text: String(text[start..<end])))
            previous = word.time
            start = end
        }
        return aligned
    }
}

extension NativeLyricWord {
    /// One brightness for the entire word, including every wrapped fragment.
    /// The cue starts the fade. Never light an upcoming word during a gap.
    func emphasis(at time: Double, reduced: Bool) -> Double {
        guard time >= self.time else { return 0 }
        let finished = 0.38
        guard time < end else { return finished }
        if reduced { return 1 }
        let span = end - self.time
        let attack = min(0.14, span * 0.35)
        let elapsed = time - self.time
        func smooth(_ x: Double) -> Double { x * x * (3 - 2 * x) }
        if elapsed < attack { return smooth(elapsed / attack) }
        let progress = (elapsed - attack) / (span - attack)
        return 1 - (1 - finished) * smooth(progress * progress)
    }
}

/// Reconcile small host timing corrections continuously. Explicit seeks,
/// offsets, rate changes, pauses and large jumps are always immediate.
struct NativeLyricMotionClock {
    let anchor: NativePlaybackAnchor
    private let correction: Double
    private let received: TimeInterval

    init(anchor: NativePlaybackAnchor, previous: Self?, at now: TimeInterval) {
        self.anchor = anchor
        received = now
        let delta = (previous?.time(at: now) ?? 0) - anchor.projected(at: now)
        correction = previous?.anchor.rate == anchor.rate && anchor.rate > 0 &&
            abs(delta) <= min(0.065, 0.10 * anchor.rate) ? delta : 0
    }

    func time(at now: TimeInterval) -> Double {
        anchor.projected(at: now) + correction * max(0, 1 - max(0, now - received) / 0.16)
    }
}

/// Prepare verified word spans and their boundaries once per loaded line.
struct NativeLyricTiming {
    let words: [NativeLyricWord]
    private let boundaries: [Double]

    init(_ line: NativeLyricLine, next: Double?, duration: Double) {
        words = line.displayWords(next: next, duration: duration)
        boundaries = words.flatMap { [$0.time, $0.end] }.sorted()
    }

    func phase(at time: Double) -> Double { sample(at: time).phase }

    func sample(at time: Double) -> (phase: Double, next: Double?) {
        var lower = 0, upper = boundaries.count
        while lower < upper {
            let mid = lower + (upper - lower) / 2
            if boundaries[mid] <= time { lower = mid + 1 } else { upper = mid }
        }
        return (lower == 0 ? -.infinity : boundaries[lower - 1],
                lower == boundaries.count ? nil : boundaries[lower])
    }
}

struct NativeLyricFrame {
    let index: Int
    let phase: Double
    let deadline: TimeInterval?

    static func scrollDuration(lines: [NativeLyricLine], index: Int, rate: Double) -> Double {
        guard index >= 0, index + 1 < lines.count, rate > 0 else { return 0.38 }
        // Finish following this line before a quick subsequent cue interrupts it.
        return min(0.38, max(0, lines[index + 1].time - lines[index].time) * 0.8 / rate)
    }

    static func animateScroll(from previous: Int?, to next: Int, seeking: Bool, reduceMotion: Bool) -> Bool {
        guard !reduceMotion, !seeking, let previous else { return false }
        return next == previous + 1
    }
}

/// Shared by the portrait and landscape presentations of the same recording.
struct NativeLyricsDisplay {
    let recording: String
    var result: NativeLyricsResult
    let timings: [NativeLyricTiming]
    let attribution: String?

    static func prepare(_ result: NativeLyricsResult, recording: String, duration: Double) async -> Self {
        let lines = result.lines
        let timings = lines.indices.map { i in
            NativeLyricTiming(lines[i], next: i + 1 < lines.count ? lines[i + 1].time : nil, duration: duration)
        }
        return Self(recording: recording, result: result, timings: timings,
                    attribution: credit(result, timings: timings))
    }

    /// Describe the cues actually rendered, including rejected or incomplete word alignments.
    private static func credit(_ lyrics: NativeLyricsResult, timings: [NativeLyricTiming]) -> String? {
        guard lyrics.status != "none" || lyrics.hasWordTimings else { return nil }
        var parts = [String]()
        switch lyrics.source {
        case "file": parts.append("Из файла рядом с треком")
        case "tag": parts.append("Из тегов аудиофайла")
        case "edit": parts.append("Текст изменён вручную")
        case "lrclib": parts.append("Текст: LRCLIB")
        case "yandex": parts.append("Текст: Яндекс Музыка")
        case "lyrics.ovh": parts.append("Текст: lyrics.ovh")
        case "netease": parts.append("Текст: NetEase")
        case nil where lyrics.hasWordTimings: parts.append("Текст распознан локально (Whisper)")
        default: break
        }
        if let match = lyrics.matched, !match.title.isEmpty {
            parts.append(match.artist.isEmpty ? match.title : "\(match.artist) — \(match.title)")
        }
        if lyrics.status == "synced", lyrics.lines.indices.contains(where: {
            !lyrics.lines[$0].text.isEmpty && timings[$0].words.isEmpty
        }) {
            parts.append(timings.contains { !$0.words.isEmpty } ? "Подсветка по словам и строкам" : "Подсветка по строкам")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// Only a new line or a colour boundary changes the labels. Read the
    /// host projection afresh after every wake, including late wakes and
    /// corrections, rather than adding elapsed ticks or replaying old cues.
    func frame(anchor: NativePlaybackAnchor, at uptime: TimeInterval,
               offset: Double = 0, seek: Double? = nil, linesOnly: Bool = false) -> NativeLyricFrame {
        let time = (seek ?? anchor.projected(at: uptime)) + offset
        let index = result.activeIndex(at: time)
        let word = index >= 0 && !linesOnly ? timings[index].sample(at: time) : nil
        let nextLine = index + 1 < result.lines.count ? result.lines[index + 1].time : Double.infinity
        let boundary = min(nextLine, word?.next ?? .infinity)
        let deadline = anchor.rate > 0 && seek == nil
            ? max(uptime, anchor.uptime) + (boundary - time) / anchor.rate : Double.infinity
        return NativeLyricFrame(index: index, phase: word?.phase ?? -.infinity,
                                deadline: deadline.isFinite ? deadline : nil)
    }

    func canSeek(currentRecording: String, stationChangedTrack: Bool) -> Bool {
        !stationChangedTrack && currentRecording == recording
    }
}

/// What LRCLIB matched, so the listener can judge a wrong match.
struct NativeLyricMatched: Equatable {
    let title: String
    let artist: String
    let duration: Double?
}

/// Native representation of song lyrics (LRCLIB, local sidecar .lrc/.txt, or Whisper word timings).
/// Foundation-only (covered by standalone `swiftc` self-checks).
struct NativeLyricsResult: Equatable {
    let status: String // "synced" | "plain" | "none"
    let lines: [NativeLyricLine]
    let plain: String
    let source: String? // See the embedded server's Lyrics.source contract.
    let matched: NativeLyricMatched?
    var offsetMs: Double

    var hasWordTimings: Bool { lines.contains { !$0.words.isEmpty } }

    /// Last cue at or before the clock, including repeated timestamps.
    func activeIndex(at seconds: Double) -> Int {
        var lower = 0, upper = lines.count
        while lower < upper {
            let mid = lower + (upper - lower) / 2
            if lines[mid].time <= seconds { lower = mid + 1 } else { upper = mid }
        }
        return lower - 1
    }

    static let none = NativeLyricsResult(status: "none", lines: [], plain: "", source: nil, matched: nil, offsetMs: 0)

    init(status: String, lines: [NativeLyricLine], plain: String, source: String?, matched: NativeLyricMatched? = nil, offsetMs: Double = 0) {
        self.status = status
        self.lines = lines.sorted { $0.time < $1.time }
        self.plain = plain
        self.source = source
        self.matched = matched
        self.offsetMs = offsetMs
    }

    init(dictionary value: [String: Any]) {
        let rawStatus = value["status"] as? String ?? "none"
        status = ["synced", "plain", "none"].contains(rawStatus) ? rawStatus : "none"
        plain = value["plain"] as? String ?? ""
        source = value["source"] as? String
        if let m = value["matched"] as? [String: Any],
           let title = m["title"] as? String,
           let artist = m["artist"] as? String {
            matched = NativeLyricMatched(title: title, artist: artist, duration: (m["duration"] as? NSNumber)?.doubleValue)
        } else {
            matched = nil
        }
        let wordLines = value["wordLines"] as? [[String: Any]]
        let rawLines = wordLines.flatMap { $0.isEmpty ? nil : $0 } ?? value["lines"] as? [[String: Any]] ?? []
        lines = rawLines.compactMap { line in
            guard let t = (line["t"] as? NSNumber)?.doubleValue, t.isFinite,
                  let text = line["text"] as? String else { return nil }
            let words: [NativeLyricWord] = (line["words"] as? [[String: Any]] ?? []).compactMap { word in
                guard let wt = (word["t"] as? NSNumber)?.doubleValue, wt.isFinite,
                      let we = (word["end"] as? NSNumber)?.doubleValue, we.isFinite,
                      let wtext = word["text"] as? String else { return nil }
                return NativeLyricWord(time: wt, end: we, text: wtext)
            }
            return NativeLyricLine(time: t, text: text, words: words)
        }.sorted { $0.time < $1.time }
        offsetMs = (value["offsetMs"] as? NSNumber)?.doubleValue ?? 0
    }

    func toDictionary() -> [String: Any] {
        var out: [String: Any] = [
            "status": status,
            "plain": plain,
            "lines": lines.map { line -> [String: Any] in
                var entry: [String: Any] = ["t": line.time, "text": line.text]
                if !line.words.isEmpty {
                    entry["words"] = line.words.map { ["t": $0.time, "end": $0.end, "text": $0.text] as [String: Any] }
                }
                return entry
            },
        ]
        if let source { out["source"] = source }
        if let matched {
            var m: [String: Any] = ["title": matched.title, "artist": matched.artist]
            if let duration = matched.duration { m["duration"] = duration }
            out["matched"] = m
        }
        return out
    }
}

/// Pure parsing, LRC handling, title cleaning and confidence scoring matching `apps/server/src/lyrics.ts`
/// and `apps/server/src/public/match.ts`.
enum NativeLyricsParser {
    private static let alternateTags: Set<String> = [
        "slowed", "sped-up", "reverb", "nightcore", "remix", "mashup",
        "live", "acoustic", "instrumental", "karaoke", "cover",
        "bass-boosted", "8d", "demo", "extended",
    ]

    private static let tagRules: [(String, NSRegularExpression)] = {
        let defs: [(String, String)] = [
            ("slowed", #"\bslowed\b|замедл"#),
            ("sped-up", #"\bsped\s*up\b|\bspeed\s*up\b|ускор"#),
            ("reverb", #"\breverb\b|ревер"#),
            ("nightcore", #"\bnightcore\b"#),
            ("remix", #"\bremix\b|\brmx\b|\bflip\b|\bbootleg\b|ремикс"#),
            ("mashup", #"\bmash\s*-?up\b|мэшап"#),
            ("live", #"\blive\b|концерт|живое исполнение|лайв"#),
            ("acoustic", #"\bacoustic\b|акустик"#),
            ("instrumental", #"\binstrumental\b|\bminus\b|минусовк|инструментал"#),
            ("karaoke", #"\bkaraoke\b|караоке"#),
            ("cover", #"\bcover\b|кавер"#),
            ("remaster", #"\bremaster(ed)?\b|ремастер"#),
            ("extended", #"\bextended\b|\bext\.? mix\b"#),
            ("radio-edit", #"\bradio\s*(edit|version)\b"#),
            ("clean", #"\bclean\b|\bcensored\b|без мата|цензур"#),
            ("uncensored", #"\buncensored\b|\bdirty\b|без цензуры"#),
            ("demo", #"\bdemo\b|демо"#),
            ("bass-boosted", #"bass\s*boost"#),
            ("8d", #"\b8d\b"#),
        ]
        return defs.compactMap { tag, pattern in
            guard let re = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { return nil }
            return (tag, re)
        }
    }()

    private static let lrcOffsetRegex = try! NSRegularExpression(pattern: #"\[offset:\s*([+-]?\d+)\s*\]"#, options: .caseInsensitive)
    private static let lrcStampRegex = try! NSRegularExpression(pattern: #"\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]"#)
    private static let lrcWordRegex = try! NSRegularExpression(pattern: #"<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>"#)
    private static let lrcTagStripRegex = try! NSRegularExpression(pattern: #"\[[^\]]*\]"#)
    private static let cleanTitleRegex = try! NSRegularExpression(
        pattern: #"[(\[](?:official\s*(?:music\s*)?(?:video|audio|clip|lyric video)|lyrics?|lyric video|hd|hq|4k|audio|video|клип|премьера[^)\]]*)[)\]]"#,
        options: .caseInsensitive
    )
    private static let multiSpaceRegex = try! NSRegularExpression(pattern: #"\s{2,}"#)
    private static let featRegex = try! NSRegularExpression(pattern: #"\b(featuring|feat\.?|ft\.?)\b"#, options: .caseInsensitive)
    private static let nonWordRegex = try! NSRegularExpression(pattern: #"[^\p{L}\p{N}]+"#)
    private static let artistSplitRegex = try! NSRegularExpression(pattern: #",|&| feat\.? | ft\.? "#, options: .caseInsensitive)

    /// Parses LRC: `[mm:ss.xx]` lines, several stamps per line, `[offset:+/-ms]`.
    static func parseLrc(_ text: String) -> [NativeLyricLine] {
        let full = NSRange(text.startIndex..., in: text)
        var offsetSeconds = 0.0
        if let match = lrcOffsetRegex.firstMatch(in: text, range: full),
           let range = Range(match.range(at: 1), in: text),
           let ms = Double(text[range]) {
            offsetSeconds = ms / 1000.0
        }

        func timestamp(_ mark: NSTextCheckingResult, in text: String) -> Double? {
            guard let minutes = Range(mark.range(at: 1), in: text), let seconds = Range(mark.range(at: 2), in: text),
                  let min = Double(text[minutes]), let sec = Double(text[seconds].replacingOccurrences(of: ":", with: ".")) else { return nil }
            return min * 60 + sec
        }
        var entries: [(index: Int, line: NativeLyricLine)] = []
        var counter = 0
        for rawLine in text.components(separatedBy: .newlines) {
            let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
            let nsRange = NSRange(line.startIndex..., in: line)
            let matches = lrcStampRegex.matches(in: line, range: nsRange)
            guard let first = matches.first, let original = timestamp(first, in: line) else { continue }
            let body = lrcTagStripRegex.stringByReplacingMatches(in: line, range: nsRange, withTemplate: "")
            let bodyRange = NSRange(body.startIndex..., in: body)
            let markers = lrcWordRegex.matches(in: body, range: bodyRange)
            let text = lrcWordRegex.stringByReplacingMatches(in: body, range: bodyRange, withTemplate: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            for m in matches {
                guard let time = timestamp(m, in: line) else { continue }
                let shift = time - original - offsetSeconds
                var words: [NativeLyricWord] = zip(markers, markers.dropFirst()).compactMap { marker, next in
                    guard let start = timestamp(marker, in: body), let end = timestamp(next, in: body),
                          let range = Range(NSRange(location: NSMaxRange(marker.range),
                              length: next.range.location - NSMaxRange(marker.range)), in: body) else { return nil }
                    let word = String(body[range]), t = max(0, start + shift), e = max(0, end + shift)
                    guard e > t, !word.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
                    return NativeLyricWord(time: t, end: e, text: word)
                }
                // Some enhanced LRC files timestamp each start but omit the
                // closing marker. Estimate only that tail, never earlier starts.
                if !words.isEmpty, words.count == markers.count - 1, let last = markers.last,
                   let range = Range(last.range, in: body), let start = timestamp(last, in: body) {
                    let tail = String(body[range.upperBound...])
                    if !tail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        let t = max(0, start + shift)
                        words.append(NativeLyricWord(time: t, end: t + 0.62, text: tail))
                    }
                }
                let complete = words.map(\.text).joined().trimmingCharacters(in: .whitespacesAndNewlines) == text
                entries.append((counter, NativeLyricLine(time: max(0, time - offsetSeconds), text: text,
                    words: complete ? words : [])))
                counter += 1
            }
        }
        return entries
            .sorted { $0.line.time == $1.line.time ? $0.index < $1.index : $0.line.time < $1.line.time }
            .map { $0.line }
    }

    /// Removes upload decorations ("Official Video", "Lyrics", "HD") while preserving version words.
    static func cleanTitle(_ title: String) -> String {
        let r1 = NSRange(title.startIndex..., in: title)
        let stripped = cleanTitleRegex.stringByReplacingMatches(in: title, range: r1, withTemplate: "")
        let r2 = NSRange(stripped.startIndex..., in: stripped)
        return multiSpaceRegex.stringByReplacingMatches(in: stripped, range: r2, withTemplate: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func primaryArtist(_ artist: String) -> String {
        let range = NSRange(artist.startIndex..., in: artist)
        let marked = artistSplitRegex.stringByReplacingMatches(in: artist, range: range, withTemplate: "\n")
        return marked.components(separatedBy: "\n").first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    static func normalizeMatchText(_ text: String) -> String {
        let nfkc = (text as NSString).precomposedStringWithCompatibilityMapping
            .lowercased()
            .replacingOccurrences(of: "ё", with: "е")
        let r1 = NSRange(nfkc.startIndex..., in: nfkc)
        let withFeat = featRegex.stringByReplacingMatches(in: nfkc, range: r1, withTemplate: " feat ")
        let r2 = NSRange(withFeat.startIndex..., in: withFeat)
        return nonWordRegex.stringByReplacingMatches(in: withFeat, range: r2, withTemplate: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func versionLabels(_ title: String) -> Set<String> {
        let range = NSRange(title.startIndex..., in: title)
        var labels = Set<String>()
        for (tag, regex) in tagRules where regex.firstMatch(in: title, range: range) != nil {
            labels.insert(tag)
        }
        return labels
    }

    private static func tokens(_ text: String) -> [String] {
        normalizeMatchText(text)
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
            .filter { !$0.isEmpty && $0 != "feat" }
    }

    static func matchConfidence(targetTitle: String, targetArtist: String, targetDuration: Double,
                                candTitle: String, candArtist: String, candDuration: Double?) -> Double {
        let tt = tokens(targetTitle)
        let ct = Set(tokens(candTitle))
        let ta = tokens(targetArtist)
        let ca = Set(tokens(candArtist)).union(ct)
        let titleCover = tt.isEmpty ? 0.0 : Double(tt.filter { ct.contains($0) }.count) / Double(tt.count)
        let artistCover = ta.isEmpty ? 0.5 : Double(ta.filter { ca.contains($0) }.count) / Double(ta.count)
        var score = titleCover * 0.55 + artistCover * 0.30
        if targetDuration > 0, let cd = candDuration, cd > 0 {
            let diff = abs(targetDuration - cd)
            if diff <= 3 { score += 0.15 }
            else if diff <= 8 { score += 0.08 }
            else if diff > 30 { score -= 0.25 }
        } else {
            score += 0.05
        }
        let wanted = versionLabels(targetTitle)
        for tag in versionLabels(candTitle) where alternateTags.contains(tag) && !wanted.contains(tag) {
            score -= 0.30
        }
        return max(0.0, min(1.0, score))
    }

    /// Reads real local Whisper timestamps (`whisper-words-1`); never estimates word timings from line duration.
    static func parseWhisperLyrics(_ raw: [String: Any], duration: Double) -> [NativeLyricLine]? {
        guard raw["version"] as? String == "whisper-words-1",
              let wordsRaw = raw["words"] as? [[String: Any]],
              let linesRaw = raw["lines"] as? [[String: Any]],
              !wordsRaw.isEmpty else { return nil }
        struct W { let start, end: Double; let word: String }
        var words: [W] = []
        var prevStart = -Double.infinity
        for item in wordsRaw {
            guard let start = (item["start"] as? NSNumber)?.doubleValue,
                  let end = (item["end"] as? NSNumber)?.doubleValue,
                  let word = item["word"] as? String,
                  start.isFinite, end.isFinite, start >= 0, end > start, end <= duration + 1,
                  !word.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  start >= prevStart else { return nil }
            prevStart = start
            words.append(W(start: start, end: end, word: word))
        }
        var out: [NativeLyricLine] = []
        for seg in linesRaw {
            guard let start = (seg["start"] as? NSNumber)?.doubleValue,
                  let end = (seg["end"] as? NSNumber)?.doubleValue,
                  let text = seg["text"] as? String,
                  start.isFinite, end.isFinite, start >= 0, end > start, end <= duration + 1 else { return nil }
            let lineWords = words
                .filter { $0.start >= start - 0.01 && $0.end <= end + 0.01 }
                .map { NativeLyricWord(time: $0.start, end: $0.end, text: $0.word) }
            if !lineWords.isEmpty {
                out.append(NativeLyricLine(time: start, text: text, words: lineWords))
            }
        }
        return out
    }

    /// Reads a `.lrc`, `.LRC` or `.txt` file next to a local audio file (max 1 MiB).
    static func sidecarLyrics(audioFile: URL) -> NativeLyricsResult? {
        let base = audioFile.deletingPathExtension().path
        let fm = FileManager.default
        for ext in [".lrc", ".LRC", ".txt"] {
            let path = base + ext
            guard let attrs = try? fm.attributesOfItem(atPath: path),
                  let size = (attrs[.size] as? NSNumber)?.intValue,
                  size <= (1 << 20),
                  let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
                  let text = String(data: data, encoding: .utf8) else { continue }
            let lines = ext.lowercased() == ".lrc" ? parseLrc(text) : []
            let plain = lines.isEmpty ? text : lines.map(\.text).joined(separator: "\n")
            return NativeLyricsResult(
                status: lines.isEmpty ? "plain" : "synced",
                lines: lines,
                plain: plain,
                source: "file"
            )
        }
        return nil
    }
}

/// Local timing edits are immediate. Serialize their best-effort server copy
/// per recording, coalescing taps while a PUT is pending. A different song
/// never waits for this one. Going offline discards unsent copies.
@MainActor final class NativeLyricsOffsetWriter {
    static let shared = NativeLyricsOffsetWriter()
    private struct Edit: Equatable {
        let value: Int
        let path: String?
    }
    private var pending: [String: Edit] = [:]

    func submit(_ value: Int, recording: String, path: String?,
                send: @escaping @MainActor (String, Int) async -> Void) {
        guard path != nil || pending[recording] != nil else { return }
        let edit = Edit(value: value, path: path)
        guard pending.updateValue(edit, forKey: recording) == nil else { return }
        Task { @MainActor in
            defer { pending[recording] = nil }
            while let next = pending[recording], let path = next.path {
                await send(path, next.value)
                if pending[recording] == next { return }
            }
        }
    }
}

/// Native LRCLIB + local cache + sidecar lyrics service (no WebView / JSC dependency).
final class NativeLyricsService {
    struct Failure: LocalizedError {
        let message: String
        var status: Int? = nil
        var retryAfterSeconds: Int? = nil
        var errorDescription: String? { message }
    }

    static func refusal(_ status: Int, retryAfterSeconds: Int? = nil) -> Failure {
        let message: String
        switch status {
        case 429: message = "Слишком много запросов текста. Попробуйте позже."
        case 408, 504: message = "Сервис текстов не ответил. Попробуйте чуть позже."
        case 401, 403: message = "Сервис текстов отклонил запрос."
        default: message = "Сервис текстов временно недоступен. Повторите попытку."
        }
        let delay = [429, 503].contains(status) ? retryAfterSeconds : nil
        return Failure(message: message, status: status, retryAfterSeconds: delay ?? (status == 429 ? 12 : nil))
    }

    typealias Fetch = (_ request: URLRequest) async throws -> (Int, Data)

    private static let userAgent = "MORA/0.1 (iOS native music player)"
    private static let noneTTL: TimeInterval = 24 * 3600
    static let maxResponseBytes = 2 << 20
    private static let totalDeadlineSeconds: TimeInterval = 12

    private struct RequestKey: Hashable {
        let recording: String
        let file: URL?
    }
    private final class InFlightJob {
        let refresh: Bool
        var task: Task<Void, Never>?
        var waiters: [UUID: CheckedContinuation<NativeLyricsResult, Error>] = [:]
        init(refresh: Bool) { self.refresh = refresh }
    }

    private let fetch: Fetch
    private let defaults: UserDefaults
    private let lock = NSLock()
    private var fixtures: [String: NativeLyricsResult] = [:]
    private var inFlight: [RequestKey: InFlightJob] = [:]
    // Never hold the waiter lock over filesystem work or task cancellation.
    private let diskLock = NSLock()

    private var cooldown: (until: TimeInterval, error: Failure)?
    private let uptime: () -> TimeInterval

    init(fetch: @escaping Fetch, defaults: UserDefaults = .standard,
         uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.fetch = fetch
        self.defaults = defaults
        self.uptime = uptime
    }

    private func locked<T>(_ work: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return work()
    }

    func installFixture(_ trackId: String, _ result: NativeLyricsResult) {
        locked { fixtures[trackId] = result }
    }

    func removeFixtures() {
        locked { fixtures.removeAll() }
    }

    func fixture(for trackId: String) -> NativeLyricsResult? {
        locked { fixtures[trackId] }
    }

    static func cacheKey(for id: String) -> String {
        // Preserve offsets and offline files for existing library UUIDs.
        // Arbitrary external IDs can differ only by punctuation or a long suffix.
        if UUID(uuidString: id) != nil {
            return id.replacingOccurrences(of: "-", with: "_")
        }
        if id.utf8.count <= 64, !id.isEmpty, id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) {
            return id
        }
        return "native-" + SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func savedOffsetMs(for trackId: String) -> Double {
        let key = "mora.lyricsOffset." + Self.cacheKey(for: trackId)
        return min(30_000, max(-30_000, defaults.double(forKey: key)))
    }

    func saveOffsetMs(_ ms: Double, for trackId: String) {
        let key = "mora.lyricsOffset." + Self.cacheKey(for: trackId)
        let clamped = min(30_000, max(-30_000, ms.rounded()))
        defaults.set(clamped, forKey: key)
    }

    static func lookupPath(_ id: String, refresh: Bool) throws -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        guard !id.isEmpty, id != ".", id != "..", let encoded = id.addingPercentEncoding(withAllowedCharacters: allowed)
        else { throw Failure(message: "Трек недоступен") }
        return "/api/tracks/\(encoded)/lyrics" + (refresh ? "?refresh=1" : "")
    }

    static func serverResult(_ raw: [String: Any]) throws -> NativeLyricsResult {
        let result = NativeLyricsResult(dictionary: raw)
        switch raw["status"] as? String {
        case "none": return .none
        case "synced" where !result.lines.isEmpty: return result
        case "plain" where !result.plain.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty: return result
        default: throw Failure(message: "Не удалось прочитать ответ сервиса текстов. Повторите попытку.")
        }
    }

    /// Loads cached/sidecar/server/LRCLIB lyrics. The embedded server already
    /// searches LRCLIB. A confirmed miss differs from a missing local route.
    func load(trackId: String, title: String, artist: String, album: String = "", duration: Double,
              refresh: Bool = false, audioFile: URL? = nil, cacheDir: URL? = nil, localOnly: Bool = false,
              yandexFallback: (@Sendable () async throws -> NativeLyricsResult?)? = nil) async throws -> NativeLyricsResult {
        try Task.checkCancellation()
        if let hit = fixture(for: trackId) {
            var copy = hit
            copy.offsetMs = savedOffsetMs(for: trackId)
            return copy
        }
        guard !trackId.isEmpty else { throw Failure(message: "Трек недоступен") }

        let key = Self.cacheKey(for: trackId)
        let offset = savedOffsetMs(for: trackId)
        let cacheFile = cacheDir?.appendingPathComponent("\(key).json")
        let jobKey = RequestKey(recording: trackId, file: cacheFile)

        if localOnly || (!refresh && !locked({ inFlight[jobKey]?.refresh == true })),
           let cacheFile, let cached = readCached(file: cacheFile) {
            var result = cached
            result.offsetMs = offset
            return result
        }

        // An offline miss must neither join an online request nor cache an empty response.
        if localOnly {
            var result = audioFile.flatMap { NativeLyricsParser.sidecarLyrics(audioFile: $0) } ?? .none
            result.offsetMs = offset
            return result
        }

        let waiterID = UUID()
        var result: NativeLyricsResult = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { waiter in
                var cancelled = false
                let superseded = locked { () -> Task<Void, Never>? in
                    guard !Task.isCancelled else { cancelled = true; return nil }
                    let previous = inFlight[jobKey]
                    if let previous, !refresh || previous.refresh {
                        previous.waiters[waiterID] = waiter
                        return nil
                    }
                    let job = InFlightJob(refresh: refresh)
                    // An explicit refresh supersedes an ordinary lookup. Migrate
                    // listeners so none of them can display the older result.
                    if let previous {
                        job.waiters = previous.waiters
                        previous.waiters.removeAll()
                    }
                    job.waiters[waiterID] = waiter
                    inFlight[jobKey] = job
                    job.task = Task {
                        let outcome: Result<NativeLyricsResult, Error>
                        do {
                            try Task.checkCancellation()
                            let found: NativeLyricsResult
                            if let audioFile, let sidecar = NativeLyricsParser.sidecarLyrics(audioFile: audioFile) {
                                found = sidecar
                            } else if let value = try await yandexFallback?() {
                                found = value
                            } else {
                                try Task.checkCancellation()
                                found = try await self.findLyrics(title: title, artist: artist, album: album, duration: duration)
                            }
                            try Task.checkCancellation()
                            if let cacheFile { self.writeCache(found, to: cacheFile, key: jobKey, owner: job) }
                            outcome = .success(found)
                        } catch { outcome = .failure(error) }
                        let listeners: [CheckedContinuation<NativeLyricsResult, Error>] = self.locked {
                            guard self.inFlight[jobKey] === job else { return [] }
                            self.inFlight.removeValue(forKey: jobKey)
                            return Array(job.waiters.values)
                        }
                        for listener in listeners { listener.resume(with: outcome) }
                    }
                    return previous?.task
                }
                superseded?.cancel()
                if cancelled { waiter.resume(throwing: CancellationError()) }
            }
        } onCancel: {
            let (listener, worker) = self.locked { () -> (CheckedContinuation<NativeLyricsResult, Error>?, Task<Void, Never>?) in
                guard let job = self.inFlight[jobKey],
                      let listener = job.waiters.removeValue(forKey: waiterID) else { return (nil, nil) }
                guard job.waiters.isEmpty else { return (listener, nil) }
                self.inFlight.removeValue(forKey: jobKey)
                return (listener, job.task)
            }
            worker?.cancel()
            listener?.resume(throwing: CancellationError())
        }
        try Task.checkCancellation()
        result.offsetMs = savedOffsetMs(for: trackId)
        return result
    }

    private static func friendlyError(_ error: Error) -> Error {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain {
            switch ns.code {
            case NSURLErrorDataLengthExceedsMaximum:
                return Failure(message: "Слишком большой ответ сервиса текстов")
            case NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate,
                 NSURLErrorServerCertificateHasUnknownRoot, NSURLErrorServerCertificateNotYetValid:
                return Failure(message: "Не удалось установить защищённое соединение с сервисом текстов.")
            case NSURLErrorNotConnectedToInternet:
                return Failure(message: "Нет подключения к интернету")
            case NSURLErrorTimedOut:
                return Failure(message: "Сервис текстов не ответил. Попробуйте чуть позже.")
            case NSURLErrorNetworkConnectionLost, NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed, NSURLErrorCannotConnectToHost:
                return Failure(message: "Не удалось связаться с сервисом текстов. Проверьте сеть.")
            default: break
            }
        }
        return error
    }

    /// Search by name only after a genuine miss. Both requests share the same deadline.
    func findLyrics(title: String, artist: String, album: String = "", duration: Double) async throws -> NativeLyricsResult {
        let deadline = Date().addingTimeInterval(Self.totalDeadlineSeconds)
        let clean = NativeLyricsParser.cleanTitle(title)
        let primary = NativeLyricsParser.primaryArtist(artist)
        guard !clean.isEmpty, !primary.isEmpty else { return .none }

        var exactParams: [(String, String)] = [
            ("track_name", clean),
            ("artist_name", primary),
        ]
        if !album.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            exactParams.append(("album_name", album))
        }
        if duration.isFinite, duration > 0, let seconds = Int(exactly: duration.rounded()) {
            exactParams.append(("duration", String(seconds)))
        }

        if let exact = try await lrclib("/api/get", params: exactParams, deadline: deadline) {
            guard let exactRow = exact as? [String: Any], exactRow["trackName"] is String,
                  exactRow["artistName"] is String else { throw Self.malformed }
            if hasText(exactRow) { return fromRow(exactRow) }
        }

        guard let search = try await lrclib("/api/search", params: [("track_name", clean), ("artist_name", primary)],
                                           deadline: deadline) else { return .none }
        guard let found = search as? [[String: Any]],
              found.isEmpty || found.contains(where: { $0["trackName"] is String && $0["artistName"] is String })
        else { throw Self.malformed }
        let best = found
            .filter { row in
                guard hasText(row) else { return false }
                guard duration > 0, let candDur = (row["duration"] as? NSNumber)?.doubleValue, candDur > 0 else { return true }
                return abs(candDur - duration) <= 4
            }
            .map { row -> (row: [String: Any], score: Double) in
                let rTitle = row["trackName"] as? String ?? ""
                let rArtist = row["artistName"] as? String ?? ""
                let rDur = (row["duration"] as? NSNumber)?.doubleValue
                let hasSynced = !(row["syncedLyrics"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                let score = NativeLyricsParser.matchConfidence(
                    targetTitle: clean, targetArtist: primary, targetDuration: duration,
                    candTitle: rTitle, candArtist: rArtist, candDuration: rDur
                ) + (hasSynced ? 0.05 : 0.0)
                return (row, score)
            }
            .sorted { $0.score > $1.score }
            .first

        if let best, best.score >= 0.7 {
            return fromRow(best.row)
        }
        return .none
    }

    private func hasText(_ row: [String: Any]) -> Bool {
        let synced = (row["syncedLyrics"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let plain = (row["plainLyrics"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return !synced.isEmpty || !plain.isEmpty
    }

    private func fromRow(_ row: [String: Any]) -> NativeLyricsResult {
        let synced = row["syncedLyrics"] as? String
        let lines = synced.map(NativeLyricsParser.parseLrc) ?? []
        let plain = row["plainLyrics"] as? String ?? lines.map(\.text).joined(separator: "\n")
        let status = !lines.isEmpty ? "synced" : (!plain.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "plain" : "none")
        let matched = NativeLyricMatched(
            title: row["trackName"] as? String ?? "",
            artist: row["artistName"] as? String ?? "",
            duration: (row["duration"] as? NSNumber)?.doubleValue
        )
        return NativeLyricsResult(status: status, lines: lines, plain: plain, source: "lrclib", matched: matched)
    }

    /// Fetches synced (LRC) or plain (TEXT) lyrics directly from Yandex Music API using HMAC-SHA256 signing.
    func fetchYandexLyrics(externalId: String, token: String, apiBase: String = "https://api.music.yandex.net") async throws -> NativeLyricsResult? {
        let baseId = String(externalId.split(separator: ":").first ?? Substring(externalId))
        guard !token.isEmpty, baseId.range(of: #"^\d+$"#, options: .regularExpression) != nil,
              let base = URL(string: apiBase) else { return nil }
        let key = SymmetricKey(data: Data("p93jhgh689SBReK6ghtw62".utf8))
        for format in ["LRC", "TEXT"] {
            try Task.checkCancellation()
            let ts = String(Int(Date().timeIntervalSince1970))
            let mac = HMAC<SHA256>.authenticationCode(for: Data((baseId + ts).utf8), using: key)
            let sign = Data(mac).base64EncodedString()
            var components = URLComponents(url: base.appendingPathComponent("tracks").appendingPathComponent(baseId).appendingPathComponent("lyrics"), resolvingAgainstBaseURL: false)
            components?.queryItems = [
                URLQueryItem(name: "format", value: format),
                URLQueryItem(name: "timeStamp", value: ts),
                URLQueryItem(name: "sign", value: sign),
            ]
            guard let url = components?.url else { continue }
            var req = URLRequest(url: url, timeoutInterval: 5)
            req.setValue("OAuth \(token)", forHTTPHeaderField: "Authorization")
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            req.setValue("YandexMusicAndroid/24023621", forHTTPHeaderField: "X-Yandex-Music-Client")
            let (status, data) = try await fetch(req)
            if status == 404 { continue }
            guard (200..<300).contains(status),
                  let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let result = raw["result"] as? [String: Any],
                  let downloadStr = result["downloadUrl"] as? String,
                  let downloadUrl = URL(string: downloadStr),
                  downloadUrl.scheme == "https" || (base.scheme == "http" && downloadUrl.host == base.host) else { continue }
            var dlReq = URLRequest(url: downloadUrl, timeoutInterval: 5)
            dlReq.setValue("YandexMusicAndroid/24023621", forHTTPHeaderField: "X-Yandex-Music-Client")
            let (dlStatus, dlData) = try await fetch(dlReq)
            guard (200..<300).contains(dlStatus), dlData.count <= 200_000,
                  let body = String(data: dlData, encoding: .utf8),
                  !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            if format == "LRC" {
                let lines = NativeLyricsParser.parseLrc(body)
                if !lines.isEmpty {
                    let plain = lines.map(\.text).joined(separator: "\n")
                    return NativeLyricsResult(status: "synced", lines: lines, plain: plain, source: "yandex")
                }
            }
            return NativeLyricsResult(status: "plain", lines: [], plain: body, source: "yandex")
        }
        return nil
    }

    private static let malformed = Failure(message: "Не удалось прочитать ответ сервиса текстов. Повторите попытку.")

    private func lrclib(_ pathname: String, params: [(String, String)], deadline: Date) async throws -> Any? {
        var components = URLComponents(string: "https://lrclib.net" + pathname)!
        components.queryItems = params.filter { !$0.1.isEmpty }.map { URLQueryItem(name: $0.0, value: $0.1) }
        guard let url = components.url, url.scheme == "https", url.host == "lrclib.net" else {
            throw Failure(message: "Некорректный адрес сервиса текстов")
        }

        var attempt = 0
        while true {
            try Task.checkCancellation()
            if let blocked = locked({ cooldown }), blocked.until > uptime() { throw blocked.error }
            let remaining = deadline.timeIntervalSinceNow
            guard remaining > 0.05 else {
                throw Failure(message: "Сервис текстов не ответил. Попробуйте чуть позже.")
            }
            var request = URLRequest(url: url, timeoutInterval: min(8.0, remaining))
            request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            do {
                let (status, data) = try await fetch(request)
                try Task.checkCancellation()
                guard (200..<300).contains(status) else { throw Self.refusal(status) }
                guard data.count <= Self.maxResponseBytes else {
                    throw Failure(message: "Слишком большой ответ сервиса текстов")
                }
                guard let value = try? JSONSerialization.jsonObject(with: data) else { throw Self.malformed }
                return value
            } catch {
                try Task.checkCancellation()
                if error is CancellationError || (error as? URLError)?.code == .cancelled { throw CancellationError() }
                if let failure = error as? Failure {
                    if failure.status == 404 { return nil }
                    if let seconds = failure.retryAfterSeconds, seconds > 0 {
                        let until = uptime() + Double(seconds)
                        locked {
                            if cooldown?.until ?? 0 < until { cooldown = (until, failure) }
                        }
                        throw failure
                    }
                }
                if attempt > 0 || !shouldRetry(error) || deadline.timeIntervalSinceNow <= 0.4 {
                    throw Self.friendlyError(error)
                }
                attempt += 1
                try await Task.sleep(for: .milliseconds(350))
            }
        }
    }

    private func shouldRetry(_ error: Error) -> Bool {
        if let status = (error as? Failure)?.status { return [408, 500, 502, 503, 504].contains(status) }
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain {
            return [
                NSURLErrorTimedOut,
                NSURLErrorCannotConnectToHost,
                NSURLErrorNetworkConnectionLost,
                NSURLErrorDNSLookupFailed,
                NSURLErrorCannotFindHost,
            ].contains(ns.code)
        }
        return false
    }

    private func readCached(file: URL) -> NativeLyricsResult? {
        guard let data = try? Data(contentsOf: file),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let atMs = (raw["at"] as? NSNumber)?.doubleValue,
              let lyricsDict = raw["lyrics"] as? [String: Any] else { return nil }
        let parsed = NativeLyricsResult(dictionary: lyricsDict)
        let ageSeconds = Date().timeIntervalSince1970 - (atMs / 1000.0)
        if parsed.status == "none" && ageSeconds >= Self.noneTTL {
            return nil
        }
        return parsed
    }

    private func writeCache(_ result: NativeLyricsResult, to file: URL, key: RequestKey, owner: InFlightJob) {
        let fm = FileManager.default
        let dir = file.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let payload: [String: Any] = [
            "at": Date().timeIntervalSince1970 * 1000.0,
            "lyrics": result.toDictionary(),
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
        // Serialize commits, not lookups. A late provider cannot write over
        // a newer refresh, even if it ignores cancellation.
        diskLock.lock()
        defer { diskLock.unlock() }
        guard locked({ inFlight[key] === owner }) else { return }
        try? data.write(to: file, options: .atomic)
    }
}
