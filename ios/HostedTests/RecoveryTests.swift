import SwiftUI
import UIKit
import WebKit
import XCTest
@testable import Factory

/// Holds the app's automatic retries until the test fires them.
@MainActor
private final class RetryTimer {
    private(set) var waits: [Duration] = []
    private var fired = 0

    func fire() { fired += 1 }

    func wait(_ delay: Duration) async throws {
        waits.append(delay)
        let turn = waits.count
        while fired < turn { try await Task.sleep(for: .milliseconds(10)) }
    }
}

@MainActor
final class RecoveryTests: XCTestCase {
    override func setUp() async throws {
        // The host launches a real controller with standard defaults. Stop its session
        // probe before it can consume a test response and persist a manual sign-in.
        for scene in UIApplication.shared.connectedScenes {
            let root = (scene.delegate as? FactoryScene)?.window?.rootViewController
            (root as? FactoryController)?.disconnect()
        }
        try await fixture("reset")
    }

    func testRetryReplacesALoadThatHangs() async throws {
        try await recover(size: CGSize(width: 390, height: 844), style: .light, category: .large, newLink: false)
    }

    func testRetryFollowsANewLinkWhileOffline() async throws {
        try await recover(size: CGSize(width: 669, height: 951), style: .dark, category: .accessibilityLarge, newLink: true)
    }

    func testUnreachableLaunchKeepsTryingUntilForgeAnswers() async throws {
        let link = "runs/link-held?ticket=APP-13", timer = RetryTimer()
        try await fixture("gateway")
        try await mount(link, size: CGSize(width: 390, height: 844), style: .light, category: .large,
                        store: .nonPersistent(), timer: timer) { window, scene, _, _ in
            // Each failed attempt starts the next wait, so a new wait proves that the attempt before it ran.
            func unreachable(after waits: [Duration]) async throws -> UIContentUnavailableView {
                try await self.rendered("an unreachable screen waiting \(waits)", scene: scene) {
                    guard timer.waits == waits, let screen = window.find(UIContentUnavailableView.self),
                          screen.find(UILabel.self, where: { $0.text == "Forge is unreachable" }) != nil else { return nil }
                    return screen
                }
            }
            let first = try await unreachable(after: [.seconds(1)])
            timer.fire()
            let second = try await unreachable(after: [.seconds(1), .seconds(2)])
            XCTAssertTrue(first === second, "An automatic attempt must not replace the screen")
            // The session check now succeeds and the page itself fails.
            try await fixture("fail")
            timer.fire()
            _ = try await unreachable(after: [.seconds(1), .seconds(2), .seconds(4)])
            try await fixture("serve")
            timer.fire()
            let _: WKWebView = try await self.rendered("the requested page without a tap", scene: scene) {
                guard window.find(UIContentUnavailableView.self) == nil,
                      let web = window.find(WKWebView.self), !web.isLoading, web.title == "/" + link else { return nil }
                return web
            }
        }
    }

    func testPairingAndLogoutForgetThePrivatePage() async throws {
        try await session(installed: false)
    }

    func testInstalledCookieOpensTheRunUntilRevoked() async throws {
        try await session(installed: true)
    }

    func testNativeDashboardUsesSystemBarsAndKeepsQueueClear() async throws {
        try await mount("", size: CGSize(width: 390, height: 665), style: .dark,
                        category: .large, store: .nonPersistent(), installed: true, native: true) { window, scene, controller, _ in
            _ = try await self.element("APP-1", window, scene)
            XCTAssertFalse(controller.isTabBarHidden)
            XCTAssertEqual(controller.tabBar.items?.map(\.title), ["Now", "Queue", "Runs", "Sources", "Controls"])
            let nav = try XCTUnwrap(controller.selectedViewController as? UINavigationController)
            let root = try XCTUnwrap(nav.topViewController)
            let commands = (root.toolbarItems ?? []) + (root.navigationItem.rightBarButtonItems ?? [])
            XCTAssertTrue(commands.contains { $0.accessibilityLabel == "Start a run" }, "Start belongs in the system toolbar")
            XCTAssertNil(self.visibleElement("Nothing needs you.", in: window))
            XCTAssertNotNil(self.visibleElement("APP-2", in: window), "Show review work without scrolling past an empty section")
            window.frame.size = CGSize(width: 951, height: 669)
            controller.openLink(URL(string: "factory://queue")!)
            let summary = try await self.element("Queue on", window, scene)
            let tab = try await self.element("Up next · 228", window, scene)
            XCTAssertLessThanOrEqual(summary.accessibilityFrame.maxY, tab.accessibilityFrame.minY,
                                     "Queue status must stay above the bottom section switcher")
            let queue = try XCTUnwrap(controller.selectedViewController as? UINavigationController)
            let list = try XCTUnwrap(queue.topViewController)
            controller.tabBarController(controller, didSelect: queue)
            XCTAssertTrue(queue.topViewController === list, "Retapping Queue must scroll the existing list without reloading it")
            XCTAssertNil(window.find(WKWebView.self))
        }
    }

