import UIKit
import WebKit
import XCTest
@testable import Factory

@MainActor
private extension UIView {
    func find<T: UIView>(_ type: T.Type, where matches: (T) -> Bool = { _ in true }) -> T? {
        if let item = self as? T, matches(item) { return item }
        for child in subviews {
            if let match = child.find(type, where: matches) { return match }
        }
        return nil
    }
}

@MainActor
final class RecoveryTests: XCTestCase {
    func testRetryReplacesALoadThatHangs() async throws {
        try await recover(size: CGSize(width: 390, height: 844), style: .light, category: .large, newLink: false)
    }

    func testRetryFollowsANewLinkWhileOffline() async throws {
        try await recover(size: CGSize(width: 669, height: 951), style: .dark, category: .accessibilityLarge, newLink: true)
    }

    private func recover(size: CGSize, style: UIUserInterfaceStyle, category: UIContentSizeCategory,
                         newLink: Bool) async throws {
        try await fixture("reset")
        // Publish UIKit's accessibility tree for the mount and restore the simulator setting afterwards.
        let library = try XCTUnwrap(dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW))
        defer { dlclose(library) }
        let read = unsafeBitCast(try XCTUnwrap(dlsym(library, "_AXSAutomationEnabled")),
                                 to: (@convention(c) () -> Int32).self)
        let set = unsafeBitCast(try XCTUnwrap(dlsym(library, "_AXSSetAutomationEnabled")),
                                to: (@convention(c) (Int32) -> Void).self)
        let saved = read()
        set(1)
        defer { set(saved) }
        let name = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        let controller = FactoryController(defaults: defaults, dataStore: .nonPersistent(), network: nil)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        defer {
            window.find(WKWebView.self)?.stopLoading()
            controller.disconnect()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKey()
            defaults.removePersistentDomain(forName: name)
        }
        let held = "runs/link-held?ticket=APP-13"
        controller.openLink(URL(string: "factory://" + (newLink ? "runs/link-first" : held))!)
        window.frame = CGRect(origin: .zero, size: size)
        window.overrideUserInterfaceStyle = style
        window.traitOverrides.preferredContentSizeCategory = category
        window.rootViewController = controller
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        // Wait for the mounted WebKit process to receive its own 404 before checking the rendered state.
        try await fixture("offline")

        func retry(_ state: String) async throws -> UIButton {
            return try await rendered(state, scene: scene) {
                guard let screen = window.find(UIContentUnavailableView.self) else { return nil }
                guard screen.find(UILabel.self, where: { $0.text == state }) != nil,
                      let button = screen.find(UIButton.self, where: { $0.accessibilityLabel == "Retry connection" }),
                      button.isEnabled, button.isAccessibilityElement, !button.bounds.isEmpty else { return nil }
                let frame = button.convert(button.bounds, to: window)
                guard let hit = window.hitTest(CGPoint(x: frame.midX, y: frame.midY), with: nil),
                      hit.isDescendant(of: button) else { return nil }
                XCTAssertTrue(window.bounds.contains(frame), "\(frame) outside \(window.bounds)")
                XCTAssertEqual(screen.bounds.size, size)
                XCTAssertEqual(button.traitCollection.userInterfaceStyle, style)
                XCTAssertEqual(button.traitCollection.preferredContentSizeCategory, category)
                return button
            }
        }

        let first = try await retry("Forge is unreachable")
        try await fixture("hold")
        if newLink {
            controller.openLink(URL(string: "factory://" + held)!)
        } else {
            first.sendActions(for: .primaryActionTriggered)
        }
        // The server opens the gate only once it has received the hung request.
        try await fixture("serve")
        let replacement = try await retry("Reconnecting")
        replacement.sendActions(for: .primaryActionTriggered)
        try await fixture("retried")
        let page: WKWebView = try await rendered("the replacement page", scene: scene) {
            guard window.find(UIContentUnavailableView.self) == nil,
                  let web = window.find(WKWebView.self), !web.isLoading else { return nil }
            return web
        }
        let body = try await page.evaluateJavaScript("document.body.innerText")
        XCTAssertEqual(body as? String, "/" + held)
        XCTAssertEqual(page.convert(page.bounds, to: window).maxY, window.bounds.maxY, accuracy: 0.5)
    }

    private func rendered<T>(_ state: String, scene: UIWindowScene, read: () -> T?) async throws -> T {
        let deadline = ContinuousClock.now + .seconds(10)
        repeat {
            if let result = read() { return result }
            let frame = XCTestExpectation(description: state)
            let link = UIUpdateLink(windowScene: scene)
            link.addAction(to: .afterCATransactionCommit) { link, _ in
                link.isEnabled = false
                frame.fulfill()
            }
            link.requiresContinuousUpdates = true
            link.isEnabled = true
            defer { link.isEnabled = false }
            let left = ContinuousClock.now.duration(to: deadline).components
            let timeout = Double(left.seconds) + Double(left.attoseconds) / 1e18
            if timeout <= 0 { break }
            if await XCTWaiter().fulfillment(of: [frame], timeout: timeout) != .completed { break }
        } while ContinuousClock.now < deadline
        return try XCTUnwrap(read(), "Waiting for \(state)")
    }
}
