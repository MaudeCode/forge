import UIKit
import XCTest

@MainActor
extension UIView {
    func find<T: UIView>(_ type: T.Type, where matches: (T) -> Bool = { _ in true }) -> T? {
        if let item = self as? T, matches(item) { return item }
        for child in subviews {
            if let match = child.find(type, where: matches) { return match }
        }
        return nil
    }
}

@MainActor
extension XCTestCase {
    func withWindow(_ size: CGSize, style: UIUserInterfaceStyle, category: UIContentSizeCategory,
                    body: @MainActor (UIWindow, UIWindowScene) async throws -> Void) async throws {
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
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        defer {
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKey()
        }
        window.frame = CGRect(origin: .zero, size: size)
        window.overrideUserInterfaceStyle = style
        window.traitOverrides.preferredContentSizeCategory = category
        try await body(window, scene)
    }

    func rendered<T>(_ state: String, scene: UIWindowScene, read: @MainActor () -> T?) async throws -> T {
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

    func element(_ label: String, _ window: UIWindow, _ scene: UIWindowScene) async throws -> NSObject {
        try await rendered(label, scene: scene) {
            // An alert publishes its buttons before UIKit accepts their actions.
            if let dialog = window.rootViewController?.presentedViewController {
                guard dialog.viewIfLoaded?.window === window, !dialog.isBeingPresented,
                      !dialog.isBeingDismissed, dialog.transitionCoordinator == nil else { return nil }
            }
            return visibleElement(label, in: window)
        }
    }

    // A list can publish new accessibility labels before moving the existing cells.
    // Compare both frames on the same display update, reacquiring both after each layout.
    func assertAbove(_ first: String, _ second: String, in window: UIWindow, scene: UIWindowScene) async throws {
        let _: Bool = try await rendered("\(first) above \(second)", scene: scene) {
            guard let upper = visibleElement(first, in: window), let lower = visibleElement(second, in: window),
                  upper.accessibilityFrame.midY < lower.accessibilityFrame.midY else { return nil }
            return true
        }
    }

    // Navigation bars expose a label proxy. Deliver the primary action to
    // the enabled control hit by that label rather than activating the proxy.
    func activateToolbar(_ label: String, in window: UIWindow, scene: UIWindowScene) async throws {
        let button = try await element(label, window, scene)
        if button.accessibilityActivate() { return }
        let control: UIControl = try await rendered(label, scene: scene) {
            guard let item = visibleElement(label, in: window), item.accessibilityTraits.contains(.button) else { return nil }
            let frame = window.convert(item.accessibilityFrame, from: nil)
            var target = window.hitTest(CGPoint(x: frame.midX, y: frame.midY), with: nil)
            while let view = target {
                if let button = view as? UIControl, button.isEnabled { return button }
                target = view.superview
            }
            return nil
        }
        control.sendActions(for: .primaryActionTriggered)
    }

    func cancelAlert(in window: UIWindow, scene: UIWindowScene) async throws {
        let button = try await element("Cancel", window, scene)
        XCTAssertTrue(button.accessibilityTraits.contains(.button))
        let root = try XCTUnwrap(window.rootViewController)
        let presenter = root.presentedViewController is UIAlertController ? root : root.presentedViewController
        let alert = try XCTUnwrap(presenter?.presentedViewController as? UIAlertController)
        let cancel = try XCTUnwrap(alert.actions.first {
            $0.style == .cancel && $0.isEnabled && $0.title == button.accessibilityLabel
        })
        var delivered = false
        if #available(iOS 27.2, *) {
            delivered = button.accessibilityActivate()
            XCTAssertTrue(delivered)
        } else {
            // On 27.1 both accessible views reject activation. Mirror UIKit's order
            // in the test host: dismiss, then deliver SwiftUI's installed action.
            typealias Handler = @convention(block) (UIAlertAction) -> Void
            let handler = try XCTUnwrap(cancel.value(forKey: "handler") as AnyObject?)
            alert.dismiss(animated: false) {
                unsafeBitCast(handler, to: Handler.self)(cancel)
                delivered = true
            }
        }
        // UIKit clears presentedViewController before SwiftUI commits the cleared
        // alert binding. Only return to the next action after that render.
        var detached = false
        let _: Bool = try await rendered("confirmation dismissed", scene: scene) {
            guard delivered, presenter?.presentedViewController == nil,
                  alert.viewIfLoaded?.window == nil, alert.transitionCoordinator == nil else { return nil }
            defer { detached = true }
            return detached ? true : nil
        }
    }

    func visibleElement(_ label: String, in window: UIWindow) -> NSObject? {
        var seen = Set<ObjectIdentifier>()
        @MainActor func find(_ node: NSObject) -> NSObject? {
            guard seen.insert(ObjectIdentifier(node)).inserted else { return nil }
            if node.accessibilityLabel == label, !node.accessibilityFrame.isEmpty,
               window.bounds.intersects(window.convert(node.accessibilityFrame, from: nil)) { return node }
            for case let child as NSObject in node.accessibilityElements ?? [] {
                if let result = find(child) { return result }
            }
            for child in (node as? UIView)?.subviews ?? [] {
                if let result = find(child) { return result }
            }
            return nil
        }
        return find(window)
    }

    func enterText(_ text: String, in field: UITextField) {
        // Exercise UIKit editing and the SwiftUI binding without presenting the system keyboard.
        let original = field.inputView
        field.inputView = UIView(frame: .zero)
        defer {
            field.resignFirstResponder()
            field.inputView = original
        }
        guard field.becomeFirstResponder() else { return XCTFail("Could not focus the mounted field") }
        field.insertText(text)
    }
}