    func testWideQueueKeepsItsListWhenSelectingATicket() async throws {
        try await mount("queue", size: CGSize(width: 951, height: 669), style: .dark,
                        category: .large, store: .nonPersistent(), installed: true, native: true) { window, scene, controller, _ in
            let ticket = try await self.element("APP-8 · Preserve the saved workspace", window, scene)
            let nav = try XCTUnwrap(controller.selectedViewController as? UINavigationController)
            let list = try XCTUnwrap(nav.topViewController)
            XCTAssertTrue(ticket.accessibilityActivate())
            _ = try await self.element("Check build 8", window, scene)
            _ = try await self.element("Resize panes", window, scene)
            XCTAssertTrue(nav.topViewController === list, "Opening the inspector must not push another copy of Queue")
            try self.press(UIKeyCommand.inputEscape, in: controller)
            let _: Bool = try await self.rendered("dismiss the inspector", scene: scene) {
                self.visibleElement("Resize panes", in: window) == nil && nav.topViewController === list ? true : nil
            }
        }
    }

    func testDuoToolbarOpensStartChoicesAndKeepsRunActionsFlat() async throws {
        try await mount("runs", size: CGSize(width: 390, height: 665), style: .dark,
                        category: .large, store: .nonPersistent(), installed: true, native: true) { window, scene, controller, _ in
            @MainActor func items() throws -> [UIBarButtonItem] {
                let nav = try XCTUnwrap(controller.selectedViewController as? UINavigationController)
                let root = try XCTUnwrap(nav.topViewController)
                return (root.toolbarItems ?? []) + (root.navigationItem.rightBarButtonItems ?? [])
            }
            _ = try await self.element("Recent work", window, scene)
            let runs = try items()
            XCTAssertLessThanOrEqual(runs.count, 3, "Prevent UIKit from overflowing a More menu into a second menu")
            XCTAssertTrue(runs.contains { $0.accessibilityLabel == "Filter runs" })
            let more = try XCTUnwrap(runs.first { $0.menu != nil }?.menu)
            XCTAssertTrue(more.children.allSatisfy { $0 is UIAction })
            // Discovery offers a ticket start but no free-standing composer.
            XCTAssertFalse(runs.contains { $0.accessibilityLabel == "Start a run" })
            XCTAssertTrue(runs.contains { $0.accessibilityLabel == "Refresh" })
            XCTAssertTrue(Set(more.children.map(\.title)).isSuperset(of: ["Copy page link", "Run summary"]))

            controller.openLink(URL(string: "factory://queue")!)
            _ = try await self.element("Queue on", window, scene)
            let queue: [UIBarButtonItem] = try await self.rendered("live Queue menu", scene: scene) {
                guard let bar = try? items(), bar.contains(where: { $0.accessibilityLabel == "Start options" && $0.isEnabled }) else { return nil }
                return bar
            }
            XCTAssertFalse(queue.contains { $0.accessibilityLabel == "Select tickets" }, "Do not waste a slot on unavailable selection")
            let options = try XCTUnwrap(queue.first { $0.accessibilityLabel == "Start options" }?.menu,
                                        "Start options must open directly from the system bar")
            let fields = options.children.compactMap { $0 as? UIMenu }
            XCTAssertEqual(fields.map(\.title), ["Model preset", "Override limits"])
            let limits = try XCTUnwrap(fields.last).children.compactMap { $0 as? UIAction }
            XCTAssertEqual(limits.filter { $0.state == .on }.map(\.title), ["Idle time"])
            UIControl().sendAction(try XCTUnwrap(limits.last))
            let _: Bool = try await self.rendered("updated start preferences", scene: scene) {
                guard let menu = try? items().first(where: { $0.accessibilityLabel == "Start options" })?.menu,
                      let group = menu.children.last as? UIMenu else { return nil }
                return group.children.compactMap { $0 as? UIAction }.filter { $0.state == .on }.count == 2 ? true : nil
            }
            XCTAssertNil(self.visibleElement("Override limits", in: window))
        }
    }

