import UIKit
import XCTest

final class RailNavigationTests: XCTestCase {
    // A first launch on a freshly booted simulator can take longer than a warm one.
    private static let waitTimeout: TimeInterval = 30
    @MainActor private lazy var app = XCUIApplication()

    @MainActor
    private func stopApp() {
        if app.state != .notRunning {
            app.terminate()
            XCTAssertTrue(app.wait(for: .notRunning, timeout: Self.waitTimeout), "Previous app process still running")
        }
    }

    @MainActor
    override func setUp() async throws {
        continueAfterFailure = false
        // Avoid mirroring the accessibility tree to the runner on every WebKit query.
        app.launchEnvironment["OS_ACTIVITY_DT_MODE"] = "NO"
        stopApp()
        try await fixture("reset")
    }

    @MainActor
    private func waitUntil(_ state: @autoclosure () -> String, condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(Self.waitTimeout)
        while !condition() {
            guard Date() < deadline else { return XCTFail("Timed out waiting for \(state())") }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
    }

    @MainActor
    func testColdLaunchReopensTheLastPageWithItsQuery() {
        let page = "runs/link-last?projects=p&q=upload"
        app.open(URL(string: "factory://" + page)!)
        XCTAssertTrue(app.webViews.staticTexts["/" + page].firstMatch.waitForExistence(timeout: Self.waitTimeout))
        stopApp()
        app.launch()
        XCTAssertTrue(app.webViews.staticTexts["/" + page].firstMatch.waitForExistence(timeout: Self.waitTimeout))
    }

    @MainActor
    func testRunLinksReachTheRequestedPageOnLaunchAndWhileRunning() async throws {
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
            waitUntil("a stable tap target for \(element), last enabled frame \(frame)") {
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
        // Consent only opens the browser. Wait for WebKit to return with the session cookie.
        try await fixture("signed-in")
        // Serving HTML precedes the rail message. Queue appears when the app installs the signed-in tabs.
        XCTAssertTrue(queue.waitForExistence(timeout: Self.waitTimeout), "Missing native Queue after sign-in")
        let start = app.toolbars.buttons["Start a run"].firstMatch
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
