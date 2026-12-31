import Foundation

// Self-check for NativeLyrics.swift: LRC parsing, title cleaning, confidence scoring,
// Whisper word alignment validation, sidecar reading, LRCLIB retries/fallback and disk caching.

func fail(_ message: String) -> Never { fatalError("FAIL: " + message) }
func check(_ condition: Bool, _ message: String) { if !condition { fail(message) } }
func jsonData(_ value: Any) -> Data { try! JSONSerialization.data(withJSONObject: value) }

// MARK: LRC & cleaning

let lrc = """
[ar: Artist]
[offset:+500]
[00:10.00][00:02.00] Chorus line
[00:00.20] Intro
[00:05:50] Middle line
"""
let parsed = NativeLyricsParser.parseLrc(lrc)
check(parsed.count == 4, "multi-stamp and standard lines")
check(abs(parsed[0].time - 0.0) < 0.001 && parsed[0].text == "Intro", "negative adjusted stamp clamps to 0")
check(abs(parsed[1].time - 1.5) < 0.001 && parsed[1].text == "Chorus line", "sorted earlier stamp with offset")
check(abs(parsed[2].time - 5.0) < 0.001 && parsed[2].text == "Middle line", "colon fractional separator")
check(abs(parsed[3].time - 9.5) < 0.001 && parsed[3].text == "Chorus line", "second chorus stamp")

let partial = NativeLyricsParser.parseLrc("[00:10.00]<00:10.00>AB <00:10.90>CD\n[00:12.00]EF")
let complete = NativeLyricsParser.parseLrc("[00:10.00]<00:10.00>AB <00:10.90>CD<00:11.20>")
check(partial[0].words.map(\.time) == [10, 10.9] && partial[0].words.map(\.text).joined() == "AB CD",
      "missing closing marker preserves the last start and spacing")
check(complete[0].words.map(\.end) == [10.9, 11.2], "explicit end wins")
let repeated = NativeLyricsParser.parseLrc("[offset:+500]\n[00:10][00:20]<00:10>AB <00:10.90>CD")
check(repeated[1].words.count == 2 && abs(repeated[1].words[1].time - 20.4) < 0.001, "repeat and offset shift the final start")
let malformed = NativeLyricsParser.parseLrc("[00:10]prefix <00:10>AB <00:10.90>CD")
check(malformed[0].words.isEmpty && malformed[0].text == "prefix AB CD", "incomplete coverage keeps the full line")
let timed = NativeLyricTiming(complete[0], next: 12, duration: 20)
check(timed.phase(at: 10.899) == 10 && timed.phase(at: 10.9) == 10.9 && timed.phase(at: 11.2) == 11.2,
      "word transition, end and gap")
let untimed = NativeLyricTiming(NativeLyricLine(time: 0, text: "a b c d e f g h"), next: 4, duration: 20)
check(untimed.words.isEmpty && untimed.sample(at: 0).next == nil, "no synthetic timestamps or word timer")
check((0..<120).allSatisfy { untimed.phase(at: Double($0) / 30) == -.infinity }, "one state for the whole line")

let display = await NativeLyricsDisplay.prepare(NativeLyricsResult(status: "synced", lines: partial, plain: "", source: "file"),
                                                recording: "a", duration: 20)
check(display.timings.count == 2 && display.timings[0].phase(at: 10.9) == 10.9, "prepared timings match displayed rows")
check(display.canSeek(currentRecording: "a", stationChangedTrack: false) &&
      !display.canSeek(currentRecording: "a", stationChangedTrack: true) &&
      !display.canSeek(currentRecording: "b", stationChangedTrack: false), "block line taps after a Station or local skip")
let paused = NativePlaybackAnchor(position: 12, playing: false, host: ["playbackRate": 1.2, "sampleUptime": 1.0])
let stalled = NativePlaybackAnchor(position: 12, playing: true, host: ["streamStarved": true, "sampleUptime": 1.0])
check(paused.projected(at: 31) == 12 && stalled.projected(at: 31) == 12, "long pause or media starvation stays still")
for rate in [0.8, 1.0, 1.2] {
    let resumed = NativePlaybackAnchor(position: 12.005, playing: true, host: ["playbackRate": rate, "sampleUptime": 31.0])
    check(abs(resumed.projected(at: 31.9) - (12.005 + 0.9 * rate)) < 0.0001, "resume reanchors at media rate")
    check(resumed.projected(at: 30) == 12.005, "sample cannot extrapolate backwards")
}
let firstSeek = NativePlayerSeek(entry: "a", time: 3)
let latestSeek = NativePlayerSeek(entry: "a", time: 3)
check(!latestSeek.resolved(entry: "a", after: firstSeek.id) && !latestSeek.resolved(entry: "a", after: nil),
      "old response or pre-seek poll cannot clear a second seek to the same timestamp")