    private func shortcut(_ input: String, in controller: FactoryController) -> UIKeyCommand? {
        let modifiers: UIKeyModifierFlags = input == UIKeyCommand.inputEscape ? [] : .command
        return controller.keyCommands?.first { $0.input == input && $0.modifierFlags == modifiers }
    }

    private func press(_ input: String, in controller: FactoryController) throws {
        let key = try XCTUnwrap(shortcut(input, in: controller), "Missing keyboard command for \(input)")
        let action = try XCTUnwrap(key.action)
        XCTAssertTrue(UIApplication.shared.sendAction(action, to: controller, from: key, for: nil))
    }

    func testQueueRetainsRowsDuringOutageAndRecoversInPlace() async throws {
        let size = try XCTUnwrap((UIApplication.shared.connectedScenes.first as? UIWindowScene)?.effectiveGeometry.coordinateSpace.bounds.size)
        try await mount("queue", size: size, style: .dark, category: .large, store: .nonPersistent(),
                        installed: true, native: true) { window, scene, controller, _ in
            let ticket = "APP-8 · Preserve the saved workspace"
            _ = try await self.element(ticket, window, scene)
            try await fixture("disconnect")
            try await self.activateToolbar("Refresh", in: window, scene: scene)
            let offline = "Can’t connect to Forge"
            let result: String = try await self.rendered("offline status", scene: scene) {
                [offline, "Couldn’t load this page"].first { self.visibleElement($0, in: window) != nil }
            }
            XCTAssertEqual(result, offline)
            let row = try XCTUnwrap(self.visibleElement(ticket, in: window), "A failed read must preserve cached rows")
            XCTAssertTrue(row.accessibilityTraits.contains(.notEnabled))
            try await fixture("reconnect")
            controller.resume()
            let _: Bool = try await self.rendered("revalidated Queue", scene: scene) {
                guard self.visibleElement(offline, in: window) == nil,
                      let fresh = self.visibleElement(ticket, in: window) else { return nil }
                return fresh.accessibilityTraits.contains(.notEnabled) ? nil : true
            }
        }
    }

    func testNativeKeyboardCommandsFollowTheVisiblePage() async throws {
        try await mount("runs", size: CGSize(width: 390, height: 844), style: .light,
                        category: .large, store: .nonPersistent(), installed: true, native: true) { window, scene, controller, _ in
            _ = try await self.element("Recent work", window, scene)
            XCTAssertNotNil(self.shortcut("f", in: controller), "Runs must offer Command-F")
            controller.openLink(URL(string: "factory://settings")!)
            let field: UITextField = try await self.rendered("editable setting", scene: scene) {
                window.find(UITextField.self) { !$0.bounds.isEmpty && $0.isEnabled }
            }
            XCTAssertNil(self.shortcut("f", in: controller))
            XCTAssertNil(self.shortcut("s", in: controller))
            self.enterText("review.md", in: field)
            _ = try await self.element("Projects · Unsaved", window, scene)
            try self.press("s", in: controller)
            _ = try await self.element("Settings saved.", window, scene)
            XCTAssertNil(self.shortcut("s", in: controller))
            try self.press(UIKeyCommand.inputEscape, in: controller)
            _ = try await self.element("Recent work", window, scene)
            try self.press("f", in: controller)
            _ = try await self.element("Apply filters", window, scene)
        }
    }

