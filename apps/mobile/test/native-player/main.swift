import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

// Late metadata and same-length payload replacements both invalidate the preview.
do {
    func preview(_ cover: String?, _ bytes: String?, fallback: String? = nil) -> NativeNextArtwork? {
        NativeNextArtwork(.init(id: "repeat", trackId: "song", title: "Title", artist: "Fixture",
                                automix: false, cover: cover, artwork: bytes), fallback: fallback)
    }
    precondition(preview(nil, nil) == nil && preview(nil, "") == nil)
    precondition(preview(nil, nil, fallback: "local") == preview("local", nil))
    precondition(preview("local", nil, fallback: "other") == preview("local", nil))
    precondition(preview("local", nil) != preview("new", nil))
    precondition(preview("local", nil) != preview("local", "YQ=="))
    precondition(preview("local", "YQ==") != preview("local", "Yg=="))
    precondition(preview("local", String(repeating: "A", count: 2_800_001)) == preview("local", nil))
}
// Both orders occur during a quick open and close: finger up before presentation or after.
var early = NativePlayerDismissal.opening
precondition(!early.request() && !early.request() && early == .pending)
precondition(early.presented() && early == .closing)
precondition(!early.presented() && !early.request())
var covered = NativePlayerDismissal.opening
precondition(!covered.request() && !covered.presented(canDismiss: false))
precondition(covered == .visible && covered.request())
var settled = NativePlayerDismissal.opening
precondition(!settled.presented() && settled == .visible)
precondition(settled.request() && !settled.request())
// Build 93 control: a serialized UIKit modal cannot honor a close until
// present completes. The local animator has to reverse in this same call.
do {
    var previous = NativePlayerDismissal.opening
    precondition(!previous.request() && previous == .pending && !previous.reopen())
    var current = NativePlayerDismissal.opening
    precondition(!current.reopen())
    for _ in 0..<9 {
        precondition(current.request(interruptible: true) && current == .closing)
        precondition(!current.request(interruptible: true) && !current.presented())
        precondition(current.reopen() && current == .opening)
        precondition(!current.reopen())
    }
    precondition(!current.presented() && current == .visible && !current.reopen())
    precondition(current.request(interruptible: true) && current.reopen())
    precondition(!current.presented() && current == .visible)
    let halfway = NativePlayerDismissal.collapseFraction(start: 0.25, distance: 130, extent: 800)
    precondition(halfway == 0.5)
    precondition(NativePlayerDismissal.collapseFraction(start: halfway, distance: -260, extent: 800) == 0)
    precondition(NativePlayerDismissal.collapseFraction(start: halfway, distance: 600, extent: 800) == 1)
    for rtl in [false, true] {
        let dx: CGFloat = rtl ? -640 : 640
        precondition(NativePlayerDismissal.edgeBack(velocity: CGPoint(x: dx, y: 50), rightToLeft: rtl))
        precondition(!NativePlayerDismissal.edgeBack(velocity: CGPoint(x: -dx, y: 50), rightToLeft: rtl))
        precondition(!NativePlayerDismissal.edgeBack(velocity: CGPoint(x: dx, y: 700), rightToLeft: rtl))
    }
}
print("Native player: serial modal control, same-turn reversal x9, pan progress and edge direction")

for height: CGFloat? in [nil, 800] {
    let custom = height != nil
    precondition(NativePlayerDismissal.canBegin(velocity: CGPoint(x: 20, y: 650), custom: custom))
    for velocity in [CGPoint(x: 200, y: 200), CGPoint(x: 0, y: -500), CGPoint(x: 0, y: 0)] {
        precondition(!NativePlayerDismissal.canBegin(velocity: velocity, custom: custom))
    }
    precondition(!NativePlayerDismissal.confirms(ended: false, distance: 140, velocity: 900, customHeight: height))
    precondition(!NativePlayerDismissal.confirms(ended: true, distance: 35, velocity: 100, customHeight: height))
    precondition(NativePlayerDismissal.confirms(ended: true, distance: 140, velocity: 0, customHeight: height))
    precondition(NativePlayerDismissal.confirms(ended: true, distance: 20, velocity: 750, customHeight: height))
    precondition(NativePlayerDismissal.confirms(ended: true, distance: 90, velocity: 650, customHeight: height) == !custom)
}
for direction: CGFloat in [-1, 1] {
    let expected: NativeCoverSwipe = direction < 0 ? .next : .previous
    precondition(NativeCoverSwipe.action(ended: false, distance: 70 * direction, velocity: 500 * direction) == nil)
    precondition(NativeCoverSwipe.action(ended: true, distance: 70 * direction, velocity: 0) == expected)
    precondition(NativeCoverSwipe.action(ended: true, distance: 12 * direction, velocity: 500 * direction) == expected)
    precondition(NativeCoverSwipe.action(ended: true, distance: 60 * direction, velocity: 420 * direction) == nil)
}
print("Native player: early and settled dismissal, cancellation, directions, cover transport")

