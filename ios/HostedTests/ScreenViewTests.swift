@testable import FactoryCore
import SwiftUI
import XCTest
@testable import Factory

@MainActor
final class ScreenViewTests: XCTestCase {
    func testClearingFilterSearchRestoresEmptyDraft() async throws {
        try await withWindow(CGSize(width: 390, height: 844), style: .light, category: .large) { window, scene in
            let form = FilterForm(title: nil, text: "", searchLabel: "Find a ticket", fields: [])
            let sheet = FilterSheet(form: form) { _, _, _, _ in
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
            let view = ScreenView(title: "Work", load: { values in
                XCTAssertTrue(values.isEmpty, "Cancel must not submit the form")
                defer { changed = true }
                return try self.document(changed: changed)
            }, follow: { _, _ in XCTFail("Unexpected link") }, close: { XCTFail("Unexpected dismissal") })
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            try await assertAbove("Search work", "Open", in: window, scene: scene)
            let refresh = try await element("Refresh", window, scene)
            XCTAssertTrue(refresh.accessibilityTraits.contains(.button))
            XCTAssertTrue(refresh.accessibilityActivate())
            try await assertAbove("Waiting", "Find runs", in: window, scene: scene)
            // A second presentation proves SwiftUI cleared the pending command after Cancel.
            for _ in 0..<2 {
                let apply = try await element("Apply", window, scene)
                XCTAssertTrue(apply.accessibilityActivate())
                _ = try await element("Review filters?", window, scene)
                try await cancelAlert(in: window, scene: scene)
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
        let state = #"{"id":"state","control":"segment","text":"State","value":"open","options":[{"value":"open","text":"Open"},{"value":"closed","text":"Closed"}\#(extra)]}"#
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

extension ScreenViewTests {
    func testRowAndNestedLinkExposeIndependentActionsAndCancelKeepsSelection() async throws {
        let page = try Screen.decode(Data("""
        {"route":"/runs","version":1,"presentation":"native","requires":["controls"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Runs"},
         "selection":{"matches":[["r1"]],"menu":[{"intent":"clear","text":"Clear selection","destructive":true,
           "dialog":{"title":"Discard selection?","message":"Remove the selected item.","confirm":"Discard"}}]},
         "sections":[{"id":"runs","rows":[{"id":"r1","text":"APP-1",
           "link":{"route":"/runs/:id","presentation":"native","input":{"id":"r1"}},
           "menu":[{"intent":"select","text":"Select APP-1"},{"intent":"open","text":"Open run","available":false,"denial":"Run unavailable"}],
           "links":[{"id":"pr","text":"PR #7","href":"https://example.test/pull/7","menu":[{"intent":"copyLink","text":"Copy link"}]}]}]}]}
        """.utf8), route: "/runs")
        try await withWindow(CGSize(width: 390, height: 844), style: .light, category: .large) { window, scene in
            var visits = [String]()
            let view = ScreenView(title: "Runs", load: { _ in page }, follow: { path, copy in
                XCTAssertTrue(copy)
                visits.append(path)
            }, close: { XCTFail("Unexpected dismissal") }, standalone: true)
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            @MainActor func actions(_ label: String) async throws -> [UIAccessibilityCustomAction] {
                let target = try await element(label, window, scene)
                return target.accessibilityCustomActions ?? []
            }
            // UIKit resolves a long press per list cell even if the two
            // accessibility elements already have separate custom actions.
            let row = try await actions("APP-1")
            XCTAssertEqual(row.map(\.name), ["Select APP-1", "Open run, Run unavailable", "Copy link"])
            let link = try await actions("PR #7")
            XCTAssertEqual(link.map(\.name), ["Copy link", "Open in browser"])
            let cells = try XCTUnwrap(window.find(UICollectionView.self))
            @MainActor func cell(_ label: String) throws -> IndexPath {
                let frame = try XCTUnwrap(visibleElement(label, in: window)).accessibilityFrame
                return try XCTUnwrap(cells.indexPathForItem(at: cells.convert(CGPoint(x: frame.midX, y: frame.midY), from: nil)))
            }
            XCTAssertNotEqual(try cell("APP-1"), try cell("PR #7"))
            XCTAssertTrue(visits.isEmpty)
            @MainActor func invoke(_ action: UIAccessibilityCustomAction) throws {
                let handler = try XCTUnwrap(action.actionHandler)
                XCTAssertTrue(handler(action))
            }
            try invoke(try XCTUnwrap(link.first))
            try invoke(try XCTUnwrap(row.first { $0.name == "Open run, Run unavailable" }))
            XCTAssertEqual(visits, ["https://example.test/pull/7"])
            try invoke(try XCTUnwrap(row.first))
            let selection = try await actions("1 selected")
            try invoke(try XCTUnwrap(selection.first))
            _ = try await element("Discard selection?", window, scene)
            let alert = try XCTUnwrap(window.rootViewController?.presentedViewController as? UIAlertController)
            XCTAssertEqual(alert.actions.first { $0.title == "Discard" }?.style, .destructive)
            try await cancelAlert(in: window, scene: scene)
            _ = try await element("1 selected", window, scene)
            XCTAssertEqual(visits.count, 1)
        }
    }
}

extension ScreenViewTests {
    func testResetMakesNewlyOfferedTagsSelectable() async throws {
        try await withWindow(CGSize(width: 390, height: 844), style: .light, category: .large) { window, scene in
            var addresses = [String]()
            let view = ScreenView(title: "Runs", load: { input in
                let address = input["address"] ?? "projects=a"
                addresses.append(address)
                let scoped = address == "projects=a"
                let extra = scoped ? "" : #",{"id":"docs","title":"Docs"}"#
                return try Screen.decode(Data("""
                {"version":1,"presentation":"native","route":"/runs","requires":["listActions"],"revision":"r",
                 "layout":"list","state":"ready","panel":{"text":"Runs","menu":[{"intent":"filter","text":"Filter runs"}]},
                 "sections":[],"filters":{"text":"","searchLabel":"","fields":[
                  {"key":"projects","label":"Project","multiple":true,"reset":[],"selected":\(scoped ? #"["a"]"# : "[]"),
                   "options":[{"id":"a","title":"Example"}]},
                  {"key":"tags","label":"Tags","multiple":true,"reset":[],"selected":\(address == "tags=docs" ? #"["docs"]"# : "[]"),
                   "options":[{"id":"ios","title":"iOS"}\(extra)]}]}}
                """.utf8), route: "/runs")
            }, follow: { _, _ in XCTFail("Unexpected navigation") }, close: { XCTFail("Unexpected dismissal") })
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            @MainActor func activate(_ name: String) async throws {
                let control = try await element(name, window, scene)
                XCTAssertTrue(control.accessibilityActivate(), name)
            }
            try await activate("Filter runs")
            try await activateToolbar("Clear filters", in: window, scene: scene)
            let _: Bool = try await rendered("unscoped catalog", scene: scene) { addresses.last == "" ? true : nil }
            try await activate("Tags, Any")
            try await activate("Docs")
            let outcome: String = try await rendered("tag preview or rejection", scene: scene) {
                if let alert = window.rootViewController?.presentedViewController?.presentedViewController as? UIAlertController {
                    return alert.title
                }
                return addresses.count == 3 ? addresses.last : nil
            }
            XCTAssertEqual(outcome, "tags=docs")
        }
    }
}

extension ScreenViewTests {
    private func connectedStore() throws -> LiveStore {
        let origin = try XCTUnwrap(URL(string: "https://example.test"))
        let cookie = try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields:
            ["Set-Cookie": "factory_session=fixture; HttpOnly; Secure; Path=/"], for: origin).first)
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let live = try LiveStore(dashboard: Dashboard(origin: origin), cookie: cookie, directory: directory)
        live.dashboardConnection(true)
        addTeardownBlock { @MainActor in live.logout() }
        return live
    }

    func testCleanupSelectionRequiresDistinctConfirmation() async throws {
        let live = try connectedStore()
        try await withWindow(CGSize(width: 669, height: 867), style: .dark, category: .large) { window, scene in
            var sent = 0
            let view = ScreenView(title: "Storage", load: { input in
                let contents: String
                if let review = input["review"] {
                    XCTAssertEqual(review, "selected")
                    XCTAssertEqual(input["selected"], "tree")
                    contents = """
                    "sections":[],"cleanup":{"title":"Delete 1 worktree?","message":"Remove /work/branch","confirm":"Delete",
                    "items":[{"type":"remove","projectId":"p","path":"/work/branch","fingerprint":"\(String(repeating: "a", count: 64))"}]}
                    """
                } else {
                    contents = """
                    "selection":{"matches":[["tree"]],"menu":[{"intent":"selected","text":"Delete selected","symbol":"trash"}]},
                    "sections":[{"id":"trees","rows":[{"id":"tree","text":"branch","menu":[
                    {"intent":"expand","text":"Show details"},{"intent":"select","text":"Select worktree"}]}]}]
                    """
                }
                return try Screen.decode(Data("""
                {"route":"/cleanup","version":1,"requires":["storage"],"presentation":"native","layout":"list",
                "state":"ready","revision":"one","panel":{"text":"Worktrees"},\(contents)}
                """.utf8), route: "/cleanup")
            }, follow: { _, _ in XCTFail("Unexpected navigation") }, close: { XCTFail("Unexpected dismissal") },
               live: live, cleanupAction: { _ in sent += 1 })
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let row = try await element("branch", window, scene)
            let select = try XCTUnwrap(row.accessibilityCustomActions?.first { $0.name == "Select worktree" })
            XCTAssertTrue(try XCTUnwrap(select.actionHandler)(select))
            let delete = try await element("Delete selected", window, scene)
            XCTAssertTrue(delete.accessibilityActivate())
            _ = try await element("Delete 1 worktree?", window, scene)
            try await cancelAlert(in: window, scene: scene)
            _ = try await element("1 selected", window, scene)
            XCTAssertEqual(sent, 0)
            XCTAssertTrue(live.starts.isEmpty)
        }
    }
}

extension ScreenViewTests {
    func testQueueHandleLeavesTheRowMenuAndTicketTargetIntact() async throws {
        let page = try Screen.decode(Data("""
        {"route":"/queue","version":1,"presentation":"native","requires":["queue.v1"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Queue"},
         "sections":[{"id":"mine","rows":[{"id":"plan:a","text":"APP-1",
           "drag":{"plan":"a","revision":"first"},"link":{"route":"/ticket","presentation":"legacy","input":{"id":"APP-1"}},
           "menu":[{"intent":"open","text":"Open ticket"},{"intent":"queueChange","text":"Move down"}]}]}]}
        """.utf8), route: "/queue")
        try await withWindow(CGSize(width: 390, height: 844), style: .light, category: .large) { window, scene in
            var visited: String?
            let view = ScreenView(title: "Queue", load: { _ in page }, follow: { path, _ in visited = path }, close: {})
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let row = try await element("APP-1", window, scene)
            XCTAssertEqual(row.accessibilityCustomActions?.map(\.name), ["Open ticket", "Move down"])
            let grip = try await element("Reorder APP-1", window, scene)
            XCTAssertLessThanOrEqual(grip.accessibilityFrame.maxX, row.accessibilityFrame.minX)
            XCTAssertTrue(row.accessibilityActivate())
            XCTAssertEqual(visited, "/queue?ticket=APP-1")
        }
    }
}

extension ScreenViewTests {
    func testCompactQueueShowsEveryOriginWithoutHorizontalScrolling() async throws {
        let page = try Screen.decode(Data("""
        {"route":"/queue","version":1,"presentation":"native","requires":["queue.v1"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Queue"},"sections":[],
         "views":[{"id":"next","text":"Up next","address":"","count":32},
                  {"id":"inbox","text":"Inbox","address":"origin=inbox","count":0},
                  {"id":"sessions","text":"Sessions","address":"origin=sessions","count":24},
                  {"id":"reports","text":"Reports","address":"origin=reports","count":12},
                  {"id":"epics","text":"Epics","address":"view=epics","count":10}]}
        """.utf8), route: "/queue")
        try await withWindow(CGSize(width: 382, height: 580), style: .light, category: .large) { window, scene in
            let view = ScreenView(title: "Queue", load: { _ in page }, follow: { _, _ in }, close: {})
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let current = try await element("Up next · 32", window, scene)
            let actions = current.accessibilityCustomActions ?? []
            let choices = try XCTUnwrap(page.views).dropFirst().map { $0.text + " · " + String($0.count!) }
            XCTAssertTrue(Set(actions.map(\.name)).isSuperset(of: choices), "Every destination must be available from the title")
            XCTAssertNil(visibleElement("More sections", in: window))
            let reports = try XCTUnwrap(actions.first { $0.name == "Reports · 12" })
            XCTAssertTrue(try XCTUnwrap(reports.actionHandler)(reports))
            let selected = try await element("Reports · 12", window, scene)
            XCTAssertTrue(selected.accessibilityTraits.contains(.button))
            XCTAssertLessThanOrEqual(window.convert(selected.accessibilityFrame, from: nil).maxX, window.bounds.maxX)
        }
    }
}

extension ScreenViewTests {
    func testEpicExecutionIsDistinctFromTrackerState() async throws {
        let page = try Screen.decode(Data("""
        {"route":"/queue","version":1,"presentation":"native","requires":["queue.v1"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Audit security and privacy before release"},
         "head":{"id":"audit","text":"todo · high","detail":"Running · 13 of 18 complete · codex"},
         "sections":[{"id":"members","rows":[
           {"id":"audit:a","key":"APP-1","text":"APP-1 · Close settings","detail":"Done",
            "link":{"route":"/ticket","presentation":"native","input":{"id":"APP-1"}}},
           {"id":"audit:b","key":"APP-2","text":"APP-2 · Share a link","detail":"Running · Outside this Epic",
            "link":{"route":"/ticket","presentation":"native","input":{"id":"APP-2"}}}]}]}
        """.utf8), route: "/queue")
        try await withWindow(CGSize(width: 370, height: 666), style: .dark, category: .large) { window, scene in
            let view = ScreenView(title: "Queue", load: { _ in page }, follow: { _, _ in }, close: {},
                                  address: "/queue?epic=audit", queue: true, live: try connectedStore())
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let done = try await element("APP-1 · Close settings", window, scene)
            let running = try await element("APP-2 · Share a link", window, scene)
            XCTAssertEqual(done.accessibilityValue, "Done")
            XCTAssertEqual(running.accessibilityValue, "Running · Outside this Epic")
            let progress = try XCTUnwrap(visibleElement("Epic progress", in: window))
            XCTAssertEqual(progress.accessibilityValue, "Running, 13 of 18 complete")
            XCTAssertNotNil(visibleElement("Tracker · To do · High priority", in: window))
        }
    }

    func testEpicListsTicketsThatCanRunAboveBlockedOnes() async throws {
        let page = try Screen.decode(Data("""
        {"route":"/queue","version":1,"presentation":"native","requires":["queue.v1"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Audit privacy"},
         "sections":[{"id":"members","rows":[
           {"id":"audit:a","key":"APP-1","text":"APP-1 · Share a link","status":{"text":"Blocked","tone":"neutral"}},
           {"id":"audit:b","key":"APP-2","text":"APP-2 · Close settings","status":{"text":"Ready","tone":"neutral"}}]}]}
        """.utf8), route: "/queue")
        try await withWindow(CGSize(width: 390, height: 844), style: .dark, category: .large) { window, scene in
            var view = ScreenView(title: "Queue", load: { _ in page }, follow: { _, _ in }, close: {},
                                  address: "/queue?epic=audit", queue: true, live: try connectedStore())
            view.standalone = true
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            try await assertAbove("Up next · 1", "Waiting · 1", in: window, scene: scene)
        }
    }

    func testEpicListsOnlyItsOwnFailedRequests() async throws {
        // The Epic's own requests come last, so once they show, the others would have been laid out above them.
        let requests = [("epic-other", "Start records"), ("APP-9", "Start links"), ("epic-audit", "Start audit"), ("APP-1", "Start settings")]
            .map { (operation: LiveOperation(id: UUID(), subjectID: $0, ticketKeyRevision: nil, state: .failed, order: 1), text: $1) }
        let receipts = requests.map { #"{"id":"\#($0.operation.id.uuidString.lowercased())","text":"\#($0.text)","detail":"Refused"}"# }
        let page = try Screen.decode(Data("""
        {"route":"/queue","version":1,"presentation":"native","requires":["queue.v1"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Audit privacy"},
         "head":{"id":"audit","text":"todo","detail":"Ready · 0 of 1 complete"},
         "sections":[{"id":"requests","heading":{"text":"Requests"},"rows":[\(receipts.joined(separator: ","))]},
           {"id":"members","rows":[{"id":"audit:a","key":"APP-1","text":"APP-1 · Close settings","detail":"Ready"}]}]}
        """.utf8), route: "/queue")
        try await withWindow(CGSize(width: 390, height: 844), style: .dark, category: .large) { window, scene in
            var view = ScreenView(title: "Queue", load: { _ in page }, follow: { _, _ in }, close: {},
                                  address: "/queue?epic=audit", queue: true, live: try connectedStore())
            view.standalone = true
            view.operations = requests.map(\.operation)
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            _ = try await element("Start settings", window, scene)
            XCTAssertNotNil(visibleElement("Start audit", in: window))
            XCTAssertNil(visibleElement("Start records", in: window), "Another Epic's request")
            XCTAssertNil(visibleElement("Start links", in: window), "A request for a ticket outside this Epic")
        }
    }

    func testNowOpensTheSelectedEpicInContext() async throws {
        let page = try Screen.decode(Data("""
        {"route":"/","version":1,"presentation":"native","requires":["controls"],"revision":"now",
         "layout":"list","state":"ready","panel":{"text":"Now"},
         "sections":[{"id":"mine","heading":{"text":"Your queue · 1"},"rows":[{"id":"plan:one","text":"Import records",
           "link":{"route":"/epic","presentation":"native","input":{"id":"chosen"}},
           "menu":[{"intent":"open","text":"Open Epic"},{"intent":"queueChange","text":"Pin"},
                   {"intent":"queueChange","target":"cancel","text":"Cancel Epic"}]}]}]}
        """.utf8), route: "/")
        try await withWindow(CGSize(width: 390, height: 844), style: .light, category: .large) { window, scene in
            var visited: String?
            let view = ScreenView(title: "Now", load: { _ in page }, follow: { path, _ in visited = path }, close: {})
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let row = try await element("Import records", window, scene)
            XCTAssertEqual(row.accessibilityCustomActions?.map(\.name), ["Open Epic", "Pin", "Cancel Epic"])
            XCTAssertTrue(row.accessibilityActivate())
            XCTAssertEqual(visited, "/queue?epic=chosen")
        }
    }
}

extension ScreenViewTests {
    func testEpicRowDrawsItsProjectIconsWithTheMainOneLargestAndNamesThem() async throws {
        let page = try Screen.decode(Data("""
        {"route":"/queue","version":1,"presentation":"native","requires":["queue.v1"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Queue"},
         "sections":[{"id":"mine","rows":[{"id":"epic:one","text":"Import records","detail":"Ready · 0 of 3 complete",
           "facts":{"state":"Ready","completed":0,"total":3,"projects":["red","blue"]},
           "link":{"route":"/epic","presentation":"native","input":{"id":"one"}}}]}]}
        """.utf8), route: "/queue")
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let live = try LiveStore(file: file, transport: IconPeer())
        defer { live.logout() }
        try live.apply(JSONDecoder().decode(LiveFrame.self, from: Data("""
        {"config":{"projects":[{"trackerProjectId":"red","name":"Server"},{"trackerProjectId":"blue","name":"Website"}]},"status":{}}
        """.utf8)), source: .live)
        let size = CGSize(width: 390, height: 844)
        try await withWindow(size, style: .light, category: .large) { window, scene in
            var view = ScreenView(title: "Queue", load: { _ in page }, follow: { _, _ in }, close: {},
                                  address: "/queue?view=epics", queue: true, live: live)
            view.snapshot = live.state
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let row = try await element("Import records", window, scene)
            XCTAssertTrue(row.accessibilityValue?.hasSuffix("Server, Website") == true, row.accessibilityValue ?? "No value")
            var drawn = false
            let _: Bool = try await rendered("both SVG icons", scene: scene) {
                guard ["red", "blue"].allSatisfy({ ProjectIcons.shared.image($0) != nil }) else { return nil }
                defer { drawn = true }
                return drawn ? true : nil
            }
            let (red, blue) = try iconFrames(in: window)
            XCTAssertEqual(red.width, 20, accuracy: 1)
            XCTAssertEqual(blue.width, 14, accuracy: 1)
            XCTAssertLessThan(red.maxX, blue.minX)
        }
    }

    func testTicketRowReadsItsProjectAndLevelsInWords() async throws {
        let page = try Screen.decode(Data("""
        {"route":"/queue","version":1,"presentation":"native","requires":["queue.v1"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Queue"},
         "sections":[{"id":"sessions","rows":[{"id":"APP-1","key":"APP-1","text":"APP-1 · Import records","status":{"text":"Ready","tone":"neutral"},
           "detail":"Server: APP-7 · Medium priority · Low difficulty","facts":{"projects":["red"]},
           "link":{"route":"/ticket","presentation":"native","input":{"id":"APP-1"}}}]}]}
        """.utf8), route: "/queue")
        let live = try connectedStore()
        try live.apply(JSONDecoder().decode(LiveFrame.self, from: Data("""
        {"config":{"projects":[{"trackerProjectId":"red","name":"Server"}]},"status":{}}
        """.utf8)), source: .live)
        try await withWindow(CGSize(width: 390, height: 844), style: .light, category: .large) { window, scene in
            var view = ScreenView(title: "Queue", load: { _ in page }, follow: { _, _ in }, close: {},
                                  address: "/queue?origin=sessions", queue: true, live: live)
            view.snapshot = live.state
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let row = try await element("APP-1 · Import records", window, scene)
            XCTAssertEqual(row.accessibilityValue, "Server: APP-7 · Medium priority · Low difficulty, Ready, Server")
        }
    }

    func testTicketBodyRendersItsMarkdownBlocks() async throws {
        let page = try Screen.decode(Data(#"""
        {"route":"/ticket","version":1,"presentation":"native","requires":[],"revision":"one","layout":"detail","state":"ready",
         "panel":{"text":"APP-1"},"head":{"id":"APP-1","text":"Render a description"},
         "sections":[{"id":"description","heading":{"text":"Description"},"rows":[
           {"id":"description-0","kind":"markdown","text":"## Problem\n\nRun `make`.\n\n```\nfirst "},
           {"id":"description-1","kind":"markdown","text":"line\n```\n\n<details>\n<summary>Earlier notes</summary>\n\nOld\n\n</details>"}]}]}
        """#.utf8), route: "/ticket")
        try await withWindow(CGSize(width: 390, height: 844), style: .dark, category: .large) { window, scene in
            let view = ScreenView(title: "Ticket", load: { _ in page }, follow: { _, _ in }, close: {})
            window.rootViewController = UIHostingController(rootView: view)
            window.makeKeyAndVisible()
            let heading = try await element("Problem", window, scene)
            XCTAssertTrue(heading.accessibilityTraits.contains(.header))
            for text in ["Run make.", "first line"] { _ = try await element(text, window, scene) }
            XCTAssertNil(visibleElement("Old", in: window))
            let notes = try await element("Earlier notes", window, scene)
            XCTAssertTrue(notes.accessibilityActivate())
            _ = try await element("Old", window, scene)
        }
    }

    // A phone gives its main thread 1 MB. The simulator's 8 MB would hide the overflow.
    func testCrowdedAndNestedMarkdownFitsAPhoneStack() {
        let crowded = (0..<400).map { "`path/\($0).swift`" }.joined(separator: " ")
        let quotes = String(repeating: "> ", count: 12) + "deepest"
        let list = (0..<20).map { String(repeating: "  ", count: $0) + "- level" }.joined(separator: "\n")
        for source in [crowded, "## " + crowded, "| A |\n|---|\n| \(crowded) |", quotes, list] {
            XCTAssertEqual(MarkdownPart.parts(of: source), [.text(source)], "The renderer must draw this source")
            let host = UIHostingController(rootView: MarkdownText(text: source))
            let thread = pthread_self()
            let end = Int(bitPattern: pthread_get_stackaddr_np(thread)) - pthread_get_stacksize_np(thread)
            var size = CGSize.zero
            descend(until: end + 1_008 * 1_024) { size = host.sizeThatFits(in: CGSize(width: 390, height: 844)) }
            XCTAssertGreaterThan(size.height, 0)
        }
    }

    @inline(never)
    private func descend(until limit: Int, _ body: () -> Void) {
        var marker = 0
        if withUnsafeMutablePointer(to: &marker, { Int(bitPattern: $0) }) > limit { descend(until: limit, body) } else { body() }
        withExtendedLifetime(marker) {}
    }

    // The two fixture icons are the only pure red and pure blue on screen.
    private func iconFrames(in window: UIWindow) throws -> (red: CGRect, blue: CGRect) {
        let width = Int(window.bounds.width), height = Int(window.bounds.height)
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let context = try XCTUnwrap(CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
            space: XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB)), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let shot = UIGraphicsImageRenderer(size: window.bounds.size).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
        }
        context.draw(try XCTUnwrap(shot.cgImage), in: window.bounds)
        var red = CGRect.null, blue = CGRect.null
        for y in 0..<height {
            for x in 0..<width {
                let i = (y * width + x) * 4, spot = CGRect(x: x, y: y, width: 1, height: 1)
                if pixels[i] > 220, pixels[i + 1] < 40, pixels[i + 2] < 40 { red = red.union(spot) }
                if pixels[i] < 40, pixels[i + 1] < 40, pixels[i + 2] > 220 { blue = blue.union(spot) }
            }
        }
        return (red, blue)
    }
}

@MainActor
private final class IconPeer: LiveTransport {
    func send(_ request: LiveRequest) async throws -> Data {
        guard case .projectIcon(let id) = request else { throw LiveError.unavailable }
        return Data(#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="\#(id)"/></svg>"#.utf8)
    }

    func events(_ sections: Set<LiveSection>, receive: @MainActor @Sendable (LiveFrame) throws -> Void) async throws {
        throw LiveError.invalid
    }
}