    func testInstalledSessionNavigatesNativeScreensAndRollsBackAtTheSameAddress() async throws {
        try await mount("runs?state=waiting", size: CGSize(width: 390, height: 844), style: .light,
                        category: .large, store: .nonPersistent(), installed: true, native: true) { window, scene, controller, defaults in
            guard try await fixture("native-read").statusCode == 204 else { return }
            let item = try await self.element("Recent work", window, scene)
            var red: CGFloat = 0
            XCTAssertTrue(controller.view.tintColor.getRed(&red, green: nil, blue: nil, alpha: nil))
            XCTAssertEqual(red, 18.0 / 255, accuracy: 0.001, "Restore the server palette before the first useful screen")
            XCTAssertTrue(item.accessibilityActivate())
            let ticket = try await self.element("APP-8", window, scene)
            XCTAssertTrue(ticket.accessibilityActivate())
            _ = try await self.element("Check build 8", window, scene)
            window.frame.size = CGSize(width: 951, height: 585)
            let related = try await self.element("APP-9", window, scene)
            XCTAssertTrue(related.accessibilityActivate())
            _ = try await self.element("Check build 9", window, scene)
            _ = try await self.element("Back", window, scene)
            let nav = try XCTUnwrap(controller.selectedViewController as? UINavigationController)
            // UIKit owns Back and swipe-back. Both pop the same stack, even
            // when the test window is larger than the simulator display.
            let _: Bool = try await self.rendered("finished pushing the related ticket", scene: scene) {
                nav.transitionCoordinator == nil ? true : nil
            }
            let depth = nav.viewControllers.count
            try self.press(UIKeyCommand.inputEscape, in: controller)
            _ = try await self.element("Check build 8", window, scene)
            let _: Bool = try await self.rendered("returned to the parent ticket", scene: scene) {
                nav.transitionCoordinator == nil && nav.viewControllers.count == depth - 1 ? true : nil
            }
            controller.tabBarController(controller, didSelect: nav)
            _ = try await self.element("Recent work", window, scene)
            XCTAssertEqual(defaults.string(forKey: FactoryScene.lastPageKey).flatMap(URL.init(string:))?.query, "state=waiting",
                           "Returning to a native tab must restore its last filter")
            controller.openLink(URL(string: "factory://runs/run-1")!)
            _ = try await self.element("Check the build", window, scene)
            XCTAssertNil(window.find(WKWebView.self))
            XCTAssertNotNil(self.visibleElement("Resize panes", in: window), "Expanded native detail needs its resizable list")
            // UIKit positions the tab bar against the display, even when the test
            // enlarges just the window for the split view. Check its real bounds.
            window.frame = scene.effectiveGeometry.coordinateSpace.bounds
            window.layoutIfNeeded()
            let content = try XCTUnwrap(nav.topViewController?.view)
            let _: Bool = try await self.rendered("folded detail clears the system controls", scene: scene) {
                let safe = content.convert(content.safeAreaLayoutGuide.layoutFrame, to: window)
                let title = self.visibleElement("Check the build", in: window)
                guard content.bounds.width <= window.bounds.width, let title else { return nil }
                return safe.contains(window.convert(title.accessibilityFrame, from: nil)) ? true : nil
            }
            XCTAssertEqual(defaults.string(forKey: FactoryScene.lastPageKey).flatMap(URL.init(string:))?.path, "/runs/run-1")
            try await fixture("rollback")
            controller.openLink(URL(string: "factory://runs?q=kept")!)
            let page: WKWebView = try await rendered("legacy Runs with original query", scene: scene) {
                window.find(WKWebView.self) { $0.url?.query == "q=kept" && !$0.isLoading }
            }
            XCTAssertEqual(page.url?.path, "/runs")
        }
    }

