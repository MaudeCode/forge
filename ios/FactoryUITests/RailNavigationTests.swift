import UIKit
import XCTest

final class RailNavigationTests: XCTestCase {
    // A first launch on a freshly booted simulator can take longer than a warm one.
    private static let waitTimeout: TimeInterval = 30

    @MainActor
    override func setUp() async throws {
        // An app left running would keep loading pages into the next test.
        XCUIApplication().terminate()
        try await fixture("reset")
    }

    // The fixture fails until told to hold or serve: the app also retries by itself, when it becomes active or the
    // network changes, and would spend a failure served only once before the test taps Retry.
    @MainActor
    private func fixture(_ step: String) async throws {
        let host = try XCTUnwrap(ProcessInfo.processInfo.environment["FACTORY_HOST"], "Run these tests with ios/test-rail.py")
        var request = URLRequest(url: try XCTUnwrap(URL(string: "http://\(host)/__\(step)")))
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204, "The fixture refused \(step)")
    }

    @MainActor
    private func waitUntil(_ state: String, condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(Self.waitTimeout)
        while !condition() {
            guard Date() < deadline else { return XCTFail("Timed out waiting for \(state)") }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
    }

    @MainActor
    func testColdLaunchReopensTheLastPageWithItsQuery() {
        let app = XCUIApplication()
        let page = "runs/link-last?projects=p&q=upload"
        app.open(URL(string: "factory://" + page)!)
        XCTAssertTrue(app.webViews.staticTexts["/" + page].firstMatch.waitForExistence(timeout: Self.waitTimeout))
        app.terminate()
        app.launch()
        XCTAssertTrue(app.webViews.staticTexts["/" + page].firstMatch.waitForExistence(timeout: Self.waitTimeout))
    }

    @MainActor
    func testRunLinksReachTheRequestedPageOnLaunchAndWhileRunning() async throws {
        let app = XCUIApplication()
        let first = "runs/link-first?ticket=APP-12"
        app.open(URL(string: "factory://" + first)!)
        let retry = app.buttons["Retry connection"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: Self.waitTimeout))
        try await fixture("serve")
        retry.tap()
        XCTAssertTrue(app.webViews.staticTexts["/" + first].firstMatch.waitForExistence(timeout: Self.waitTimeout))
        let next = "runs/link-second?ticket=APP-13"
        XCUIDevice.shared.system.open(URL(string: "factory://" + next)!)
        XCTAssertTrue(app.webViews.staticTexts["/" + next].firstMatch.waitForExistence(timeout: Self.waitTimeout))
    }

    @MainActor
    func testRetryReplacesALoadThatHangs() async throws {
        try await retryHeldPage(from: Self.heldPage) { retry in retry.tap() }
    }

    @MainActor
    func testRetryFollowsANewLinkWhileOffline() async throws {
        try await retryHeldPage(from: "runs/link-first") { _ in
            XCUIDevice.shared.system.open(URL(string: "factory://" + Self.heldPage)!)
        }
    }

    private static let heldPage = "runs/link-held?ticket=APP-13"

    @MainActor
    private func retryHeldPage(from first: String, startLoad: (XCUIElement) -> Void) async throws {
        let app = XCUIApplication()
        app.open(URL(string: "factory://" + first)!)
        let retry = app.buttons["Retry connection"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: Self.waitTimeout), "Expected the offline screen for \(first)")
        try await fixture("hold")
        startLoad(retry)
        // Wait for the held request before allowing a replacement to succeed.
        try await fixture("serve")
        XCTAssertTrue(app.staticTexts["Reconnecting"].exists, "The held load should show Reconnecting")
        retry.tap()
        try await fixture("retried")
        XCTAssertTrue(app.webViews.staticTexts["/" + Self.heldPage].firstMatch.waitForExistence(timeout: Self.waitTimeout),
                      "Retry should display \(Self.heldPage)")
    }

    @MainActor
    private func auditContrast(in app: XCUIApplication, title: String) throws {
        // On iOS 27.3 XCTest reports the native title even with white text on #272829.
        // Check the exact title crop in linear light. Leave every other issue to XCTest.
        try app.performAccessibilityAudit(for: .contrast) { issue in
            guard issue.auditType == .contrast, let label = issue.element, label.elementType == .staticText else { return false }
            // A row the bottom of the screen cuts through has too few pixels to measure.
            if label.frame.maxY > app.windows.firstMatch.frame.maxY { return true }
            guard label.label == title,
                  label.frame == app.navigationBars[title].staticTexts[title].frame,
                  let image = label.screenshot().image.cgImage,
                  let gray = CGColorSpace(name: CGColorSpace.linearGray),
                  let context = CGContext(data: nil, width: image.width, height: image.height,
                                          bitsPerComponent: 8, bytesPerRow: image.width,
                                          space: gray, bitmapInfo: CGImageAlphaInfo.none.rawValue),
                  let data = context.data else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            // Both ink and background must cover at least 5% of the label, excluding outliers.
            let pixels = UnsafeBufferPointer(start: data.assumingMemoryBound(to: UInt8.self),
                                             count: image.width * image.height).sorted()
            let margin = pixels.count / 20
            let dark = Double(pixels[margin]) / 255
            let light = Double(pixels[pixels.count - 1 - margin]) / 255
            let ratio = (light + 0.05) / (dark + 0.05)
            print("Navigation title \(title) contrast: \(ratio)")
            return ratio >= 4.5
        }
    }

    @MainActor
    func testSystemSignInThenBackRetracesRelatedTicketToQueue() async throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        // Start from Now, whatever page an earlier test left saved.
        app.launchArguments = ["-factoryLastPage", ""]
        // The retry tests own offline recovery. Automatic reconnection can dismiss Retry during a tap.
        try await fixture("serve")
        app.launch()
        // The system prompt cannot appear until the cold web view has requested native handoff.
        try await fixture("auth-requested")
        let queue = app.buttons["Queue"]
        func tap(_ element: XCUIElement) {
            var frame = CGRect.null
            var changed = Date.distantPast
            waitUntil("a stable tap target for \(element)") {
                guard element.exists, element.isEnabled else { frame = .null; return false }
                let current = element.frame
                if current != frame {
                    frame = current
                    changed = Date()
                    return false
                }
                return !current.isEmpty && Date().timeIntervalSince(changed) >= 0.25 && element.isHittable
            }
            element.tap()
        }
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let consent = system.alerts.buttons["Continue"]
        let appConsent = app.alerts.buttons["Continue"]
        waitUntil("the sign-in consent or the Queue tab") { queue.exists || consent.exists || appConsent.exists }
        if consent.exists { consent.tap() }
        else if appConsent.exists { appConsent.tap() }
        let start = app.buttons["Start a run"].firstMatch
        tap(start)
        XCTAssertTrue(app.webViews.textFields["Ticket number"].firstMatch.waitForExistence(timeout: Self.waitTimeout))
        XCTAssertTrue(app.webViews.buttons["Start next eligible ticket"].firstMatch.isEnabled)
        tap(app.buttons["Back"].firstMatch)
        XCTAssertTrue(start.waitForExistence(timeout: Self.waitTimeout))
        tap(queue)
        let options = app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Start options")).firstMatch
        // The page owns its start options; the app's toolbar draws no button for them.
        tap(options)
        let codex = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Codex")).firstMatch
        tap(codex)
        let selected = app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Start options: Codex")).firstMatch
        tap(selected)
        waitUntil("Start options to close") { !codex.exists }
        // The page runs under the floating toolbar and tab bar instead of stopping above them.
        XCTAssertEqual(app.webViews.firstMatch.frame.maxY, app.windows.firstMatch.frame.maxY, accuracy: 0.5)
        tap(app.buttons["Filter"].firstMatch)
        let search = app.textFields["Find a ticket"].firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: Self.waitTimeout))
        XCTAssertFalse(app.webViews.textFields["Find a ticket"].exists)
        try auditContrast(in: app, title: "Filters")
        let excluded = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Without tags")).firstMatch
        XCTAssertTrue(excluded.label.contains("None"), excluded.label)
        search.tap()
        let emptyValue = search.value as? String
        search.typeText("APP-1")
        XCTAssertEqual(search.value as? String, "APP-1")
        let clearSearch = app.buttons["Clear search"].firstMatch
        waitUntil("the search clear button") { clearSearch.exists }
        clearSearch.tap()
        waitUntil("the empty draft") { !clearSearch.exists && search.value as? String == emptyValue }
        tap(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Project")).firstMatch)
        let example = app.buttons["Example"].firstMatch
        XCTAssertTrue(example.waitForExistence(timeout: Self.waitTimeout))
        try auditContrast(in: app, title: "Project")
        example.tap()
        tap(app.buttons["BackButton"].firstMatch)
        tap(app.buttons["Apply filters"].firstMatch)
        tap(app.buttons["Filter"].firstMatch)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "Project", "Example")).firstMatch.waitForExistence(timeout: Self.waitTimeout))
        tap(app.buttons["Cancel"].firstMatch)
        let ticket = app.links.matching(NSPredicate(format: "label BEGINSWITH %@", "Synthetic ticket APP-1")).firstMatch
        waitUntil("the filter sheet to close") { !search.exists }
        XCTAssertTrue(selected.exists)
        tap(ticket)
        tap(app.staticTexts["A finished blocker"].firstMatch)

        let back = app.buttons["Back"].firstMatch
        XCTAssertTrue(app.webViews.staticTexts["Synthetic ticket APP-90"].firstMatch.waitForExistence(timeout: Self.waitTimeout))
        tap(back)
        XCTAssertTrue(app.webViews.staticTexts["Synthetic ticket APP-1"].firstMatch.waitForExistence(timeout: Self.waitTimeout))
        tap(back)
        XCTAssertTrue(ticket.waitForExistence(timeout: Self.waitTimeout))
        XCTAssertTrue(queue.isSelected)
    }
}
