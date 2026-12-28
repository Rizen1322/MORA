import XCTest

final class PlayerTouches: XCTestCase {
    @MainActor func testPlayerTouches() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--native-touch-check"]
        app.launch()
        func item(_ id: String) -> XCUIElement {
            app.descendants(matching: .any).matching(identifier: "mora." + id).firstMatch
        }
        func waitFor(_ element: XCUIElement, _ query: String, timeout: TimeInterval = 8) {
            let condition = XCTNSPredicateExpectation(predicate: NSPredicate(format: query), object: element)
            XCTAssertEqual(XCTWaiter.wait(for: [condition], timeout: timeout), .completed,
                           "\(query) failed for \(element.debugDescription)")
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
        XCTAssertTrue(mini.waitForExistence(timeout: 65))
        waitFor(toggle, "label == 'Пауза'")
        waitFor(mini, "label CONTAINS 'tap-alpha'")
        // The former 10 pt gutter is now split between the controls.
        // A tap 24 pt left of the play icon was outside its 44 pt frame.
        let pauseCenter = toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        pauseCenter.withOffset(CGVector(dx: -24, dy: 0)).tap()
        waitFor(toggle, "label == 'Играть'")
        toggle.tap()
        waitFor(toggle, "label == 'Пауза'")

        // No element query or deliberate delay between open and reverse.
        // The event log reports whether XCTest waited for quiescence.
        let top = point(0.50, 0.29), bottom = point(0.50, 0.86)
        // The opposite side of the former gap must open, not pause.
        pauseCenter.withOffset(CGVector(dx: -30, dy: 0)).tap()
        drag(top, bottom)
        waitFor(mini, "exists == true AND hittable == true")
        XCTAssertFalse(play.exists)
        // Repeat via the middle of the title like a quick close / re-open.
        mini.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 8))
        drag(top, bottom)
        waitFor(mini, "exists == true AND hittable == true")
        XCTAssertFalse(play.exists)
        waitFor(toggle, "label == 'Пауза'")
        mini.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 8))
        waitFor(play, "label == 'Пауза'")

        // The control stays pressed briefly, then the finger leaves its bounds.
        // Neither playback nor the full-screen controller may change.
        let center = play.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        drag(center, center.withOffset(CGVector(dx: -120, dy: 90)))
        waitFor(play, "label == 'Пауза'")
        play.tap()
        waitFor(play, "label == 'Играть'")
        play.tap()
        waitFor(play, "label == 'Пауза'")

        // Require both panel transitions in the event log, even if their final states agree.
        lyrics.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).doubleTap()
        waitFor(lyrics, "label == 'Текст песни'")
        lyrics.tap()
        waitFor(lyrics, "label == 'Скрыть текст'")
        let selected = app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier BEGINSWITH 'mora.lyrics.line.' AND selected == true")
        ).firstMatch
        XCTAssertTrue(selected.waitForExistence(timeout: 8))
        XCTAssertTrue(selected.label.contains("tap-alpha"))
        let firstCue = selected.identifier
        waitFor(selected, "identifier != '\(firstCue)'")
        drag(point(0.51, 0.46), point(0.51, 0.23))
        XCTAssertTrue(app.buttons["К текущей строке"].waitForExistence(timeout: 5))
        app.buttons["К текущей строке"].tap()

        drag(scrub.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.25)),
             scrub.coordinate(withNormalizedOffset: CGVector(dx: 0.60, dy: 0.25)))
        waitFor(selected, "identifier MATCHES 'mora[.]lyrics[.]line[.][5-6][0-9]'")
        waitFor(play, "label == 'Пауза'")
        lyrics.tap()
        XCTAssertTrue(item("full.close").waitForExistence(timeout: 5))
        drag(point(0.76, 0.32), point(0.18, 0.32))
        waitFor(play, "label == 'Пауза'")
        lyrics.tap()
        waitFor(selected, "label CONTAINS 'tap-beta'")
        lyrics.tap()
        item("full.close").tap()
        waitFor(mini, "label CONTAINS 'tap-beta'")
        waitFor(toggle, "label == 'Пауза'")

        // Use a pushed NavigationStack destination as well as the modal zoom.
        app.tabBars.buttons["Медиатека"].firstMatch.tap()
        let liked = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Любимое'")).firstMatch
        XCTAssertTrue(liked.waitForExistence(timeout: 8))
        liked.tap()
        waitFor(liked, "exists == false")
        drag(point(0.004, 0.44), point(0.92, 0.44))
        waitFor(liked, "exists == true AND hittable == true")
        waitFor(mini, "label CONTAINS 'tap-beta'")
        waitFor(toggle, "label == 'Пауза'")
    }
}