    func testSettingsRollbackKeepsTheRequestedAddress() async throws {
        try await mount("runs", size: CGSize(width: 390, height: 844), style: .light,
                        category: .large, store: .nonPersistent(), installed: true, native: true) { window, scene, controller, _ in
            _ = try await self.element("Recent work", window, scene)
            try await fixture("rollback")
            controller.openLink(URL(string: "factory://settings/models?model=kept")!)
            let result: String = try await self.rendered("settings compatibility response", scene: scene) {
                if let web = window.find(WKWebView.self), let url = web.url, !web.isLoading {
                    return url.path + "?" + (url.query ?? "")
                }
                return self.visibleElement("Settings unavailable", in: window) == nil ? nil : "stranded in Settings"
            }
            XCTAssertEqual(result, "/settings/models?model=kept")
        }
    }

    func testRailFollowsWaitingRunsWithoutOpeningNow() async throws {
        try await mount("runs", size: CGSize(width: 390, height: 844), style: .light,
                        category: .large, store: .nonPersistent(), installed: true, native: true) { window, scene, controller, _ in
            _ = try await self.element("Recent work", window, scene)
            @MainActor func needsAttention() -> String? {
                controller.tabBar.items?.first { $0.title == "Now" }?.badgeValue
            }
            // The second poll means the client consumed the first waiting-job snapshot.
            try await fixture("next-poll")
            XCTAssertEqual(needsAttention(), "4", "Show waiting runs and server issues on a direct Runs launch")
            try await fixture("more-waiting")
            controller.resume()
            let _: Bool = try await self.rendered("updated Now count on Runs", scene: scene) {
                needsAttention() == "5" ? true : nil
            }
            XCTAssertNotNil(self.visibleElement("Recent work", in: window))
        }
    }

    func testRunsSummaryFallsBackToTheCachedWaitingCount() async throws {
        try await mount("runs", size: CGSize(width: 390, height: 844), style: .light,
                        category: .large, store: .nonPersistent(), installed: true) { window, scene, controller, _ in
            // Check the online and offline states of the same authenticated Runs page.
            let (page, items): (WKWebView, [UIBarButtonItem]) = try await rendered("Runs toolbar", scene: scene) {
                guard !controller.isTabBarHidden, let page = window.find(WKWebView.self),
                      let nav = controller.selectedViewController as? UINavigationController,
                      !nav.isToolbarHidden, let items = nav.topViewController?.toolbarItems,
                      items.contains(where: { $0.accessibilityLabel == "Start a run" }) else { return nil }
                return (page, items)
            }
            let entry = try XCTUnwrap(items.first { $0.accessibilityLabel == "Run summary" })
            XCTAssertTrue(entry.isEnabled)
            XCTAssertNotNil(entry.image)
            _ = try await page.callAsyncJavaScript("""
                const { applyState } = await import("/lib/store.js")
                applyState({status:{jobs:[{id:"a", state:"waiting"},{id:"b", state:"waiting"}]}})
                """, arguments: [:], in: nil, contentWorld: .page)
            let _: UITabBarItem = try await rendered("two waiting runs", scene: scene) {
                controller.tabBar.items?.first { $0.badgeValue == "2" }
            }
            controller.openLink(URL(string: "factory://")!)
            try await fixture("offline")
            let screen: UIContentUnavailableView = try await rendered("unreachable dashboard", scene: scene) {
                guard let screen = window.find(UIContentUnavailableView.self),
                      screen.find(UILabel.self, where: { $0.text == "Forge is unreachable" }) != nil else { return nil }
                return screen
            }
            XCTAssertEqual((screen.configuration as? UIContentUnavailableConfiguration)?.secondaryText, "Last known status · Read only\n2 runs waiting")
        }
    }