check(latestSeek.resolved(entry: "a", after: latestSeek.id) && latestSeek.resolved(entry: "b", after: nil),
      "post-command response and track change release the target")

check(NativeLyricsParser.cleanTitle("Song (Official Music Video) [Lyrics] (Премьера 2026)") == "Song", "strips decorations")
check(NativeLyricsParser.cleanTitle("Song (Remix) (HD)") == "Song (Remix)", "preserves remix version")
check(NativeLyricsParser.cleanTitle("Track [Live] [4K]") == "Track [Live]", "preserves live version")
check(NativeLyricsParser.primaryArtist("Ёлка feat. Баста") == "Ёлка", "primary artist before feat")

// MARK: matching & Whisper

check(NativeLyricsParser.normalizeMatchText("Ёлка feat. M.O.") == "елка feat m o", "NFKC + ё -> е")
let exactScore = NativeLyricsParser.matchConfidence(
    targetTitle: "Ёлка", targetArtist: "Звери", targetDuration: 180,
    candTitle: "Елка", candArtist: "Звери", candDuration: 181
)
check(exactScore >= 0.9, "exact normalized match >= 0.9: \(exactScore)")
let remixPenalty = NativeLyricsParser.matchConfidence(
    targetTitle: "Song", targetArtist: "Artist", targetDuration: 180,
    candTitle: "Song (Slowed + Reverb)", candArtist: "Artist", candDuration: 180
)
check(remixPenalty < 0.7, "unrequested alternate tag drops below threshold: \(remixPenalty)")

let whisperValid: [String: Any] = [
    "version": "whisper-words-1",
    "words": [["start": 1.0, "end": 1.3, "word": " Hello"], ["start": 1.35, "end": 1.7, "word": " world."]],
    "lines": [["start": 1.0, "end": 1.7, "text": "Hello world."]],
]
let whisperLines = NativeLyricsParser.parseWhisperLyrics(whisperValid, duration: 10)
check(whisperLines?.count == 1 && whisperLines?[0].words.count == 2, "valid whisper alignment")
check(NativeLyricsParser.parseWhisperLyrics(["version": "other", "words": [], "lines": []], duration: 10) == nil, "invalid version rejected")
check(NativeLyricsParser.parseWhisperLyrics([
    "version": "whisper-words-1",
    "words": [["start": 1.0, "end": 12.0, "word": " Bad"]],
    "lines": [["start": 1.0, "end": 12.0, "text": "Bad"]],
], duration: 10) == nil, "out-of-duration word rejected")

// Active and dim rows must keep the same whitespace and line wrapping.
let spaced = NativeLyricLine(time: 0, text: "  AA   BB\nCC  ")
check(spaced.displayWords(next: nil, duration: 6).isEmpty && spaced.text == "  AA   BB\nCC  ", "line-only text remains intact")
let recognized = NativeLyricLine(time: 0, text: "AA  BB!", words: [
    NativeLyricWord(time: 0, end: 0.1, text: " AA"),
    NativeLyricWord(time: 0.1, end: 0.4, text: "BB")])
let aligned = recognized.displayWords(next: 1, duration: 10)
check(aligned.map(\.text).joined() == recognized.text && aligned.map(\.time) == [0, 0.1], "stable text without retiming")

// Synthetic media clock. Compare ideal deadlines, not measured screen frames.
let ticks = "abcdefgh".enumerated().map { i, letter in
    NativeLyricWord(time: Double(i) / 2, end: Double(i + 1) / 2, text: String(letter))
}
let eventLines = [NativeLyricLine(time: 0, text: "a b c d e f g h", words: ticks), NativeLyricLine(time: 4, text: "")]
let eventDisplay = await NativeLyricsDisplay.prepare(NativeLyricsResult(status: "synced", lines: eventLines, plain: "", source: nil),
                                                     recording: "b", duration: 5)