// A 44pt hit region must remain protected even at the transparent edges of the symbol.
do {
    let seek = CGRect(x: 24, y: 480, width: 342, height: 40)
    let buttons = [CGRect(x: 14, y: 72, width: 44, height: 44),
                   CGRect(x: 173, y: 540, width: 44, height: 44)]
    for point in [CGPoint(x: 15, y: 73), CGPoint(x: 175, y: 582), CGPoint(x: 340, y: 516)] {
        precondition(NativePlayerDismissal.ownsControl(point, scrubber: seek, buttons: buttons))
    }
    let header = CGPoint(x: 180, y: 90)
    precondition(!NativePlayerDismissal.ownsControl(header, scrubber: seek, buttons: buttons))
    precondition(!NativePlayerDismissal.ownsControl(CGPoint(x: 15, y: 73), scrubber: .zero, buttons: []))
    let cover = CGRect(x: 24, y: 126, width: 342, height: 342)
    let middle = CGPoint(x: 195, y: 300)
    let edge = CGPoint(x: 3, y: 300)
    let horizontal = CGPoint(x: 600, y: 20)
    precondition(!NativePlayerDismissal.coverOwnsPan(edge, velocity: horizontal, cover: cover))
    precondition(!NativePlayerDismissal.coverOwnsPan(middle, velocity: horizontal, cover: .zero))
    precondition(NativePlayerDismissal.coverOwnsPan(middle, velocity: horizontal, cover: cover))
    precondition(NativePlayerDismissal.coverOwnsPan(middle, velocity: CGPoint(x: -600, y: 0), cover: cover))
    precondition(!NativePlayerDismissal.coverOwnsPan(middle, velocity: CGPoint(x: 20, y: 600), cover: cover))
}
print("Native player: dismissal hit regions, leading edge, horizontal cover and vertical pan")

precondition(NativePlayerTime.text(0) == "0:00")
precondition(NativePlayerTime.text(65.9) == "1:05")
precondition(NativePlayerTime.text(3725) == "1:02:05")
precondition(NativePlayerTime.text(-3) == "0:00" && NativePlayerTime.text(.nan) == "0:00" && NativePlayerTime.text(.infinity) == "0:00")
print("Native player: time labels")

// Landscape sizes after safe areas and the player's 18/8pt outer insets.
for size in [CGSize(width: 532, height: 304), CGSize(width: 631, height: 359),
             CGSize(width: 714, height: 353), CGSize(width: 776, height: 393)] {
    let layout = NativePartyLayout(size: size)
    precondition(layout.artwork + 96 <= layout.controlsWidth && layout.artwork + 184 <= size.height)
    precondition(layout.controlsWidth >= 44 * 4 + 56)
    precondition(layout.lyricsWidth + layout.gap + layout.controlsWidth == size.width)
    precondition(layout.lyricsWidth >= 280 && layout.lyricsHeight == size.height - 44)
    precondition((26...40).contains(layout.lyricSize))
    print("Native party: \(size.width)×\(size.height), artwork \(layout.artwork), lyrics \(layout.lyricsWidth)pt, type \(layout.lyricSize)pt")
}

let prepared: [[String: Any]] = [["entryId": "b", "trackId": "track-b", "title": "B", "artist": "Y", "transition": ["triggerFrame": 1.0]],
                                 ["entryId": "c", "title": "C", "artist": "Z"]]
// The manifest still lists the audible and prepared entries; only its tail is new.
let manifest: [[String: Any]] = [["entryId": "a", "title": "A"], ["entryId": "b", "title": "B", "coverUrl": "https://img/b.jpg", "artwork": ["base64": "embedded-b"]],
                                 ["entryId": "c", "title": "C"], ["entryId": "d", "title": "D", "coverUrl": "http://img/d.jpg"], ["entryId": "e", "title": "E"]]
