@testable import FactoryCore
import SwiftUI
import XCTest
@testable import Factory

@MainActor
private final class SettingsPeer: LiveTransport {
    var tab = "new"
    var sections: String?
    var groups = ""
    var failure = false
    var refusedSwitch = false
    var receivedDecision = false
    func send(_ request: LiveRequest) async throws -> Data {
        if case .operate(let body) = request,
           try JSONDecoder().decode([String: String].self, from: body)["action"] == "enabled" {
            refusedSwitch = true
            throw LiveError.unavailable
        }
        if case .operate = request { receivedDecision = true; throw LiveError.unavailable }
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
        let tabs = sections ?? #"{"id":"\#(tab)","text":"Operations","groups":[\#(groups)]}"#
        return Data("""
        {"version":1,"route":"/settings","presentation":"native","base":"\(String(repeating: "a", count: 64))",
         "requires":["settings.v1"],"changes":0,"tabs":[\(tabs)]}
        """.utf8)
    }
    func events(_ sections: Set<LiveSection>, receive: @MainActor @Sendable (LiveFrame) throws -> Void) async throws {
        throw LiveError.invalid
    }
}

@MainActor
final class SettingsTests: XCTestCase {
    func testProjectPickerKeepsFieldsOffTheListAndOpensOnlyTheChosenProject() async throws {
        let peer = SettingsPeer()
        peer.tab = "projects"
        peer.groups = ["Mobile", "Desktop"].enumerated().map { i, name in
            """
            {"id":"projects.\(i)","text":"\(name)","order":"projects","menu":[],"actions":[],
             "fields":[{"id":"projects.\(i).baseBranch","text":"Base branch","control":"text","value":"branch-\(i)"}]}
            """
        }.joined(separator: ",")
        let draft = SettingsDraft(transport: peer)
        try await withWindow(CGSize(width: 390, height: 740), style: .dark, category: .large) { window, scene in
            window.rootViewController = UIHostingController(rootView: SettingsView(draft: draft) { _ in XCTFail() })
            window.makeKeyAndVisible()
            let desktop = try await element("Desktop", window, scene)
            XCTAssertNil(visibleElement("Base branch", in: window), "Opening Projects must not edit the first project")
            XCTAssertTrue(desktop.accessibilityActivate())
            // UIKit keeps the presenting list mounted behind the sheet.
            // Require the field inside the destination, never in the list.
            let field: UITextField = try await rendered("Desktop branch in its own editor", scene: scene) {
                window.rootViewController?.presentedViewController?.view.find(UITextField.self) {
                    $0.text == "branch-1" && !$0.bounds.isEmpty
                }
            }
            XCTAssertNil(window.rootViewController?.view.find(UITextField.self))
            enterText("stable", in: field)
            XCTAssertEqual(draft.values["projects.0.baseBranch"], "branch-0")
            XCTAssertTrue(draft.values["projects.1.baseBranch"]?.contains("stable") == true)
        }
    }

    func testControlsOpensTheRequestedEditorDirectly() async throws {
        let peer = SettingsPeer()
        peer.sections = """
        {"id":"projects","text":"Projects","paths":["/settings","/settings/projects"],"groups":[]},
        {"id":"repair","text":"Repair","paths":["/settings/repair"],"groups":[]},
        {"id":"discovery","text":"Discovery","paths":["/sources?view=discovery"],"groups":[]}
        """
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let live = try LiveStore(file: file, transport: peer)
        live.dashboardConnection(true)
        let page = try Screen.decode(Data("""
        {"route":"/controls","version":1,"presentation":"native","requires":["controls"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Controls"},
         "sections":[{"id":"destinations","rows":[{"id":"/settings","text":"Settings",
           "link":{"route":"/settings","presentation":"native"}}]}]}
        """.utf8), route: "/controls")
        try await withWindow(CGSize(width: 390, height: 700), style: .dark, category: .large) { window, scene in
            var opened: String?
            let view = ScreenView(title: "Controls", load: { _ in page }, follow: { path, _ in opened = path },
                                  close: {}, standalone: true, dashboardRoute: "/controls", live: live)
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let repair = try await element("Repair", window, scene)
            XCTAssertNil(visibleElement("Discovery", in: window))
            XCTAssertTrue(repair.accessibilityActivate())
            XCTAssertEqual(opened, "/settings/repair")
        }
    }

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
            let heading = try await element("Settings · 1", window, scene)
            let shortcuts = Set((heading.accessibilityCustomActions ?? []).map(\.name))
            XCTAssertTrue(shortcuts.isSuperset(of: ["Save changes", "Discard changes"]), "Missing edit menu: \(shortcuts)")
            XCTAssertEqual(draft.values["file"], "/tmp/prompt")
            try await activateToolbar("Close settings", in: window, scene: scene)
            _ = try await element("Keep draft and close", window, scene)
        }
    }

    func testSessionSummaryOpensQueueWithOriginFromAccessibleMenu() async throws {
        try await checkMenu(tab: "sessions", size: CGSize(width: 390, height: 844), title: "3 tickets not started",
            detail: "Reported by T3 sessions", action: "Open in Queue", target: "/queue?origin=sessions")
    }

    func testRepairOpensTheChosenProjectsWorkflowWithoutExposingGlobalFields() async throws {
        let peer = SettingsPeer()
        peer.tab = "repair"
        peer.groups = """
        {"id":"repair","text":"Repair runs","menu":[],"actions":[],
         "fields":[{"id":"repair.promptFile","text":"Prompt file","control":"text","value":"repair.md"}]},
        {"id":"repair.0","text":"Cloud","menu":[],"actions":[],"fields":[
         {"id":"repair.0.workflows","text":"Watched workflows","control":"chips","value":"ci.yml",
          "options":[{"text":"ci.yml","value":"ci.yml"}]}]},
        {"id":"workflow.[\\"cloud\\",\\"ci.yml\\"]","text":"ci.yml","detail":"Cloud · main","menu":[],"actions":[],"fields":[]}
        """
        let draft = SettingsDraft(transport: peer)
        try await withWindow(CGSize(width: 390, height: 770), style: .dark, category: .large) { window, scene in
            let view = SettingsView(draft: draft, close: {}) { _ in XCTFail() }
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let project = try await element("Cloud", window, scene)
            XCTAssertNil(visibleElement("Prompt file", in: window))
            XCTAssertTrue(project.accessibilityActivate())
            let workflow = try await element("ci.yml", window, scene)
            XCTAssertTrue(workflow.accessibilityActivate())
            _ = try await element("Watch workflow", window, scene)
        }
    }

    func testExpandedRepairMenuCopiesTheWorkflowLink() async throws {
        try await checkMenu(tab: "repair", size: CGSize(width: 840, height: 600), title: "ci.yml",
            detail: "Following run 42", action: "Copy link", target: "https://github.com/example/app/actions/workflows/ci.yml", copy: true)
    }

    private func checkMenu(tab: String, size: CGSize, title: String, detail: String, action label: String,
                           target: String, copy: Bool = false) async throws {
        let peer = SettingsPeer()
        peer.tab = tab
        peer.groups = """
        {"id":"summary","text":"\(title)","detail":"\(detail)","fields":[],"actions":[],
         "menu":[{"intent":"\(copy ? "copyLink" : "external")","text":"\(label)","target":"\(target)","symbol":"link"}]}
        """
        let draft = SettingsDraft(transport: peer)
        var opened: String?, copied: String?
        try await withWindow(size, style: .light, category: .large) { window, scene in
            let view = SettingsView(draft: draft, copyLink: { copied = $0 }) { opened = $0 }
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let row = try await element(detail, window, scene)
            let action = try XCTUnwrap(row.accessibilityCustomActions?.first { $0.name == label })
            XCTAssertTrue(try XCTUnwrap(action.actionHandler)(action))
            XCTAssertEqual(opened, copy ? nil : target)
            XCTAssertEqual(copied, copy ? target : nil)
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
            _ = try await element("Couldn’t load settings. Pull down to retry.", window, scene)
            peer.failure = false
            try await activateToolbar("Refresh settings", in: window, scene: scene)
            _ = try await element("No settings available", window, scene)
        }
    }
}