let base = NativePlaybackAnchor(position: 0, rate: 1, uptime: 0)
var wake = 0.0
var phases: [Double] = []
while wake < 4 {
    let sample = eventDisplay.frame(anchor: base, at: wake)
    phases.append(sample.phase)
    guard let next = sample.deadline, next > wake else { fail("clock must advance") }
    wake = next
}
check(phases == (0..<8).map { Double($0) / 2 }, "all eight phases, shared end/start counted once")
check(eventDisplay.frame(anchor: base, at: wake).deadline == nil, "no wake after final line")
print("Synthetic 4s lyric schedule: 120 nominal 30Hz samples, \(phases.count) distinct scheduled states")

let slow = NativePlaybackAnchor(position: 9.75, rate: 0.5, uptime: 100)
let intro = display.frame(anchor: slow, at: 100)
check(intro.index == -1 && intro.deadline == 100.5, "intro until the first line")
let shifted = display.frame(anchor: slow, at: 100, offset: 0.25)
check(shifted.index == 0 && abs((shifted.deadline ?? 0) - 101.8) < 0.0001, "offset and slow playback")
let late = display.frame(anchor: slow, at: 105)
check(late.index == 1 && late.phase == -.infinity && late.deadline == nil, "late wake lands on final line without inventing words")
let pending = display.frame(anchor: slow, at: 105, seek: 10.5)
check(pending.index == 0 && pending.phase == 10 && pending.deadline == nil, "backward seek freezes at target")
check(display.frame(anchor: paused, at: 200).deadline == nil && display.frame(anchor: stalled, at: 200).deadline == nil,
      "pause and starvation don't schedule lyrics")
check(eventDisplay.frame(anchor: base, at: 0).index == 0 && display.frame(anchor: base, at: 0).index == -1,
      "a skip replaces the cue even with identical media anchors")
check(NativeLyricFrame.animateScroll(from: 2, to: 3, seeking: false, reduceMotion: false), "ordinary advance scrolls")
check(!NativeLyricFrame.animateScroll(from: 2, to: 3, seeking: true, reduceMotion: false) &&
      !NativeLyricFrame.animateScroll(from: 2, to: 3, seeking: false, reduceMotion: true) &&
      !NativeLyricFrame.animateScroll(from: 3, to: 1, seeking: false, reduceMotion: false) &&
      !NativeLyricFrame.animateScroll(from: nil, to: 12, seeking: false, reduceMotion: false),
      "seeks, reduced motion and follow restoration do not spring through unrelated lines")

// Uneven timing cannot be inferred from character count. Both cases keep
// the exact next line but only the word-timed case has subsecond ground truth.
do {
    let tokens = ["A", "BBBB", "CC", "DDD"]
    let stamps = [0.0, 0.70, 0.95, 2.10, 3.40]
    let cues = tokens.indices.map { NativeLyricWord(time: stamps[$0], end: stamps[$0 + 1], text: tokens[$0]) }
    for exact in [false, true] {
        let line = NativeLyricLine(time: 0, text: tokens.joined(separator: " "), words: exact ? cues : [])
        let sample = await NativeLyricsDisplay.prepare(NativeLyricsResult(status: "synced",
            lines: [line, NativeLyricLine(time: 4, text: "E")], plain: "", source: nil), recording: "cue", duration: 6)
        let words = sample.timings[0].words
        if exact {
            check(words.map(\.time) == Array(stamps.dropLast()), "preserve exact cues")
            check(sample.frame(anchor: base, at: 0.699).phase == 0, "before first subsecond switch")
            check(sample.frame(anchor: base, at: 0.70).phase == 0.70, "first subsecond switch")
            check(sample.frame(anchor: base, at: 0.96).phase == 0.95, "second switch before polling")
        } else {
            check(words.isEmpty && sample.frame(anchor: base, at: 0.699).deadline == 4, "next real line only")
        }
        check(sample.frame(anchor: base, at: 3.999).index == 0 && sample.frame(anchor: base, at: 4).index == 1,
              "same next line for exact and line-only cues")
    }
}

