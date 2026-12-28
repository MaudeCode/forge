import SwiftUI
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

    func testPairingAndLogoutForgetThePrivatePage() async throws {
        try await session(installed: false)
    }

    func testInstalledCookieOpensTheRunUntilRevoked() async throws {
        try await session(installed: true)
    }

    func testOfflinePageShowsLastKnownWaitingCount() async throws {
        try await fixture("reset")
        try await fixture("installed")
        try await mount("runs/paired", size: CGSize(width: 390, height: 844), style: .light,
                        category: .large, store: .nonPersistent(), cookie: installedCookie()) { window, scene, controller, _ in
            try await fixture("signed-in")
            let page: WKWebView = try await rendered("signed-in dashboard", scene: scene) {
                guard !controller.isTabBarHidden else { return nil }
                return window.find(WKWebView.self)
            }
            _ = try await page.callAsyncJavaScript("""
                const { applyState } = await import("/lib/store.js")
                applyState({status:{jobs:[{id:"a", state:"waiting"},{id:"b", state:"waiting"}]}})
                """, arguments: [:], in: nil, contentWorld: .page)
            let _: UITabBarItem = try await rendered("two waiting runs", scene: scene) {
                controller.tabBar.items?.first { $0.badgeValue == "2" }
            }
            controller.openLink(URL(string: "factory://")!)
            let screen: UIContentUnavailableView = try await rendered("unreachable dashboard", scene: scene) {
                guard let screen = window.find(UIContentUnavailableView.self),
                      screen.find(UILabel.self, where: { $0.text == "Forge is unreachable" }) != nil else { return nil }
                return screen
            }
            XCTAssertEqual((screen.configuration as? UIContentUnavailableConfiguration)?.secondaryText, "Last known status · Read only\n2 runs waiting")
        }
    }

    private func installedCookie() throws -> HTTPCookie {
        try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields: [
            "Set-Cookie": "factory_session=installed; Path=/; HttpOnly; SameSite=Strict"
        ], for: URL(string: "http://localhost")!).first)
    }

    private func session(installed: Bool) async throws {
        try await fixture("reset")
        try await fixture(installed ? "installed" : "pairing")
        let store = WKWebsiteDataStore.nonPersistent()
        let cookie = installed ? try installedCookie() : nil
        try await mount("runs/paired?ticket=APP-42", size: CGSize(width: 390, height: 844), style: .light,
                        category: .large, store: store, cookie: cookie) { window, scene, controller, defaults in
            func login(_ state: String) async throws -> SignIn {
                try await rendered(state, scene: scene) {
                    guard let screen = controller.selectedViewController as? UIHostingController<SignIn>,
                          screen.view.window === window, !screen.rootView.busy else { return nil }
                    return screen.rootView
                }
            }
            if !installed {
                let form = try await login("pairing")
                XCTAssertTrue(form.pairing)
                let target = try XCTUnwrap(window.find(WKWebView.self), "WebKit must stay mounted for the cookie handoff")
                XCTAssertTrue(target.configuration.websiteDataStore === store)
                XCTAssertNil(target.url)
                form.submit(String(repeating: "a", count: 32))
            }
            // Start the layout check after the authenticated page has loaded the rail modules.
            try await fixture("signed-in")
            let page: WKWebView = try await rendered("the authenticated run", scene: scene) {
                guard !controller.isTabBarHidden, let web = window.find(WKWebView.self),
                      web.url?.path == "/runs/paired", !web.isLoading else { return nil }
                return web
            }
            XCTAssertEqual(page.url?.query, "ticket=APP-42")
            XCTAssertNotNil(defaults.string(forKey: FactoryScene.lastPageKey))
            _ = try await page.callAsyncJavaScript("""
                localStorage.setItem("private", "previous account");
                if (expired) {
                    try { await (await import("/lib/api.js")).api("/api/state") }
                    catch (error) { if (error.status !== 401) throw error }
                } else await (await import("/lib/connection.js")).logout()
                """, arguments: ["expired": installed], in: nil, contentWorld: .page)
            let signedOut = try await login("a fresh login after the session ends")
            XCTAssertTrue(signedOut.pairing)
            let next = try XCTUnwrap(window.find(WKWebView.self))
            XCTAssertFalse(next === page)
            XCTAssertNil(next.url)
            XCTAssertNil(defaults.string(forKey: FactoryScene.lastPageKey))
            let cookies = await store.httpCookieStore.allCookies()
            XCTAssertTrue(cookies.isEmpty)
            let records = await store.dataRecords(ofTypes: [WKWebsiteDataTypeLocalStorage])
            XCTAssertTrue(records.isEmpty)
        }
    }

    private func mount(_ link: String, size: CGSize, style: UIUserInterfaceStyle, category: UIContentSizeCategory,
                       store: WKWebsiteDataStore, cookie: HTTPCookie? = nil,
                       body: @MainActor (UIWindow, UIWindowScene, FactoryController, UserDefaults) async throws -> Void) async throws {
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
        let directory = FileManager.default.temporaryDirectory.appending(path: name)
        defer { try? FileManager.default.removeItem(at: directory) }
        let controller = FactoryController(defaults: defaults, dataStore: store, network: nil, liveDirectory: directory)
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
        controller.openLink(URL(string: "factory://" + link)!)
        window.frame = CGRect(origin: .zero, size: size)
        window.overrideUserInterfaceStyle = style
        window.traitOverrides.preferredContentSizeCategory = category
        if let cookie {
            // Seed the installed state before the app probes it, with WebKit already on screen.
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = store
            let previousApp = UIViewController()
            previousApp.view = WKWebView(frame: window.bounds, configuration: configuration)
            window.rootViewController = previousApp
            window.makeKeyAndVisible()
            await store.httpCookieStore.setCookie(cookie)
        }
        window.rootViewController = controller
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        try await body(window, scene, controller, defaults)
    }

    private func recover(size: CGSize, style: UIUserInterfaceStyle, category: UIContentSizeCategory,
                         newLink: Bool) async throws {
        try await fixture("reset")
        let held = "runs/link-held?ticket=APP-13"
        try await mount(newLink ? "runs/link-first" : held, size: size, style: style, category: category, store: .nonPersistent()) {
            window, scene, controller, _ in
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
    }

    private func rendered<T>(_ state: String, scene: UIWindowScene, read: @MainActor () -> T?) async throws -> T {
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
