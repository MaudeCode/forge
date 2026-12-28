@testable import FactoryCore
import SwiftUI
import XCTest
@testable import Factory

@MainActor
private final class SettingsPeer: LiveTransport {
    var groups = ""
    var failure = false
    func send(_ request: LiveRequest) async throws -> Data {
        guard case .screen = request, !failure else { throw LiveError.unavailable }
        return Data("""
        {"version":1,"route":"/settings","presentation":"native","base":"\(String(repeating: "a", count: 64))",
         "requires":["settings.v1"],"changes":0,"tabs":[{"id":"new","text":"Operations","groups":[\(groups)]}]}
        """.utf8)
    }
    func events(_ sections: Set<LiveSection>, receive: @MainActor @Sendable (LiveFrame) throws -> Void) async throws {
        throw LiveError.invalid
    }
}

@MainActor
final class SettingsTests: XCTestCase {
    func testCompactEditingExposesSaveAndProtectsDeparture() async throws {
        let peer = SettingsPeer()
        peer.groups = """
        {"id":"source","text":"Discovery","menu":[],"actions":[],
        "fields":[{"id":"file","text":"Prompt file","control":"text","value":""}]}
        """
        let draft = SettingsDraft(transport: peer)
        try await withWindow(CGSize(width: 390, height: 844), style: .light, category: .large) { window, scene in
            window.rootViewController = UIHostingController(rootView: SettingsView(draft: draft) { _ in XCTFail() })
            window.makeKeyAndVisible()
            let field: UITextField = try await rendered("editable setting", scene: scene) {
                window.find(UITextField.self) { !$0.bounds.isEmpty && $0.isEnabled }
            }
            enterText("/tmp/prompt", in: field)
            let save = try await element("Save changes", window, scene)
            XCTAssertTrue(save.accessibilityTraits.contains(.button))
            XCTAssertEqual(draft.values["file"], "/tmp/prompt")
            let close = try await element("Close settings", window, scene)
            XCTAssertTrue(close.accessibilityActivate())
            _ = try await element("Keep draft and close", window, scene)
        }
    }

    func testExpandedRetryReachesEmptySection() async throws {
        let peer = SettingsPeer()
        peer.failure = true
        let draft = SettingsDraft(transport: peer)
        try await withWindow(CGSize(width: 840, height: 600), style: .dark, category: .large) { window, scene in
            window.rootViewController = UIHostingController(rootView: SettingsView(draft: draft) { _ in XCTFail() })
            window.makeKeyAndVisible()
            _ = try await element("Couldn’t load settings. Retry or use the dashboard.", window, scene)
            peer.failure = false
            let retry = try await element("Refresh settings", window, scene)
            XCTAssertTrue(retry.accessibilityActivate())
            _ = try await element("No settings available", window, scene)
        }
    }
}