// The whole word changes brightness together, independent of glyph count,
// direction and line wrapping. No pre-lighting in a gap or after a backward seek.
do {
    let word = NativeLyricWord(time: 2, end: 3, text: "Пример")
    for hz in [60, 120] {
        let times = (0...hz).map { 2 + Double($0) / Double(hz) }
        let values = times.map { word.emphasis(at: $0, reduced: false) }
        let jumps = zip(values, values.dropFirst()).map { abs($1 - $0) }
        check(values.allSatisfy { (0...1).contains($0) } && Set(values).count >= hz, "continuous opacity")
        check(values.max()! > 0.99 && jumps.max()! <= 11 / Double(hz), "soft attack and release")
        check(Set(times.dropLast().map { word.emphasis(at: $0, reduced: true) }) == [1], "reduced motion holds")
        print("Synthetic \(hz) Hz whole-word opacity states \(Set(values).count)")
    }
    check(word.emphasis(at: 3, reduced: false) == word.emphasis(at: 4, reduced: false) &&
          word.emphasis(at: 1.999, reduced: false) == 0 && word.emphasis(at: 2, reduced: false) == 0, "gap and backward seek")
    for label in ["Пример  42", "لون  أزرق", "緑色の長い文字列", "👩🏽‍💻  e\u{301}"] {
        let row = NativeLyricLine(time: 0, text: label)
        check(row.displayWords(next: 2, duration: 4).isEmpty, "no estimates in any script")
        let words = label.split(separator: " ").enumerated().map { i, part in
            NativeLyricWord(time: Double(i), end: Double(i + 1), text: String(part))
        }
        let runs = NativeLyricLine(time: 0, text: label, words: words).displayWords(next: 2, duration: 4)
        check(runs.map(\.text).joined().utf16.elementsEqual(label.utf16), "glyph ranges preserve Unicode spelling")
    }
    for invalid in [
        [NativeLyricWord(time: 0, end: 1, text: "AA")],
        [NativeLyricWord(time: 0, end: 1, text: "BB")],
        [NativeLyricWord(time: 0, end: 1, text: "AA BB")],
        [NativeLyricWord(time: 1, end: 1, text: "AA"), NativeLyricWord(time: 1, end: 2, text: "BB")],
        [NativeLyricWord(time: 1, end: 2, text: "AA"), NativeLyricWord(time: 0, end: 1, text: "BB")]
    ] {
        check(NativeLyricLine(time: 0, text: "AA BB", words: invalid).displayWords(next: 3, duration: 4).isEmpty,
              "partial, invalid or phrase-only timing falls back to the complete row")
    }
    let decomposed = NativeLyricLine(time: 0, text: "é", words: [NativeLyricWord(time: 0, end: 1, text: "e\u{301}")])
    check(decomposed.displayWords(next: 1, duration: 2).first?.text.utf16.count == 1,
          "canonically equivalent words still use the label's exact UTF-16 ranges")
    let row = eventDisplay.frame(anchor: base, at: 0, linesOnly: true)
    check(row.deadline == 4 && eventDisplay.frame(anchor: base, at: 0).deadline == 0.5, "list wakes once per line")
    check(eventDisplay.frame(anchor: base, at: 2.1, seek: 4, linesOnly: true).index == 1, "seek replaces line")
    let rapid = [NativeLyricLine(time: 0, text: "A"), NativeLyricLine(time: 0.24, text: "B")]
    check(NativeLyricFrame.scrollDuration(lines: rapid, index: 0, rate: 1.2) < 0.2, "finish before rapid next cue")
}

do {
    let prior = NativeLyricMotionClock(anchor: base, previous: nil, at: 0)
    let resample = NativePlaybackAnchor(position: 0.95, rate: 1, uptime: 1)
    let motion = NativeLyricMotionClock(anchor: resample, previous: prior, at: 1)
    check(motion.time(at: 1) == 1 && motion.time(at: 1.08) > 1, "small clock correction never flashes backward")
    check(abs(motion.time(at: 1.17) - resample.projected(at: 1.17)) < 1e-9, "no accumulated drift")
    for jump in [NativePlaybackAnchor(position: 0.95, rate: 0, uptime: 1),
                 NativePlaybackAnchor(position: 0.95, rate: 1.2, uptime: 1),
                 NativePlaybackAnchor(position: 0.30, rate: 1, uptime: 1)] {
        check(NativeLyricMotionClock(anchor: jump, previous: prior, at: 1).time(at: 1) == jump.position,
              "pause, rate change and seek immediately override smoothing")
    }
}

// MARK: service retries, search fallback & cache

let row: [String: Any] = [
    "trackName": "Song", "artistName": "Artist", "duration": 180,
    "syncedLyrics": "[00:01.00]First line\n[00:04.00]Second line",
]

