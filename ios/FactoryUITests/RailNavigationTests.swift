import UIKit
import XCTest

final class RailNavigationTests: XCTestCase {
    @MainActor
    func testColdLaunchReopensTheLastPageWithItsQuery() {
        // A first launch on a freshly booted simulator can take longer than a warm one.
        let timeout: TimeInterval = 30
        let app = XCUIApplication()
        app.terminate()
        let page = "runs/link-last?projects=p&q=upload"
        app.open(URL(string: "factory://" + page)!)
        XCTAssertTrue(app.webViews.staticTexts["/" + page].firstMatch.waitForExistence(timeout: timeout))
        app.terminate()
        app.launch()
        XCTAssertTrue(app.webViews.staticTexts["/" + page].firstMatch.waitForExistence(timeout: timeout))
    }

    @MainActor
    func testRunLinksReachTheRequestedPageOnLaunchAndWhileRunning() {
        let app = XCUIApplication()
        app.terminate()
        let first = "runs/link-first?ticket=APP-12"
        app.open(URL(string: "factory://" + first)!)
        let retry = app.buttons["Retry connection"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        retry.tap()
        XCTAssertTrue(app.webViews.staticTexts["/" + first].firstMatch.waitForExistence(timeout: 10))
        let next = "runs/link-second?ticket=APP-13"
        XCUIDevice.shared.system.open(URL(string: "factory://" + next)!)
        XCTAssertTrue(app.webViews.staticTexts["/" + next].firstMatch.waitForExistence(timeout: 10))
    }

    @MainActor
    func testRetryReplacesALoadThatHangs() {
        let app = XCUIApplication()
        app.terminate()
        let page = "runs/link-held"
        app.open(URL(string: "factory://" + page)!)
        let retry = app.buttons["Retry connection"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        retry.tap()
        // The fixture holds this attempt until the run ends.
        XCTAssertTrue(app.staticTexts["Reconnecting"].waitForExistence(timeout: 10))
        retry.tap()
        XCTAssertTrue(app.webViews.staticTexts["/" + page].firstMatch.waitForExistence(timeout: 10))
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
    func testSystemSignInThenBackRetracesRelatedTicketToQueue() throws {
        continueAfterFailure = false
        let timeout: TimeInterval = 30
        let app = XCUIApplication()
        // Start from Now, whatever page an earlier test left saved.
        app.launchArguments = ["-factoryLastPage", ""]
        app.launch()
        let queue = app.buttons["Queue"]
        func tap(_ element: XCUIElement) {
            XCTAssertTrue(element.waitForExistence(timeout: timeout), "Missing \(element)")
            element.tap()
        }
        XCTAssertTrue(app.staticTexts["Factory is unreachable"].waitForExistence(timeout: timeout))
        tap(app.buttons["Retry connection"].firstMatch)
        tap(app.buttons["Sign in with SSO"])
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let consent = system.alerts.buttons["Continue"]
        let appConsent = app.alerts.buttons["Continue"]
        let ready = NSPredicate { _, _ in queue.exists || consent.exists || appConsent.exists }
        expectation(for: ready, evaluatedWith: nil)
        waitForExpectations(timeout: timeout)
        if consent.exists { consent.tap() }
        else if appConsent.exists { appConsent.tap() }
        let start = app.buttons["Start a run"].firstMatch
        tap(start)
        XCTAssertTrue(app.webViews.textFields["Ticket number"].firstMatch.waitForExistence(timeout: timeout))
        XCTAssertTrue(app.webViews.buttons["Start next eligible ticket"].firstMatch.isEnabled)
        tap(app.buttons["Back"].firstMatch)
        XCTAssertTrue(start.waitForExistence(timeout: timeout))
        tap(queue)
        let options = app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Start options")).firstMatch
        // The page owns its start options; the app's toolbar draws no button for them.
        tap(options)
        tap(app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Codex")).firstMatch)
        XCTAssertTrue(app.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Start options: Codex")).firstMatch.waitForExistence(timeout: timeout))
        tap(options)
        // The page runs under the floating toolbar and tab bar instead of stopping above them.
        XCTAssertEqual(app.webViews.firstMatch.frame.maxY, app.windows.firstMatch.frame.maxY, accuracy: 0.5)
        tap(app.buttons["Filter"].firstMatch)
        let search = app.textFields["Find a ticket"].firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: timeout))
        XCTAssertFalse(app.webViews.textFields["Find a ticket"].exists)
        try auditContrast(in: app, title: "Filters")
        tap(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Project")).firstMatch)
        let example = app.buttons["Example"].firstMatch
        XCTAssertTrue(example.waitForExistence(timeout: timeout))
        try auditContrast(in: app, title: "Project")
        example.tap()
        tap(app.buttons["BackButton"].firstMatch)
        tap(app.buttons["Apply filters"].firstMatch)
        tap(app.buttons["Filter"].firstMatch)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "Project", "Example")).firstMatch.waitForExistence(timeout: timeout))
        tap(app.buttons["Cancel"].firstMatch)
        let ticket = app.links.matching(NSPredicate(format: "label BEGINSWITH %@", "Synthetic ticket APP-1")).firstMatch
        tap(ticket)
        tap(app.staticTexts["A finished blocker"].firstMatch)

        let back = app.buttons["Back"].firstMatch
        XCTAssertTrue(app.webViews.staticTexts["Synthetic ticket APP-90"].firstMatch.waitForExistence(timeout: timeout))
        tap(back)
        XCTAssertTrue(app.webViews.staticTexts["Synthetic ticket APP-1"].firstMatch.waitForExistence(timeout: timeout))
        tap(back)
        XCTAssertTrue(ticket.waitForExistence(timeout: timeout))
        XCTAssertTrue(queue.isSelected)
    }
}
