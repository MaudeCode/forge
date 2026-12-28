@testable import FactoryCore
import SwiftUI
import XCTest
@testable import Factory

@MainActor
private final class SettingsPeer: LiveTransport {
    var tab = "new"
    var groups = ""
    var failure = false
    func send(_ request: LiveRequest) async throws -> Data {
        if case .tokens(.list, nil, nil, nil) = request {
            return Data("""
            {"create":{"intent":"create","text":"Create token"},"fields":[],"permissions":[],
             "tokens":[{"id":"device","name":"Build monitor","permissions":[],"revision":"reviewed","menu":[
              {"intent":"regenerate","text":"Regenerate monitor","destructive":true,
               "dialog":{"title":"Rotate monitor?","message":"Clients must update.","confirm":"Regenerate"}}]}]}
            """.utf8)
        }
        if case .tokens = request { XCTFail("Cancelled action reached token service") }
        guard case .screen = request, !failure else { throw LiveError.unavailable }
        return Data("""
        {"version":1,"route":"/settings","presentation":"native","base":"\(String(repeating: "a", count: 64))",
         "requires":["settings.v1"],"changes":0,"tabs":[{"id":"\(tab)","text":"Operations","groups":[\(groups)]}]}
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
            try await activateToolbar("Close settings", in: window, scene: scene)
            _ = try await element("Keep draft and close", window, scene)
        }
    }

    func testSessionSummaryOpensQueueWithOriginFromAccessibleMenu() async throws {
        let peer = SettingsPeer()
        peer.tab = "sessions"
        peer.groups = """
        {"id":"summary","text":"3 tickets not started","detail":"Reported by T3 sessions","fields":[],"actions":[],
         "menu":[{"intent":"external","text":"Open in Queue","target":"/queue?origin=sessions","symbol":"arrow.right"}]}
        """
        let draft = SettingsDraft(transport: peer)
        var opened: String?
        try await withWindow(CGSize(width: 390, height: 844), style: .light, category: .large) { window, scene in
            window.rootViewController = UIHostingController(rootView: SettingsView(draft: draft) { opened = $0 })
            window.makeKeyAndVisible()
            let row = try await element("Reported by T3 sessions", window, scene)
            let action = try XCTUnwrap(row.accessibilityCustomActions?.first { $0.name == "Open in Queue" })
            XCTAssertTrue(try XCTUnwrap(action.actionHandler)(action))
            XCTAssertEqual(opened, "/queue?origin=sessions")
        }
    }

    func testTokenMenuCancellationLeavesTheReviewedItemIntact() async throws {
        let peer = SettingsPeer()
        peer.tab = "tokens"
        let draft = SettingsDraft(transport: peer), tokens = TokenAccess(transport: peer)
        try await withWindow(CGSize(width: 669, height: 867), style: .light, category: .large) { window, scene in
            let view = SettingsView(draft: draft, tokens: tokens) { _ in XCTFail() }
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let row = try await element("Build monitor", window, scene)
            let action = try XCTUnwrap(row.accessibilityCustomActions?.first { $0.name == "Regenerate monitor" })
            let invoke = try XCTUnwrap(action.actionHandler)
            XCTAssertTrue(invoke(action))
            _ = try await element("Rotate monitor?", window, scene)
            try await cancelAlert(in: window, scene: scene)
            _ = try await element("Build monitor", window, scene)
            XCTAssertNil(tokens.disclosure)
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
            try await activateToolbar("Refresh settings", in: window, scene: scene)
            _ = try await element("No settings available", window, scene)
        }
    }
}
