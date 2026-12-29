import XCTest

final class PlayerTouches: XCTestCase {
    // A previous fixture launch can save a backup on willResignActive.
    // An alert over a perfectly visible AX label still owns all touches.
    // Dismiss only this known fixture prompt, before measuring any gesture.
    @MainActor private func prepareMini(_ mini: XCUIElement, in app: XCUIApplication,
                                         file: StaticString = #filePath, line: UInt = #line) {
        let deadline = ProcessInfo.processInfo.systemUptime + 20
        let prompt = app.alerts.firstMatch
        var deferred = false
        repeat {
            if !prompt.exists {
                if mini.exists && mini.isHittable { return }
            } else if !deferred && (prompt.label == "Восстановить медиатеку?" || prompt.staticTexts["Восстановить медиатеку?"].exists) {
                print("Touch fixture: deferring restore of previous synthetic library")
                prompt.buttons["Позже"].tap()
                deferred = true
            }
            Thread.sleep(forTimeInterval: 0.12)
        } while ProcessInfo.processInfo.systemUptime < deadline
        print("Touch fixture: blocked mini", String(app.debugDescription.prefix(4000)))
        XCTFail("Mini title cannot receive the initial tap", file: file, line: line)
    }

    // Independent launches and results. The cold Home run must not consume
    // the playback test's time budget on a slow simulator.
    @MainActor func testHomeWithoutTrack() { exerciseApp(withoutTrack: true) }
    @MainActor func testPlayerTouches() { exerciseApp(withoutTrack: false) }