let rows = NativePlayerState.queue(current: "a", prepared: prepared, manifest: manifest)
precondition(rows.map(\.id) == ["b", "c", "d", "e"], "\(rows.map(\.id))")
precondition(rows[0].automix && !rows[1].automix && !rows[2].automix)
precondition(rows[0].cover == "https://img/b.jpg" && rows[2].cover == nil)
precondition(rows[0].trackId == "track-b" && rows[0].artwork == "embedded-b")
let local = NativePlayerState.queue(current: "a", prepared: [], manifest: [["entryId": "local", "trackId": "track-local", "artwork": ["base64": "embedded-local"]]])
precondition(local[0].trackId == "track-local" && local[0].cover == nil && local[0].artwork == "embedded-local")
precondition(NativePlayerState.queue(current: "", prepared: [], manifest: [["entryId": "x", "coverUrl": "/api/tracks/x/cover"]])[0].cover == "/api/tracks/x/cover")
// A stale manifest without known entries is shown whole; duplicates appear once.
precondition(NativePlayerState.queue(current: "x", prepared: [], manifest: manifest + [["entryId": "e"]]).map(\.id) == ["a", "b", "c", "d", "e"])
precondition(NativePlayerState.queue(current: "a", prepared: [], manifest: []).isEmpty)
let waveTrack = NativePlayerState(["currentTrack": ["trackId": "wave-1"]])
precondition(waveTrack.artworkSources(cover: "https://img/stale", yandex: true) == ["https://img/stale", "/api/tracks/wave-1/cover"])
precondition(waveTrack.artworkSources(cover: nil, yandex: true) == ["/api/tracks/wave-1/cover"])
precondition(waveTrack.artworkSources(cover: nil, yandex: false).isEmpty)
var displayed = NativePlayerState()
displayed.upcoming = rows
displayed.alignWaveUpcoming([("b", "track-b"), ("c", "different")])
precondition(displayed.upcoming.map(\.id) == ["b"] && displayed.upcoming[0].automix)
displayed.alignWaveUpcoming([])
precondition(displayed.upcoming.isEmpty && displayed.nextLabel == nil)
print("Native player: queue rows")

precondition(!NativePlayerState(["active": true, "preparing": true, "entryId": ""]).active)
var state = NativePlayerState(["active": true, "playing": true, "position": 300.0, "duration": 200.0, "entryId": "a",
    "currentTrack": ["title": "A", "artist": "X", "trackId": "track-a"], "blend": NSNull(), "upcoming": prepared, "manifestItems": manifest])
precondition(state.active && state.playing && !state.blending && state.title == "A" && state.position == 200)
precondition(state.trackId == "track-a")
precondition(state.nextLabel == "AutoMix · далее «B»" && state.automix)
state.upcoming.removeFirst()
precondition(state.nextLabel == "Далее: C" && !state.automix)
state.blending = true
precondition(state.nextLabel == "Уже входит в микс" && state.automix)
precondition(NativePlayerState([:]).nextLabel == nil && NativePlayerState([:]) == NativePlayerState())
print("Native player: state and «Далее» pill")

let mix = NativePlayerState(["active": true, "duration": 200.0, "transitionStart": 180.0,
    "upcoming": [["entryId": "b", "transition": ["durationFrames": 48000.0 * 30]]]])
precondition(mix.mixStart == 180 && mix.mixLength == 20, "window clipped to the track end")
precondition(NativePlayerState(["duration": 200.0, "transitionStart": 250.0]).mixStart == nil)
precondition(NativePlayerState(["duration": 200.0, "transitionStart": 10.0]).mixLength == 0)
print("Native player: AutoMix window")

precondition(NativePlayerState.mixLabel(["transition": ["method": "echo_out"]]) == "AutoMix · Эхо")
precondition(NativePlayerState.mixLabel(["plan": ["method": "beatmatch_blend"]]) == "AutoMix · Битматч")
precondition(NativePlayerState.mixLabel([:]) == "AutoMix · Плавный переход")

precondition(!mix.blending, "A planned transition must not start the mixing animation")
precondition(NativePlayerState(["blend": ["index": 1, "progress": 0.2]]).blending, "Only a real blend lights the mixing bar")
precondition(!NativePlayerState(["blend": NSNull()]).blending, "The mixing bar stops when the host clears the blend")