    func testStartLinkRequiresReviewAndDecliningKeepsTheDraft() async throws {
        try await mount("start?ticket=APP-8", size: CGSize(width: 390, height: 844), style: .light,
                        category: .large, store: .nonPersistent(), installed: true) { window, scene, controller, _ in
            let review = try await self.element("Review start", window, scene)
            let sheet = try XCTUnwrap(controller.presentedViewController as? UIHostingController<StartScreen>)
            let live = sheet.rootView.live
            let field = try XCTUnwrap(window.find(UITextField.self) { $0.text == "8" })
            XCTAssertTrue(review.accessibilityTraits.contains(.button))
            XCTAssertTrue(live.starts.isEmpty)
            XCTAssertTrue(review.accessibilityActivate())
            _ = try await self.element("Start APP-8?", window, scene)
            try await self.activateToolbar("Cancel", in: window, scene: scene)
            let _: Bool = try await self.rendered("closed Start review", scene: scene) {
                sheet.presentedViewController == nil ? true : nil
            }
            window.frame.size = CGSize(width: 669, height: 951)
            let limits = try await self.element("Override limits", window, scene)
            XCTAssertEqual(limits.accessibilityValue, "None", "Opening a ticket link must not turn on overrides")
            XCTAssertEqual(window.find(UITextField.self) { $0.text == "8" }?.text, field.text)
            XCTAssertTrue(live.starts.isEmpty)
            sheet.dismiss(animated: false)
        }
    }

    // The server acknowledges a sign-in before the selected tab mounts WebKit.
    private func mountedDetail(_ label: String, _ window: UIWindow, _ scene: UIWindowScene) async throws -> WKWebView {
        _ = try await element(label, window, scene)
        return try XCTUnwrap(window.find(WKWebView.self))
    }

    func testRelatedTicketsReturnThroughTheSamePanel() async throws {
        try await mount("queue?ticket=APP-8", size: CGSize(width: 382, height: 580), style: .light,
                        category: .large, store: .nonPersistent(), installed: true) { window, scene, controller, _ in
            let web = try await self.mountedDetail("Check build 8", window, scene)
            for number in 9...11 {
                let related = try await self.element("APP-\(number)", window, scene)
                XCTAssertTrue(related.accessibilityTraits.contains(.button))
                XCTAssertTrue(related.accessibilityActivate())
                _ = try await self.element("Check build \(number)", window, scene)
            }
            for number in (8...10).reversed() {
                let back = try await self.element("Back", window, scene)
                XCTAssertTrue(back.accessibilityActivate())
                _ = try await self.element("Check build \(number)", window, scene)
                XCTAssertEqual(web.url?.query, "ticket=APP-\(number)")
            }
            XCTAssertTrue(web === window.find(WKWebView.self))
        }
    }

    func testNativeRunFoldsAndReturnsToTheSameDashboard() async throws {
        try await mount("runs/run-1", size: CGSize(width: 951, height: 585), style: .dark,
                        category: .large, store: .nonPersistent(), installed: true) { window, scene, controller, _ in
            // The page can signal readiness while the rail is still moving WebKit
            // into the selected tab. The native response belongs to that mount.
            let web = try await self.mountedDetail("Check the build", window, scene)
            let full = try await self.element("Show full run", window, scene)
            XCTAssertTrue(full.accessibilityTraits.contains(.button))
            let nav = try XCTUnwrap(controller.selectedViewController as? UINavigationController)
            let parent = try XCTUnwrap(nav.topViewController)
            let detail = try XCTUnwrap(parent.children.first as? UIHostingController<ScreenView>)
            // The system tab rail takes part of the window. Measure the page it actually leaves.
            func checkLayout(split: Bool) async throws {
                let _: Bool = try await self.rendered(split ? "native detail beside the list" : "full-width run with Back", scene: scene) {
                    let pane = detail.view.frame
                    guard !pane.isEmpty, abs(pane.maxX - web.frame.maxX) < 0.5,
                          (web.bounds.width >= 600) == split else { return nil }
                    if split {
                        return pane.minX >= web.frame.minX + 285 && parent.navigationItem.leftBarButtonItem == nil ? true : nil
                    }
                    return !nav.isNavigationBarHidden && pane.width == web.bounds.width &&
                        parent.navigationItem.leftBarButtonItem?.accessibilityLabel == "Back" ? true : nil
                }
            }
            try await checkLayout(split: true)
            window.frame.size = CGSize(width: 382, height: 580)
            try await checkLayout(split: false)
            XCTAssertEqual(web.url?.path, "/runs/run-1")
            let button = try await self.element("Show full run", window, scene)
            XCTAssertTrue(button.accessibilityActivate())
            let _: Bool = try await self.rendered("dashboard detail restored", scene: scene) {
                parent.children.isEmpty && !web.accessibilityElementsHidden ? true : nil
            }
            XCTAssertTrue(web === window.find(WKWebView.self))
            XCTAssertEqual(web.url?.path, "/runs/run-1")
        }
    }

