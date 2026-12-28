import FactoryCore
import SwiftUI
import XCTest
@testable import Factory

@MainActor
final class ScreenViewTests: XCTestCase {
    func testClearingFilterSearchRestoresEmptyDraft() async throws {
        try await withWindow(CGSize(width: 390, height: 844), style: .light, category: .large) { window, scene in
            let form = FilterForm(title: nil, text: "", searchLabel: "Find a ticket", fields: [])
            let sheet = FilterSheet(form: form) { _, _, _ in
                XCTFail("Editing the search draft must not submit it")
                return form
            }
            window.rootViewController = UIHostingController(rootView: sheet)
            window.makeKeyAndVisible()
            let field: UITextField = try await rendered("filter search field", scene: scene) {
                window.find(UITextField.self) { $0.isEnabled && !$0.bounds.isEmpty }
            }
            enterText("APP-1", in: field)
            let clear = try await element("Clear search", window, scene)
            XCTAssertEqual(field.text, "APP-1")
            XCTAssertTrue(clear.accessibilityTraits.contains(.button))
            XCTAssertTrue(clear.accessibilityActivate())
            let _: UITextField = try await rendered("empty search without a Clear button", scene: scene) {
                guard let current = window.find(UITextField.self), current.text == "",
                      visibleElement("Clear search", in: window) == nil else { return nil }
                return current
            }
        }
    }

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
}