// Sleep fades respect the planned transition and count queue entries, including repeated tracks.
var sleepState = NativePlayerState(["active": true, "playing": true, "entryId": "a", "duration": 100.0, "position": 93.0, "transitionStart": 96.0])
precondition(NativeSleepStep.evaluate(remaining: 1, entryId: "a", state: sleepState).gain == 0.6)
precondition(NativeSleepStep.evaluate(remaining: 2, entryId: "a", state: sleepState).gain == 1)
sleepState.entryId = "b"
let lastSleepTrack = NativeSleepStep.evaluate(remaining: 2, entryId: "a", state: sleepState)
precondition(lastSleepTrack.remaining == 1 && lastSleepTrack.entryId == "b" && !lastSleepTrack.finished)
precondition(NativeSleepStep.evaluate(remaining: 1, entryId: "a", state: sleepState).finished)
sleepState.playing = false
precondition(NativeSleepStep.evaluate(remaining: 1, entryId: "b", state: sleepState).gain == 1)
precondition(NativeSleepStep.fade(seconds: .infinity) == 1 && NativeSleepStep.fade(seconds: -1) == 0)
print("Native sleep: fade, pause, transition and track count")

// playerState(includeQueue: false) still supplies all sleep-timer inputs.
do {
    var samples: [String: Any] = ["active": true, "playing": true, "entryId": "a", "duration": 100.0,
                                  "position": 93.0, "transitionStart": 96.0]
    for step in 0...4 {
        if step == 1 { samples["playing"] = false }
        if step == 2 { samples["playing"] = true; samples["blend"] = ["index": 1, "progress": 0.2] }
        if step == 3 { samples["blend"] = NSNull(); samples["entryId"] = "b" }
        if step == 4 { samples["active"] = false }
        var withQueue = samples
        withQueue["upcoming"] = prepared
        withQueue["manifestItems"] = manifest
        let full = NativePlayerState(withQueue), light = NativePlayerState(samples)
        precondition(!full.upcoming.isEmpty && light.upcoming.isEmpty)
        for count in [1, 2, 3] {
            let a = NativeSleepStep.evaluate(remaining: count, entryId: "a", state: full)
            let b = NativeSleepStep.evaluate(remaining: count, entryId: "a", state: light)
            precondition(a.finished == b.finished && a.remaining == b.remaining &&
                         a.entryId == b.entryId && a.gain == b.gain)
        }
    }
}
print("Native sleep: identical decisions without queue projection")

do {
    var progress = NativeMiniProgressSample()
    var next = NativePlayerState()
    next.duration = 100
    progress = progress.updating(next)!
    precondition(progress.duration == 100 && progress.position == 0)
    precondition(progress.updating(next) == nil)
    next.position = 0.125
    progress = progress.updating(next)! // Leaving zero must publish immediately.
    next.position = 0.25
    precondition(progress.updating(next) == nil)
    next.position = 0.375
    progress = progress.updating(next)!
    next.blending = true
    progress = progress.updating(next)!
    precondition(progress.blending && progress.position == 0.375)
    next.blending = false
    next.duration = 40
    next.position = 0.05
    progress = progress.updating(next)!
    precondition(!progress.blending && progress.duration == 40 && progress.position == 0.05)
    next.position = 0
    precondition(progress.updating(next)?.position == 0)
}
print("Mini progress: one coherent sample, threshold, seek to zero, blend and duration")


precondition(NativePlayerState.plannedStyle(["transition": ["method": "gapless"]]) == nil)
precondition(NativePlayerState.plannedStyle(["transition": ["method": "fallback_crossfade"]]) == nil)
precondition(NativePlayerState.plannedStyle([:]) == nil)
precondition(NativePlayerState.plannedStyle(["transition": ["method": "beatmatch_blend"], "plan": ["debug": ["djLab": ["style": "beat-gate-cut"]]]]) == "Бит-гейт")