var calls = 0
let suite = "mora-lyrics-test-" + UUID().uuidString
let defaults = UserDefaults(suiteName: suite)!
let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mora-lyrics-test-\(UUID().uuidString)")
try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
defer {
    defaults.removePersistentDomain(forName: suite)
    try? FileManager.default.removeItem(at: tempDir)
}

// 1. Retries 503 on exact lookup and succeeds
calls = 0
let retryService = NativeLyricsService(fetch: { req in
    calls += 1
    if calls == 1 { return (503, Data()) }
    return (200, jsonData(row))
}, defaults: defaults)
let recovered = try await retryService.findLyrics(title: "Song", artist: "Artist", duration: 180)
check(recovered.status == "synced" && recovered.lines.first?.text == "First line" && calls == 2, "retries 503 once")

// 2. Falls back to search when /api/get returns 404, rejecting >4s duration mismatch
var paths: [String] = []
let fallbackService = NativeLyricsService(fetch: { req in
    paths.append(req.url?.path ?? "")
    if req.url?.path == "/api/get" { return (404, Data()) }
    let wrongDur: [String: Any] = ["trackName": "Song", "artistName": "Artist", "duration": 195, "syncedLyrics": "[00:01.00]Wrong"]
    return (200, jsonData([wrongDur, row]))
}, defaults: defaults)
let searched = try await fallbackService.findLyrics(title: "Song", artist: "Artist", duration: 180)
check(paths == ["/api/get", "/api/search"] && searched.lines.first?.text == "First line", "search fallback filters by duration")

// 3. Double 503 + empty search throws error (never caches as .none)
let failingService = NativeLyricsService(fetch: { req in
    if req.url?.path == "/api/get" { return (503, Data()) }
    return (200, jsonData([]))
}, defaults: defaults)
do {
    _ = try await failingService.findLyrics(title: "Song", artist: "Artist", duration: 180)
    fail("failed lookup must throw instead of returning .none")
} catch {}

// 4. Disk caching & refresh: true
var netLoads = 0
let cachedService = NativeLyricsService(fetch: { _ in
    netLoads += 1
    return (200, jsonData(["trackName": "Song", "artistName": "Artist", "duration": 180, "plainLyrics": "Load \(netLoads)"]))
}, defaults: defaults)
let firstLoad = try await cachedService.load(trackId: "tr-cache", title: "Song", artist: "Artist", duration: 180, cacheDir: tempDir)
let secondLoad = try await cachedService.load(trackId: "tr-cache", title: "Song", artist: "Artist", duration: 180, cacheDir: tempDir)
check(netLoads == 1 && firstLoad.plain == "Load 1" && secondLoad.plain == "Load 1", "disk cache avoids second network call")
let refreshed = try await cachedService.load(trackId: "tr-cache", title: "Song", artist: "Artist", duration: 180, refresh: true, cacheDir: tempDir)
check(netLoads == 2 && refreshed.plain == "Load 2", "refresh bypasses disk cache")

// Landscape karaoke follows the last matching line, including after a backward seek.
let cues = NativeLyricsResult(dictionary: ["status": "synced", "lines": [
    ["t": 9, "text": "End"], ["t": 2, "text": "Start"], ["t": 2, "text": "Repeat"]]])
check(cues.activeIndex(at: 1.99) == -1 && NativeLyricsResult.none.activeIndex(at: 2) == -1, "intro or missing lyrics")
check(cues.activeIndex(at: 2) == 1 && cues.lines[1].text == "Repeat", "last simultaneous cue")
check(cues.activeIndex(at: 11) == 2 && cues.activeIndex(at: 3) == 1, "seek backwards")
let many = NativeLyricsResult(status: "synced", lines: (0..<500).map { NativeLyricLine(time: Double($0 / 2), text: "Line") },
                              plain: "", source: nil)
for tick in -3...1000 {
    let time = Double(tick) * 0.25
    check(many.activeIndex(at: time) == (many.lines.lastIndex { $0.time <= time } ?? -1), "binary cue lookup")
}

let offlineHit = try await cachedService.load(trackId: "tr-cache", title: "Song", artist: "Artist", duration: 180, refresh: true, cacheDir: tempDir, localOnly: true)
let offlineMiss = try await cachedService.load(trackId: "tr-miss", title: "Song", artist: "Artist", duration: 180, cacheDir: tempDir, localOnly: true,
                                              yandexFallback: { fail("offline provider request") })
