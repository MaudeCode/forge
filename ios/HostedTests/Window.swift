import UIKit
import XCTest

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
}