// Optional waveform: no request for a hidden or inactive scrubber. Scope
// samples to the recording (not a parent library ID with a new binding).
for (id, enabled, active) in [("a", false, true), ("a", true, false), ("", true, true), ("..", true, true)] {
    precondition(NativeWaveformRequest(recording: id, enabled: enabled, active: active, revision: 1) == nil)
}
let initialWaveform = NativeWaveformRequest(recording: "a", enabled: true, active: true, revision: 0)
let nativeWaveform = NativeWaveformRequest(recording: "a", enabled: true, active: true, revision: 1)
precondition(initialWaveform != nil && nativeWaveform != nil && initialWaveform != nativeWaveform)
let waveformCache = NativeWaveformCache()
precondition(waveformCache.store([.infinity, -1, .nan], recording:"a").isEmpty && waveformCache["a"] == nil)
precondition(waveformCache.store([0.1, 0.5, 0.0], recording:"a") == [0.2, 1.0, 0.08])
precondition(waveformCache["b"] == nil)
let waveform = waveformCache.store((1...720).map(Double.init), recording:"b")
precondition(waveform.count == 72 && waveform.last == 1 && waveform.first == 0.08)
for index in 0..<39 { _ = waveformCache.store([0, 1], recording: "n\(index)") }
precondition(waveformCache["a"] == nil && waveformCache["b"] == waveform)
print("Scrubber: active request identity, native notifications, 72 peaks and bounded cache")

// Repeated recordings, moved pairs and late manifests must be resolved by
// entry ID plus track ID. Only the original adjacent pair keeps its plan.
let booked = (1...5).map {
    NativePlayerRow(id:"q\($0)", trackId:"t\($0)", title:"planned\($0)", artist:"Unit", automix:true,
                    mixLabel:"test", plannedStyle:"beat", cover:"cover", artwork:nil)
}
func projectedRows(_ desired: [(entryId:String, trackId:String)], extra: Bool = false) -> [NativePlayerRow] {
    var model = NativePlayerState()
    model.entryId = "q0"
    model.trackId = "t0"
    model.upcoming = booked
    model.mergeUpcoming(desired, metadata: { id, track in
        NativePlayerRow(id:id, trackId:track, title:"library", artist:"Unit", automix:false, cover:nil, artwork:nil)
    }, includeExtra: { extra && $0 != "t4" })
    return model.upcoming
}
let movedRows = projectedRows([("q3","t3"),("q1","t1"),("q2","t2")])
precondition(movedRows.map(\.id) == ["q3","q1","q2"] && movedRows.map(\.automix) == [false,false,true])
precondition(movedRows[0].mixLabel == nil && movedRows[0].plannedStyle == nil && movedRows[0].cover == "cover")
let reboundRows = projectedRows([("q1","different"),("q2","t2"),("dup","t2")],extra:true)
precondition(reboundRows.map(\.trackId) == ["different","t2","t2","t3","t5"])
precondition(reboundRows[0].title == "library" && reboundRows.allSatisfy { !$0.automix })
precondition(projectedRows([("q1","t1"),("q2","t2")]) == Array(booked.prefix(2)))
precondition(projectedRows([]).isEmpty)
print("Requested queue: crossed recordings, changed order, real plan adjacency and Wave tail")

var projection = NativeUpcomingCache()
let ownerA = NSObject(), ownerB = NSObject()
var builds = 0
var inputQueue = NativePlayerState()
inputQueue.entryId = "now"
inputQueue.trackId = "a"
inputQueue.upcoming = booked
func projectTest(_ state: NativePlayerState, owner: NSObject = ownerA, rev: UInt = 0, wave: UInt? = nil, at: Int? = nil) {
    let projected = projection.rows(for: state, source: owner, revision: rev, waveRevision: wave, waveIndex: at) {
        builds += 1
        $0.upcoming = Array($0.upcoming.reversed())
    }
    precondition(projected == Array(state.upcoming.reversed()))
}
for tick in 0..<100 {
    inputQueue.position = Double(tick)
    inputQueue.blendProgress = Double(tick) / 100
    projectTest(inputQueue)
}
precondition(builds == 1)
inputQueue.upcoming[0].plannedStyle = "other"
projectTest(inputQueue)
inputQueue.entryId = "new-entry"
projectTest(inputQueue)
inputQueue.trackId = "other-recording"
projectTest(inputQueue)
projectTest(inputQueue, rev:1)
projectTest(inputQueue, rev:1, wave:7, at:0)
projectTest(inputQueue, rev:1, wave:7, at:1)
projectTest(inputQueue, rev:1, wave:8, at:1)
projectTest(inputQueue, owner:ownerB, rev:1, wave:8, at:1)
projectTest(inputQueue, owner:ownerB, rev:1, wave:8, at:1)
precondition(builds == 9, "Do not reuse rows after a new plan, source, recording, library or Wave order")
print("Queue projection: 100 playhead ticks share one list, eight distinct invalidations")