check(netLoads == 2 && offlineHit.plain == "Load 2" && offlineMiss.status == "none", "offline cache, no fetch")
let backOnline = try await cachedService.load(trackId: "tr-miss", title: "Song", artist: "Artist", duration: 180, cacheDir: tempDir)
check(netLoads == 3 && backOnline.plain == "Load 3", "retry after reconnection")

// 5. Offset persistence & fixture override
cachedService.saveOffsetMs(750, for: "tr-cache")
check(cachedService.savedOffsetMs(for: "tr-cache") == 750, "offset persisted")
cachedService.saveOffsetMs(99_000, for: "tr-cache")
check(cachedService.savedOffsetMs(for: "tr-cache") == 30_000, "offset clamped to +30s")
cachedService.installFixture("fix-1", NativeLyricsResult(status: "synced", lines: [NativeLyricLine(time: 12, text: "Fixture line")], plain: "Fixture line", source: "lrclib"))
let fix = try await cachedService.load(trackId: "fix-1", title: "X", artist: "Y", duration: 60)
check(fix.lines.first?.text == "Fixture line", "fixture returned without network")
cachedService.removeFixtures()

// 6. Sidecar .lrc/.txt files
let audioURL = tempDir.appendingPathComponent("track.mp3")
let lrcURL = tempDir.appendingPathComponent("track.lrc")
try Data("[00:03.00]Sidecar line".utf8).write(to: lrcURL)
let offlineSidecar = try await cachedService.load(trackId: "tr-file", title: "Song", artist: "Artist", duration: 180, audioFile: audioURL, localOnly: true)
check(netLoads == 3 && offlineSidecar.lines.first?.text == "Sidecar line", "offline sidecar")
let sidecar = NativeLyricsParser.sidecarLyrics(audioFile: audioURL)
check(sidecar?.status == "synced" && sidecar?.source == "file" && sidecar?.lines.first?.text == "Sidecar line", "sidecar lrc parsed")

// The bridge searches several providers itself, including LRCLIB.
let escapedPath = try NativeLyricsService.lookupPath("demo/x ?#%+", refresh: true)
check(escapedPath == "/api/tracks/demo%2Fx%20%3F%23%25%2B/lyrics?refresh=1", "force refresh and one path segment")
let normalPath = try NativeLyricsService.lookupPath("a-b.c_d", refresh: false)
check(normalPath == "/api/tracks/a-b.c_d/lyrics" && (try? NativeLyricsService.lookupPath("..", refresh: false)) == nil, "normal path")
let confirmed = try NativeLyricsService.serverResult(["status":"none"])
let noSecondRequest = NativeLyricsService(fetch: { _ in fail("bridge miss repeated as LRCLIB request") }, defaults: defaults)
let confirmedMiss = try await noSecondRequest.load(trackId: "miss", title: "Demo", artist: "Unit", duration: 10,
                                                  yandexFallback: { confirmed })
check(confirmedMiss.status == "none", "server miss is authoritative")
do {
    _ = try await noSecondRequest.load(trackId: "old", title: "Demo", artist: "Unit", duration: 10,
                                        yandexFallback: { throw URLError(.timedOut) })
    fail("server timeout converted to a miss")
} catch let error as URLError { check(error.code == .timedOut, "server timeout") }
check((try? NativeLyricsService.serverResult(["status":"invalid"])) == nil &&
      (try? NativeLyricsService.serverResult(["status":"synced", "lines":[]])) == nil, "reject broken bridge response")
let lineResult = try NativeLyricsService.serverResult(["status":"synced","wordLines":[],"source":"yandex",
                                                      "lines":[["text":"Тест", "t":0]]])
let lineDisplay = await NativeLyricsDisplay.prepare(lineResult, recording: "demo", duration: 5)
check(lineDisplay.attribution == "Текст: Яндекс Музыка · Подсветка по строкам", "actual source and no invented word timing")
let mixResult = NativeLyricsResult(status:"synced", lines:[
    NativeLyricLine(time:0,text:"test",words:[NativeLyricWord(time:0,end:0.5,text:"test")]),
    NativeLyricLine(time:1,text:"other",words:[NativeLyricWord(time:1,end:1.1,text:"broken")])
],plain:"",source:"file")
let mixedDisplay = await NativeLyricsDisplay.prepare(mixResult,recording:"test",duration:3)
check(mixedDisplay.attribution?.contains("по словам и строкам") == true, "rejecting a bad alignment falls back to its line")

