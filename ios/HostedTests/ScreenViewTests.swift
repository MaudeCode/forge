import FactoryCore
import SwiftUI
import XCTest
@testable import Factory

@MainActor
final class ScreenViewTests: XCTestCase {
    func testCompactPageRefreshesIntoANewDefinition() async throws {
        try await withWindow(CGSize(width: 382, height: 580), style: .light, category: .large) { window, scene in
            var changed = false
            let view = ScreenView(title: "Work", load: { _ in
                defer { changed = true }
                return try self.document(changed: changed)
            }, follow: { _, _ in XCTFail("Unexpected link") }, close: { XCTFail("Unexpected dismissal") })
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let first = try await element("Search work", window, scene)
            let oldChoice = try await element("Open", window, scene)
            XCTAssertLessThan(first.accessibilityFrame.midY, oldChoice.accessibilityFrame.midY)
            let refresh = try await element("Refresh", window, scene)
            XCTAssertTrue(refresh.accessibilityTraits.contains(.button))
            XCTAssertTrue(refresh.accessibilityActivate())
            let added = try await element("Waiting", window, scene)
            let updated = try await element("Find runs", window, scene)
            XCTAssertLessThan(added.accessibilityFrame.midY, updated.accessibilityFrame.midY)
            let apply = try await element("Apply", window, scene)
            XCTAssertTrue(apply.accessibilityActivate())
            _ = try await element("Review filters?", window, scene)
            let cancel = try await element("Cancel", window, scene)
            XCTAssertTrue(cancel.accessibilityActivate())
            _ = try await rendered("confirmation dismissed", scene: scene) {
                window.rootViewController?.presentedViewController == nil ? true : nil
            }
        }
    }

    func testExpandedPageRecoversFromFailedReadToEmptyState() async throws {
        try await withWindow(CGSize(width: 669, height: 867), style: .dark, category: .accessibilityLarge) { window, scene in
            let (gate, release) = AsyncStream<Void>.makeStream()
            defer { release.finish() }
            var first = true
            let view = ScreenView(title: "Work", load: { _ in
                if first {
                    first = false
                    for await _ in gate { break }
                    throw LiveError.unavailable
                }
                return try self.document(changed: false, empty: true)
            }, follow: { _, _ in XCTFail("Unexpected link") }, close: { XCTFail("Unexpected dismissal") })
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            _ = try await element("Loading Work", window, scene)
            release.yield()
            let retry = try await element("Retry", window, scene)
            XCTAssertTrue(retry.accessibilityActivate())
            _ = try await element("No recent work", window, scene)
        }
    }

    private func document(changed: Bool, empty: Bool = false) throws -> Screen {
        let search = #"{"id":"query","text":"\#(changed ? "Find runs" : "Search work")","control":"search","value":""}"#
        let extra = changed ? #",{"value":"waiting","text":"Waiting"}"# : ""
        let state = #"{"id":"state","control":"segment","text":"State","value":"open","options":[{"value":"open","text":"Open"}\#(extra)]}"#
        let fields = (changed ? [state, search] : [search, state]).joined(separator: ",")
        let contents = empty ? #""state":"empty","message":"No recent work""# : """
        "state":"ready","form":{"id":"filters","trigger":"submit","fields":[\(fields)],"buttons":[
          {"intent":"apply","text":"Apply","symbol":"checkmark",
           "dialog":{"title":"Review filters?","message":"Update the list.","confirm":"Continue"}}]}
        """
        return try Screen.decode(Data("""
        {"route":"/work","version":1,"presentation":"native","requires":["screen.v1"],"revision":"\(changed)",
         "layout":"list","panel":{"text":"Work","buttons":[{"intent":"refresh","text":"Refresh","symbol":"missing.symbol"}]},
         "sections":[],\(contents)}
        """.utf8), route: "/work")
    }

    private func element(_ label: String, _ window: UIWindow, _ scene: UIWindowScene) async throws -> NSObject {
        try await rendered(label, scene: scene) {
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
    }
}