    @MainActor private func exerciseApp(withoutTrack: Bool) {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = withoutTrack ? ["--native-touch-check", "--home-without-track"] : ["--native-touch-check"]
        app.launch()
        func item(_ id: String) -> XCUIElement {
            app.descendants(matching: .any).matching(identifier: "mora." + id).firstMatch
        }
        // An AX snapshot on a cold Intel simulator can take longer than an
        // entire predicate waiter timeout. Evaluate each completed read before
        // testing the deadline, including the first and the last sample.
        func requireState(_ reason: String, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line,
                          _ ready: () -> Bool) {
            let end = ProcessInfo.processInfo.systemUptime + timeout
            repeat {
                if ready() { return }
                Thread.sleep(forTimeInterval: 0.12)
            } while ProcessInfo.processInfo.systemUptime < end
            if !ready() {
                print("Touch failure", reason, String(app.debugDescription.prefix(8000)))
                XCTFail(reason, file: file, line: line)
            }
        }
        func checkLabel(_ element: XCUIElement, _ expected: String, file: StaticString = #filePath, line: UInt = #line) {
            requireState("Expected label " + expected, file: file, line: line) {
                element.exists && element.label == expected
            }
        }
        func hittable(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
            requireState("Expected a hittable element", file: file, line: line) {
                element.exists && element.isHittable
            }
        }
        func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
        }
        func drag(_ start: XCUICoordinate, _ end: XCUICoordinate) {
            start.press(forDuration: 0.06, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
        }
        let mini = item("mini.open"), toggle = item("mini.toggle")
        let play = item("full.play"), lyrics = item("full.lyrics")
        let scrub = item("full.scrub")
        let home = app.tabBars.buttons.matching(NSPredicate(format: "identifier == 'mora.tab.home' OR label == 'Главная'")).firstMatch
        let hero = item("home.hero"), dock = item("dock.home")
        let card = app.buttons["Слушать Fixture 1"].firstMatch
        if withoutTrack {
            XCTAssertTrue(hero.waitForExistence(timeout: 120))
            hittable(home)
            XCTAssertTrue(card.waitForExistence(timeout: 20))
            let idleTop = hero.frame.minY
            // A vertical pass must not be obtained by disabling source changes.
            let source = app.descendants(matching: .any).matching(
                NSPredicate(format: "identifier BEGINSWITH %@", "mora.home.source.")).firstMatch
            hittable(source)
            let original = source.identifier
            drag(point(0.76, 0.38), point(0.23, 0.38))
            requireState("Horizontal drag selects a different source") {
                source.exists && source.identifier != original
            }
            drag(point(0.23, 0.38), point(0.76, 0.38))
            requireState("Return to the original source") {
                source.exists && source.identifier == original && card.exists
            }
            for quick in [false, false, true] {
                drag(point(0.48, 0.65), point(0.48, 0.23))
                XCTAssertFalse(mini.exists)
                XCTAssertFalse(dock.exists)
                XCTAssertLessThan(hero.frame.minY, idleTop - 10)
                XCTAssertEqual(source.identifier, original)
                if quick { home.doubleTap() } else { home.tap() }
                requireState("Idle feed at top") { hero.exists && abs(hero.frame.minY - idleTop) <= 2 }
                XCTAssertTrue(card.exists)
            }
            app.terminate()
            return
        }
        XCTAssertTrue(mini.waitForExistence(timeout: 120))
        // The title can already exist while the local decoder is still
        // starting. Never infer media readiness from the view's existence.
        requireState("Playing local fixture", timeout: 120) {
            toggle.exists && toggle.label == "Пауза" && mini.label.contains("tap-alpha")
        }
        prepareMini(mini, in: app)
        // The former 10 pt gutter is now split between the controls.
        // A tap 24 pt left of the play icon was outside its 44 pt frame.
        let pauseCenter = toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        pauseCenter.withOffset(CGVector(dx: -24, dy: 0)).tap()
        checkLabel(toggle, "Играть")
        toggle.tap()
        checkLabel(toggle, "Пауза")

        // No element query or deliberate delay between open and reverse.
        // The event log reports whether XCTest waited for quiescence.
        let top = point(0.50, 0.29), bottom = point(0.50, 0.86)
        // A screen coordinate must be captured before the mini is covered.
        let title = mini.frame
        let reopen = point(0, 0).withOffset(CGVector(dx: title.midX, dy: title.midY))
        // The opposite side of the former gap must open, not pause.
        pauseCenter.withOffset(CGVector(dx: -30, dy: 0)).tap()
        drag(top, bottom)
        hittable(mini)
        XCTAssertFalse(play.exists)
        // No wait, element lookup or reacquisition between gesture and tap.
        // XCTest can still wait for quiescence. The trace qualifies the input.
        reopen.tap()
        drag(top, bottom)
        reopen.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 20))
        checkLabel(play, "Пауза")
        // A short, slow pull must snap back without dismissing or skipping.
        top.press(forDuration: 0.05, thenDragTo: point(0.50, 0.35),
                  withVelocity: .slow, thenHoldForDuration: 0.32)
        checkLabel(play, "Пауза")

        // The control stays pressed briefly, then the finger leaves its bounds.
        // Neither playback nor the full-screen controller may change.
        let center = play.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        drag(center, center.withOffset(CGVector(dx: -120, dy: 90)))
        checkLabel(play, "Пауза")
        play.tap()
        checkLabel(play, "Играть")
        play.tap()
        checkLabel(play, "Пауза")

        // Require both panel transitions in the event log, even if their final states agree.
        lyrics.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).doubleTap()
        checkLabel(lyrics, "Текст песни")
        lyrics.tap()
        checkLabel(lyrics, "Скрыть текст")
        let selected = app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier BEGINSWITH 'mora.lyrics.line.' AND selected == true")
        ).firstMatch
        XCTAssertTrue(selected.waitForExistence(timeout: 20))
        XCTAssertTrue(selected.label.contains("tap-alpha"))
        let firstCue = selected.identifier
        requireState("Advancing line") { selected.exists && selected.identifier != firstCue }
        drag(point(0.51, 0.46), point(0.51, 0.23))
        XCTAssertTrue(app.buttons["К текущей строке"].waitForExistence(timeout: 20))
        app.buttons["К текущей строке"].tap()

        drag(scrub.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.25)),
             scrub.coordinate(withNormalizedOffset: CGVector(dx: 0.60, dy: 0.25)))
        requireState("Selected line near 60%") {
            guard selected.exists, let line = Int(selected.identifier.split(separator: ".").last ?? "") else { return false }
            return (50...69).contains(line)
        }
        checkLabel(play, "Пауза")
        lyrics.tap()
        XCTAssertTrue(item("full.close").waitForExistence(timeout: 20))
        drag(point(0.76, 0.32), point(0.18, 0.32))
        checkLabel(play, "Пауза")
        lyrics.tap()
        requireState("tap-beta") { selected.exists && selected.label.contains("tap-beta") }
        lyrics.tap()
        item("full.close").tap()
        requireState("tap-beta") { mini.exists && mini.label.contains("tap-beta") }
        checkLabel(toggle, "Пауза")

        // Use a pushed NavigationStack destination as well as the modal zoom.
        app.tabBars.buttons["Медиатека"].firstMatch.tap()
        let liked = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Любимое'")).firstMatch
        XCTAssertTrue(liked.waitForExistence(timeout: 20))
        liked.tap()
        requireState("Liked destination") { !liked.exists }
        drag(point(0.004, 0.44), point(0.92, 0.44))
        hittable(liked)
        requireState("tap-beta") { mini.exists && mini.label.contains("tap-beta") }
        checkLabel(toggle, "Пауза")

        // Return from another tab normally, then reselect Home in both bar layouts.
        home.tap()
        XCTAssertTrue(hero.waitForExistence(timeout: 20))
        XCTAssertTrue(card.waitForExistence(timeout: 20))
        let topY = hero.frame.minY
        let cardX = card.frame.minX
        // Both single reselect paths must work while playing, before any
        // double-tap can mask a missed first action.
        for (compact, quick) in [(true, false), (false, false), (true, false), (false, false), (false, true)] {
            drag(point(0.48, 0.65), point(0.48, 0.23))
            XCTAssertTrue(dock.waitForExistence(timeout: 20))
            if compact {
                XCTAssertLessThan(hero.frame.minY, topY - 10)
                dock.tap()
            } else {
                // Reverse just enough to restore the tab bar without reaching the top.
                point(0.52, 0.41).press(forDuration: 0.07, thenDragTo: point(0.52, 0.48),
                                        withVelocity: .slow, thenHoldForDuration: 0.32)
                hittable(home)
                XCTAssertLessThan(hero.frame.minY, topY - 10)
                if quick { home.doubleTap() } else { home.tap() }
            }
            hittable(home)
            requireState("Playing feed at top") { hero.exists && abs(hero.frame.minY - topY) <= 2 }
            XCTAssertEqual(card.frame.minX, cardX, accuracy: 2)
            requireState("tap-beta") { mini.exists && mini.label.contains("tap-beta") }
            checkLabel(toggle, "Пауза")
        }
    }

    /// In addition to the unmodified timing test, hold the animator inside
    /// each transition. The simulator delivers every gesture through hit testing.
    @MainActor func testRapidReopenPhases() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--native-touch-check", "--touch-phase-control"]
        app.launch()
        func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
        }
        let mini = app.descendants(matching: .any).matching(identifier: "mora.mini.open").firstMatch
        let toggle = app.descendants(matching: .any).matching(identifier: "mora.mini.toggle").firstMatch
        let play = app.descendants(matching: .any).matching(identifier: "mora.full.play").firstMatch
        let close = app.descendants(matching: .any).matching(identifier: "mora.full.close").firstMatch
        let end = ProcessInfo.processInfo.systemUptime + 140
        while ProcessInfo.processInfo.systemUptime < end {
            if mini.exists && mini.label.contains("tap-alpha") && toggle.exists && toggle.label == "Пауза" { break }
            Thread.sleep(forTimeInterval: 0.2)
        }
        XCTAssertTrue(mini.label.contains("tap-alpha"))
        XCTAssertEqual(toggle.label, "Пауза")
        prepareMini(mini, in: app)
        let rect = mini.frame
        let title = point(0, 0).withOffset(CGVector(dx: rect.midX, dy: rect.midY))
        let pull = point(0.50, 0.29), down = point(0.50, 0.86)
        // Only the initial tap uses the accessible element so that XCTest
        // checks actual hit testing. The reopen must use the captured point.
        mini.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        pull.press(forDuration: 0.06, thenDragTo: down, withVelocity: .fast, thenHoldForDuration: 0)
        title.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 20))
        XCTAssertEqual(play.label, "Пауза")
        XCTAssertTrue(close.isHittable)
        close.tap()
        XCTAssertTrue(mini.waitForExistence(timeout: 20))
        XCTAssertTrue(mini.label.contains("tap-alpha"))
        XCTAssertEqual(toggle.label, "Пауза")
    }
}