// A provider can finish after cancellation. Keep its reply on a controlled gate.
actor DelayedLyrics {
    var held: CheckedContinuation<NativeLyricsResult?, Never>?
    var calls = 0
    var cancelled = false
    func fetch() async -> NativeLyricsResult? {
        calls += 1
        return await withCheckedContinuation { held = $0 }
    }
    func started() -> Bool { held != nil }
    func markCancelled() { cancelled = true }
    func release() {
        held?.resume(returning: NativeLyricsResult(status:"plain", lines:[], plain:"old", source:"file"))
        held = nil
    }
    func waitForStart() async throws {
        for _ in 0..<1000 where held == nil { try await Task.sleep(nanoseconds: 2_000_000) }
        check(held != nil, "provider started")
    }
}

let sharedService = NativeLyricsService(fetch: { _ in fail("unexpected lyric network") }, defaults: defaults)
func delayedLoad(_ id: String, _ gate: DelayedLyrics) async throws -> NativeLyricsResult {
    try await sharedService.load(trackId: id, title: "Fixture", artist: "Unit", duration: 6, cacheDir: tempDir,
                                 yandexFallback: { await gate.fetch() })
}

let coalesced = DelayedLyrics()
let owner = Task { try await delayedLoad("coalesced", coalesced) }
try await coalesced.waitForStart()
let observer = Task {
    do { _ = try await delayedLoad("coalesced", coalesced) }
    catch is CancellationError { await coalesced.markCancelled() }
}
try await Task.sleep(nanoseconds: 35_000_000)
observer.cancel()
for _ in 0..<100 {
    if await coalesced.cancelled { break }
    try await Task.sleep(nanoseconds: 2_000_000)
}
let leftWhileHeld = await coalesced.cancelled
sharedService.saveOffsetMs(375, for:"coalesced")
await coalesced.release()
let surviving = try await owner.value
_ = try? await observer.value
let lookups = await coalesced.calls

let abandoned = DelayedLyrics()
let lone = Task { try await delayedLoad("abandoned", abandoned) }
try await abandoned.waitForStart()
lone.cancel()
await abandoned.release()
var cancelledOwner = false
do { _ = try await lone.value } catch is CancellationError { cancelledOwner = true }
try await Task.sleep(nanoseconds: 25_000_000)
let diskAfterCancel = try await sharedService.load(trackId:"abandoned", title:"Fixture", artist:"Unit", duration:6,
                                                     cacheDir:tempDir, localOnly:true)

let stale = DelayedLyrics()
let old = Task { try await delayedLoad("same",stale) }
try await stale.waitForStart()
let fresh = try await sharedService.load(trackId:"same", title:"Fixture", artist:"Unit", duration:6,
                                         refresh:true, cacheDir:tempDir, yandexFallback: {
    NativeLyricsResult(status:"plain",lines:[],plain:"refreshed",source:"file")
})
await stale.release()
let other = try? await old.value
try await Task.sleep(nanoseconds: 25_000_000)
let diskAfterRefresh = try await sharedService.load(trackId:"same", title:"Fixture", artist:"Unit", duration:6,
                                                    cacheDir:tempDir, localOnly:true)

let stableID = "50ecc117-1ea6-4c63-b64d-bcc0a40e9ec6"
let stableKey = stableID.replacingOccurrences(of: "-", with: "_")
defaults.set(175, forKey:"mora.lyricsOffset." + stableKey)
let preserved = sharedService.savedOffsetMs(for:stableID) == 175
let longPrefix = String(repeating:"f", count:128)
let independent = NativeLyricsService.cacheKey(for:"a:b") != NativeLyricsService.cacheKey(for:"a-b") &&
    NativeLyricsService.cacheKey(for:longPrefix+"1") != NativeLyricsService.cacheKey(for:longPrefix+"2")
sharedService.saveOffsetMs(543, for:"a:b")
let independentOffset = sharedService.savedOffsetMs(for:"a-b") == 0
print("Lyrics concurrency: lookups=\(lookups) detached=\(leftWhileHeld) offset=\(surviving.offsetMs)",
      "cancelled=\(cancelledOwner) disk=\(diskAfterCancel.status) refreshed=\(diskAfterRefresh.plain)",
      "other=\(other?.plain ?? "-") uuid=\(preserved) keys=\(independent) distinctOffsets=\(independentOffset)")