    private func session(installed: Bool) async throws {
        if !installed { try await fixture("pairing") }
        let store = WKWebsiteDataStore.nonPersistent()
        try await mount("runs/paired?ticket=APP-42", size: CGSize(width: 390, height: 844), style: .light,
                        category: .large, store: store, installed: installed) { window, scene, controller, defaults in
            func login(_ state: String) async throws -> SignIn {
                // The rail first replaces the dashboard. WebKit then clears the
                // previous session before the same sign-in screen accepts input.
                let screen: UIHostingController<SignIn> = try await rendered("mount \(state)", scene: scene) {
                    guard let screen = controller.selectedViewController as? UIHostingController<SignIn>,
                          screen.view.window === window else { return nil }
                    return screen
                }
                return try await rendered("finish WebKit cleanup for \(state)", scene: scene) {
                    guard controller.selectedViewController === screen, screen.view.window === window,
                          !screen.rootView.busy else { return nil }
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
                try await fixture("signed-in")
            }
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
                       store: WKWebsiteDataStore, installed: Bool = false, native: Bool = false,
                       timer: RetryTimer? = nil,
                       body: @MainActor (UIWindow, UIWindowScene, FactoryController, UserDefaults) async throws -> Void) async throws {
        let name = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        let directory = FileManager.default.temporaryDirectory.appending(path: name)
        defer {
            defaults.removePersistentDomain(forName: name)
            try? FileManager.default.removeItem(at: directory)
        }
        try await withWindow(size, style: style, category: category) { window, scene in
            defer { window.find(WKWebView.self)?.stopLoading() }
            if installed {
                // Install the server-issued cookie in the isolated, mounted store.
                // Only the app's probe and protected page can prove the handoff.
                let response = try await fixture(native ? "native" : "installed")
                let header = try XCTUnwrap(response.value(forHTTPHeaderField: "Set-Cookie"))
                let origin = try XCTUnwrap(response.url)
                let cookie = try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: origin).first)
                let configuration = WKWebViewConfiguration()
                configuration.websiteDataStore = store
                let previousApp = UIViewController()
                let previous = WKWebView(frame: window.bounds, configuration: configuration)
                previousApp.view = previous
                window.rootViewController = previousApp
                window.makeKeyAndVisible()
                await store.httpCookieStore.setCookie(cookie)
                let cookies = await store.httpCookieStore.allCookies()
                let session = try XCTUnwrap(cookies.first { $0.name == "factory_session" && $0.value == cookie.value && $0.isHTTPOnly })
                XCTAssertFalse(session.isSessionOnly)
            }
            // UIKit can load the tab controller's view during setup. Construct it
            // only after the installed session is available to its first probe.
            if native { defaults.set("ocean", forKey: "factoryPalette") }
            let controller = FactoryController(defaults: defaults, dataStore: store, network: nil, liveDirectory: directory,
                                               wait: (timer ?? RetryTimer()).wait)
            defer { controller.disconnect() }
            controller.openLink(URL(string: "factory://" + link)!)
            window.rootViewController = controller
            window.makeKeyAndVisible()
            window.layoutIfNeeded()
            // The cookie store must finish its cold probe before timing the document load.
            try await fixture("auth-requested")
            if installed { try await fixture("signed-in") }
            try await body(window, scene, controller, defaults)
        }
    }

    private func recover(size: CGSize, style: UIUserInterfaceStyle, category: UIContentSizeCategory,
                         newLink: Bool) async throws {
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
            let page: WKWebView = try await rendered("the replacement document /" + held, scene: scene) {
                guard window.find(UIContentUnavailableView.self) == nil,
                      let web = window.find(WKWebView.self), !web.isLoading,
                      web.title == "/" + held else { return nil }
                return web
            }
            XCTAssertEqual(page.convert(page.bounds, to: window).maxY, window.bounds.maxY, accuracy: 0.5)
        }
    }
}