extension SettingsTests {
    func testRefusedAutomationPauseKeepsTheActiveSwitch() async throws {
        let peer = SettingsPeer()
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let live = try LiveStore(file: file, transport: peer)
        live.dashboardConnection(true)
        let page = try Screen.decode(Data("""
        {"route":"/controls","version":1,"presentation":"native","requires":["controls"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Controls"},
         "sections":[{"id":"automation","rows":[{"id":"enabled","text":"Automation","enabled":true,
           "buttons":[{"intent":"operate","text":"Pause automation","values":{"action":"enabled"}}]}]}]}
        """.utf8), route: "/controls")
        try await withWindow(CGSize(width: 669, height: 867), style: .dark, category: .large) { window, scene in
            let view = ScreenView(title: "Controls", load: { _ in page }, follow: { _, _ in }, close: {}, live: live)
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let toggle = try await element("Pause automation", window, scene)
            guard !toggle.accessibilityTraits.contains(.notEnabled) else { return XCTFail("Automation action disabled") }
            XCTAssertTrue(toggle.accessibilityActivate())
            _ = try await element("Couldn’t save the change. Refresh and try again.", window, scene)
            XCTAssertTrue(peer.refusedSwitch)
            let restored = try await element("Pause automation", window, scene)
            XCTAssertFalse(restored.accessibilityTraits.contains(.notEnabled))
        }
    }
}

extension SettingsTests {
    func testInboxDecisionOpensItsConfirmationBeforeSubmitting() async throws {
        let peer = SettingsPeer()
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let live = try LiveStore(file: file, transport: peer)
        live.dashboardConnection(true)
        let action = #"{"intent":"operate","text":"Confirm duplicate","symbol":"link","values":{"action":"report"},"destructive":true,"dialog":{"title":"Link IN-8 to APP-5?","message":"Feedback will follow APP-5.","confirm":"Link"}}"#
        let page = try Screen.decode(Data("""
        {"route":"/sources","version":1,"presentation":"native","requires":["triage"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Inbox"},
         "sections":[{"id":"needs","rows":[{"id":"r8","text":"IN-8","link":{"route":"/ticket","presentation":"native","input":{"id":"IN-8"}},
           "buttons":[\(action)],"menu":[\(action),{"intent":"copyKey","text":"Copy ticket key"}],"key":"IN-8"}]}]}
        """.utf8), route: "/sources")
        try await withWindow(CGSize(width: 382, height: 580), style: .light, category: .large) { window, scene in
            let view = ScreenView(title: "Inbox", load: { _ in page }, follow: { _, _ in XCTFail("Opened the ticket") }, close: {}, live: live)
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let row = try await element("IN-8", window, scene)
            XCTAssertEqual(row.accessibilityCustomActions?.map(\.name), ["Confirm duplicate", "Copy ticket key"])
            let button = try await element("Confirm duplicate", window, scene)
            XCTAssertTrue(button.accessibilityActivate())
            _ = try await element("Link IN-8 to APP-5?", window, scene)
            try await cancelAlert(in: window, scene: scene)
            XCTAssertFalse(peer.receivedDecision)
        }
    }
}