check(leftWhileHeld && lookups == 1 && surviving.plain == "old", "one observer cancels promptly without killing the other")
check(surviving.offsetMs == 375, "use the current offset, even if changed during the request")
check(cancelledOwner && diskAfterCancel.status == "none", "a cancelled last listener cannot warm disk with late lyrics")
check(fresh.plain == "refreshed" && other?.plain == fresh.plain && diskAfterRefresh.plain == fresh.plain,
      "a superseded result reaches neither a listener nor disk")
check(preserved && independent && independentOffset, "preserve library UUIDs but isolate ambiguous keys")

// Never send a second endpoint request during a cooldown or on a TLS failure.
var lyricNow = 70.0, lyricHits = 0
let refusedService = NativeLyricsService(fetch: { _ in
    lyricHits += 1
    if lyricHits == 1 { throw NativeLyricsService.refusal(503, retryAfterSeconds: 5) }
    if lyricHits == 2 { return (429, Data()) }
    return (200, jsonData(row))
}, defaults: defaults, uptime: { lyricNow })
for (now, status, hits) in [(70.0,503,1), (74.99,503,1), (75,429,2), (86.9,429,2)] {
    lyricNow = now
    do {
        _ = try await refusedService.findLyrics(title:"Song", artist:"Artist", duration:180)
        fail("service refusal cached as missing")
    } catch let failure as NativeLyricsService.Failure {
        check(failure.status == status && lyricHits == hits, "observe retry-after on both exact and search paths")
    }
}
lyricNow = 87
let available = try await refusedService.findLyrics(title:"Song", artist:"Artist", duration:180)
check(available.status == "synced" && lyricHits == 3, "service becomes available at deadline")
for rejected in ["tls", "json", "denied", "size", "cancelled"] {
    var requests = 0
    let broken = NativeLyricsService(fetch: { _ in
        requests += 1
        switch rejected {
        case "tls": throw URLError(.serverCertificateUntrusted)
        case "json": return (200, jsonData(["unknown":1]))
        case "denied": return (403, Data())
        case "size": throw URLError(.dataLengthExceedsMaximum)
        default: throw URLError(.cancelled)
        }
    }, defaults: defaults)
    do {
        _ = try await broken.findLyrics(title: "Test", artist: "Demo", duration: .greatestFiniteMagnitude)
        fail("invalid response converted to missing")
    } catch {
        check(requests == 1 && (rejected == "cancelled" ? error is CancellationError : error is NativeLyricsService.Failure),
              "no replay for \(rejected)")
    }
}

print("Native lyrics: LRC, karaoke phases, playback clock, repeated seek, Station guard, cleaning, matching, Whisper, retries, sidecar and cache passed")

// One slow offset write must not reorder a burst of taps or block another song.
@MainActor final class OffsetProbe {
    let writer = NativeLyricsOffsetWriter()
    var calls: [String: [Int]] = [:]
    var held: CheckedContinuation<Void, Never>?
    func send(_ recording: String, _ value: Int, online: Bool = true) {
        writer.submit(value, recording: recording, path: online ? recording : nil) { path, offset in
            self.calls[path, default: []].append(offset)
            if path == "held" && offset == 250 { await withCheckedContinuation { self.held = $0 } }
        }
    }
    func exercise() async throws {
        send("held", 250)
        for _ in 0..<1000 where held == nil { try await Task.sleep(nanoseconds: 2_000_000) }
        guard let held else { fail("offset request did not start") }
        for i in 2...9 { send("held", i * 250) }
        send("other", -250)
        send("offline", 250, online: false)
        for _ in 0..<1000 where calls["other"] == nil { try await Task.sleep(nanoseconds: 2_000_000) }
        check(calls["held"] == [250] && calls["other"] == [-250], "one writer per recording")
        check(calls["offline"] == nil, "offline timing is local")
        held.resume()
        for _ in 0..<1000 where calls["held"]?.count != 2 { try await Task.sleep(nanoseconds: 2_000_000) }
        check(calls["held"] == [250, 2250], "latest offset follows first")
        send("held", 0)
        for _ in 0..<1000 where calls["held"]?.count != 3 { try await Task.sleep(nanoseconds: 2_000_000) }
        check(calls["held"] == [250, 2250, 0], "reset after completed writer")
    }
}
try await OffsetProbe().exercise()
print("Native lyric offsets: serial updates and recording isolation passed")
