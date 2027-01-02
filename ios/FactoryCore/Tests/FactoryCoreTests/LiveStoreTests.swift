import Foundation
import XCTest
@testable import FactoryCore

@MainActor
final class LiveStoreTests: XCTestCase {
    private func directory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: url) }
        return url
    }

    func testServerRevisionAddsNativeDestinationAndRollsBackInPlace() async throws {
        let peer = Peer(), store = try LiveStore(file: directory().appending(path: "saved"), transport: peer)
        let entry = try JSONDecoder().decode(Screen.Entry.self, from: Data(#"{"route":"/runs","text":"Runs"}"#.utf8))
        let first = #"{"id":"first","rows":[{"id":"one","text":"Earlier"}]}"#
        let second = #"{"id":"second","rows":[{"id":"two","text":"Next"}]}"#
        let updated = #"{"id":"first","rows":[{"id":"one","text":"Explore","link":{"presentation":"native","route":"/screens/recent"},"menu":[{"intent":"open","text":"Browse"}]}]}"#
        let filter = #""filters":{"fields":[],"searchLabel":"Find runs","text":""},"#
        let added = #"{"id":"provider","text":"Provider","control":"picker","value":"new","options":[{"text":"New provider","value":"new"}]}"#
        for revision in ["one", "two", "one"] {
            let newer = revision == "two"
            peer.read = { request in
                guard case .screen(let data) = request,
                      let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let route = object["route"] as? String else { throw LiveError.invalid }
                if route == "/settings" {
                    return Data("""
                    {"version":1,"presentation":"native","route":"/settings","requires":["settings.v1"],
                     "base":"\(String(repeating: "a", count: 64))","changes":0,
                     "tabs":[{"id":"one","text":"Settings","groups":[{"id":"config","text":"Configuration",
                     "fields":[\(newer ? added : "")],"menu":[],"actions":[]}]}]}
                    """.utf8)
                }
                guard route == "/runs" || (newer && route == "/screens/recent") else { throw LiveError.missing }
                return Data("""
                {"version":1,"presentation":"native","route":"\(route)","requires":["screen.v1"],"revision":"\(revision)",
                 "layout":"list","state":"ready","panel":{"text":"Runs"},\(newer ? filter : "")
                 "sections":[\(newer ? second + "," + updated : first + "," + second)]}
                """.utf8)
            }
            let page = try await store.screen(entry, input: [:])
            XCTAssertEqual(page.sections.map(\.id), newer ? ["second","first"] : ["first","second"])
            XCTAssertEqual(page.filters?.searchLabel, newer ? "Find runs" : nil)
            await store.settings.perform()
            XCTAssertEqual(store.settings.values["provider"], newer ? "new" : nil)
            let row = try XCTUnwrap(page.sections.first { $0.id == "first" }?.rows.first)
            XCTAssertEqual(row.text, newer ? "Explore" : "Earlier")
            if newer {
                XCTAssertEqual(row.menu?.first?.intent, "open")
                XCTAssertEqual(row.link?.path, "/screens/recent")
            } else { XCTAssertNil(row.link) }
        }
    }

    func testUncertainDeletionStopsTheRemainingReviewAndNeverReplays() async throws {
        let peer = Peer(), file = try directory().appending(path: "cleanup")
        let store = try LiveStore(file: file, transport: peer)
        defer { store.suspend() }
        store.dashboardConnection(true)
        let item = { (name: String) in
            #"{"type":"remove","path":"/work/\#(name)","projectId":"app","fingerprint":"\#(String(repeating: "a", count: 64))"}"#
        }
        let page = try Screen.decode(Data("""
        {"version":1,"presentation":"native","route":"/cleanup","requires":["storage"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Review"},"sections":[],
         "cleanup":{"title":"Delete","message":"Remove both folders","confirm":"Delete","items":[\(item("a")),\(item("b"))]}}
        """.utf8), route: "/cleanup")
        var sent = [UUID]()
        peer.read = { request in
            switch request {
            case .cleanup(let id, let body):
                sent.append(id)
                let payload = try JSONDecoder().decode(LiveValue.self, from: body)
                XCTAssertEqual(payload["type"]?.text, "remove")
                guard case .array(let targets) = payload["targets"] else { throw LiveError.invalid }
                XCTAssertEqual(targets.compactMap { $0["path"]?.text }, ["/work/a"])
                return Data(#"{"id":"\#(id)","state":"running"}"#.utf8)
            case .operation(let id):
                XCTAssertEqual(id, sent.first)
                return Data(#"{"id":"\#(id)","state":"uncertain"}"#.utf8)
            default: throw LiveError.invalid
            }
        }
        try await store.submitCleanup(XCTUnwrap(page.cleanup))
        await store.reconciliation?.value
        XCTAssertEqual(store.cleanups.map(\.state), [.uncertain])
        XCTAssertEqual(store.queuedCleanup, 0, "An uncertain outcome must retire unsent deletion authority")
        let reopened = try LiveStore(file: file, transport: peer)
        reopened.reconcile()
        await reopened.reconciliation?.value
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(reopened.cleanups.map(\.id), sent)
        XCTAssertFalse(try String(contentsOf: file, encoding: .utf8).contains("/work/"))
    }

    func testAcceptedProjectFilterLeadsTheNextCatalogButDraftsDoNotChangeIt() async throws {
        let peer = Peer(), file = try directory().appending(path: "filters")
        let dashboard = Dashboard(origin: URL(string: "https://example.test")!)
        let entry = try JSONDecoder().decode(Screen.Entry.self, from: Data(#"{"route":"/queue","text":"Queue"}"#.utf8))
        peer.read = { _ in Data("""
        {"version":1,"presentation":"native","route":"/queue","requires":["lists"],"revision":"one",
         "state":"ready","layout":"list","panel":{"text":"Queue"},"sections":[],
         "filters":{"text":"","searchLabel":"Search","fields":[{"key":"projects","label":"Project",
           "multiple":true,"selected":["A"],"reset":[],"options":[{"id":"A","title":"One"},{"id":"B","title":"Two"}]}]}}
        """.utf8) }
        let store = try LiveStore(file: file, transport: peer)
        store.rememberList(try XCTUnwrap(dashboard.localPage("/runs?projects=B")), dashboard: dashboard)
        let next = try LiveStore(file: file, transport: peer)
        let preview = try await next.screen(entry, input: ["address": "projects=A"])
        XCTAssertEqual(preview.filters?.fields.first?.selected, ["A"])
        let reopened = try await next.screen(entry, input: [:])
        XCTAssertEqual(reopened.filters?.fields.first?.options.map(\.id), ["B", "A"])
        next.logout()
        let clean = try await LiveStore(file: file, transport: peer).screen(entry, input: [:])
        XCTAssertEqual(clean.filters?.fields.first?.options.map(\.id), ["A", "B"])
    }

    func testScreenRollbackReturnsToDashboardWithoutReplayingAnAction() async throws {
        let peer = Peer(), store = try LiveStore(file: directory().appending(path: "saved"), transport: peer)
        let entry = try JSONDecoder().decode(Screen.Entry.self, from: Data(#"{"route":"/work","text":"Work"}"#.utf8))
        let input = ["state":"waiting"]
        peer.read = { request in
            guard case .screen(let body) = request,
                  let fields = try JSONSerialization.jsonObject(with: body) as? [String: Any],
                  fields["route"] as? String == entry.route, fields["input"] as? [String: String] == input,
                  (fields["capabilities"] as? [String])?.contains("screen.v1") == true else { throw LiveError.invalid }
            return Data(#"{"presentation":"legacy","reason":"disabled"}"#.utf8)
        }
        do {
            _ = try await store.screen(entry, input: input)
            XCTFail("Rolled-back screen was still available")
        } catch LiveError.missing {}
        XCTAssertEqual(peer.requests.count, 1)
        XCTAssertTrue(store.operations.isEmpty)
    }

    func testMalformedPageIsRetryableWithoutRequestingDashboardRollback() async throws {
        let peer = Peer()
        peer.read = { _ in Data("broken".utf8) }
        let store = try LiveStore(file: directory().appending(path: "state"), transport: peer)
        let entry = try JSONDecoder().decode(Screen.Entry.self, from: Data(#"{"route":"/runs","text":"Runs"}"#.utf8))
        do {
            _ = try await store.screen(entry, input: [:])
            XCTFail("Unreadable page was accepted")
        } catch { XCTAssertEqual(error as? LiveError, .invalid) }
    }

    func testDraftReturnsOnlyForMatchingLoginAndConfiguration() async throws {
        let root = try directory(), peer = Peer()
        func open(_ login: String) throws -> LiveStore {
            let origin = URL(string: "https://forge.example")!
            let cookie = try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields: [
                "Set-Cookie":"factory_session=\(login); Path=/; HttpOnly; Secure"
            ], for: origin).first)
            let file = LiveCache.file(root, dashboard: Dashboard(origin: origin), cookie: cookie)
            return try LiveStore(file: file, transport: peer, tabCache: LiveTabCache(file: file, cookie: cookie))
        }
        var base = "a"
        peer.read = { _ in Data("""
        {"version":1,"presentation":"native","route":"/settings","requires":["settings.v1"],
         "base":"\(String(repeating: base, count: 64))","changes":0,
         "tabs":[{"id":"projects","text":"Projects","groups":[{"id":"projects.0","text":"One","fields":[
           {"id":"projects.0.baseBranch","text":"Base","control":"text","value":"main"}],"menu":[],"actions":[]}]}]}
        """.utf8) }
        let first = try open("one")
        await first.settings.open("/settings/projects")
        first.settings.update(["projects.0.baseBranch":"ne"])
        let reply = try XCTUnwrap(peer.read)
        peer.read = { request in
            // Finish typing after the background request has left the editor.
            first.settings.update(["projects.0.baseBranch":"next"])
            return try reply(request)
        }
        await first.settings.perform(.status)
        peer.read = reply
        XCTAssertEqual(first.settings.values["projects.0.baseBranch"], "next")
        first.suspend()
        let other = try open("two")
        await other.settings.open("/settings/projects")
        XCTAssertEqual(other.settings.changes, 0)
        let restored = try open("one")
        await restored.settings.open("/settings/projects")
        XCTAssertEqual(restored.settings.values["projects.0.baseBranch"], "next")
        base = "b"
        let stale = try open("one")
        await stale.settings.open("/settings/projects")
        XCTAssertNotEqual(stale.settings.values["projects.0.baseBranch"], "next")
        restored.logout()
        let cleared = try open("one")
        await cleared.settings.open("/settings/projects")
        XCTAssertEqual(cleared.settings.changes, 0)
    }

    func testGapAndMissedLastDeltaRequireFreshSnapshot() throws {
        for event in ["state", "heartbeat"] {
            var stream = LiveStream()
            let first = try XCTUnwrap(stream.parse("event: state\nid: 1\ndata: {\"status\":{\"jobs\":[]}}"))
            XCTAssertEqual(first.status["jobs"], .array([]))
            let update = "event: state\nid: 2\ndata: {\"delta\":true,\"status\":{\"recent\":1}}"
            XCTAssertNotNil(try stream.parse(update))
            XCTAssertNil(try stream.parse(update))
            XCTAssertNil(try stream.parse("event: state\nid: 1\ndata: {}"))
            XCTAssertThrowsError(try stream.parse("event: \(event)\nid: 4\ndata: {\"delta\":true,\"status\":{}}")) {
                XCTAssertEqual($0 as? LiveError, .gap)
            }
        }
    }

    func testMetadataOnlyDeltaKeepsRowsUntilReplacement() throws {
        var state = LiveState()
        let first = #"{"status":{"sessionTickets":{"rows":[{"taskId":"one"}],"at":"a"},"upNext":{}}}"#
        try state.apply(JSONDecoder().decode(LiveFrame.self, from: Data(first.utf8)))
        let tick = #"{"delta":true,"status":{"upNext":null},"sessionMeta":{"at":"b","error":null,"total":1}}"#
        try state.apply(JSONDecoder().decode(LiveFrame.self, from: Data(tick.utf8)))
        XCTAssertEqual(state.status["sessionTickets"]?["rows"], .array([.object(["taskId": .string("one")])]))
        XCTAssertEqual(state.status["sessionTickets"]?["at"], .string("b"))
        XCTAssertEqual(state.status["upNext"], .null)
        try state.apply(JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{}}"#.utf8)))
        XCTAssertNil(state.status["sessionTickets"])
    }

    func testHistoryKeepsSuccessfulRowsAndUsesNewestChangeAsInclusiveCursor() throws {
        var history = RunHistory()
        let before = "2026-01-01T00:00:00.000Z", after = "2026-01-02T00:00:00.000Z"
        try history.merge(Data("""
        [{"id":"a","state":"complete","createdAt":"\(before)","completedAt":"\(after)"},
         {"id":"b","state":"waiting","createdAt":"\(before)"}]
        """.utf8))
        XCTAssertEqual(history.cursor, after)
        try history.merge(Data("""
        {"jobs":[{"id":"b","state":"complete","createdAt":"\(before)"},
                 {"id":"c","state":"waiting","createdAt":"\(after)"}],"cursor":"\(after)"}
        """.utf8))
        XCTAssertEqual(history.rows.map(\.id), ["c", "b", "a"])
        XCTAssertEqual(history.rows.map(\.state), ["waiting", "complete", "complete"])
    }

    func testOnlyInstalledSessionRestoresReadOnlyCountAndLogoutErasesIt() throws {
        let root = try directory(), origin = URL(string: "https://app.example")!
        func open(_ value: String) throws -> LiveStore {
            let cookie = try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields: [
                "Set-Cookie": "factory_session=\(value); Path=/; HttpOnly; Secure"
            ], for: origin).first)
            return try LiveStore(dashboard: Dashboard(origin: origin), cookie: cookie, directory: root)
        }
        try open("first").rememberWaiting(3)
        XCTAssertNil(try open("other").lastKnownStatus)
        let restored = try open("first")
        XCTAssertEqual(restored.lastKnownStatus, "Last known status · Read only\n3 runs waiting")
        XCTAssertFalse(restored.canWrite)
        restored.logout()
        XCTAssertNil(try open("first").lastKnownStatus)
    }

    func testEpicOrderKeepsHiddenProjectsInPlaceAndFollowsProjectIDsAcrossLaunches() throws {
        let peer = Peer(), file = try directory().appending(path: "session")
        func open(_ last: String) throws -> LiveStore {
            let store = try LiveStore(file: file, transport: peer)
            let frame = try JSONDecoder().decode(LiveFrame.self, from: Data("""
            {"status":{},"config":{"projects":[{"trackerProjectId":"A","name":"Zulu"},
              {"trackerProjectId":"B","name":"Hidden"},{"trackerProjectId":"C","name":"\(last)"}]}}
            """.utf8))
            try store.apply(frame, source: .live)
            return store
        }
        let store = try open("Atlas")
        XCTAssertEqual(store.epicProjectOrder, ["Zulu", "Hidden", "Atlas"])
        try store.arrangeEpicProjects(["Atlas", "Zulu"])
        let restored = try open("Renamed")
        XCTAssertEqual(restored.epicProjectOrder, ["Renamed", "Hidden", "Zulu"])
        XCTAssertThrowsError(try restored.arrangeEpicProjects(["Finished", "Zulu"]))
        try restored.arrangeEpicProjects(nil)
        XCTAssertEqual(try open("Renamed").epicProjectOrder, ["Zulu", "Hidden", "Renamed"])
        XCTAssertTrue(peer.requests.isEmpty, "Changing the view order must not change the scheduler")
    }

    func testEpicDisclosureFollowsProjectIdentityThroughPreviewFiltersAndRelaunch() async throws {
        let peer = Peer(), file = try directory().appending(path: "session")
        let url = try XCTUnwrap(URL(string: "https://forge.example"))
        let cookie = try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields: [
            "Set-Cookie": "factory_session=installed; Path=/; HttpOnly; Secure"
        ], for: url).first)
        func open() throws -> LiveStore {
            try LiveStore(file: file, transport: peer, tabCache: LiveTabCache(file: file, cookie: cookie))
        }
        func configure(_ store: LiveStore, _ name: String) throws {
            try store.apply(JSONDecoder().decode(LiveFrame.self, from: Data("""
            {"status":{},"config":{"projects":[{"trackerProjectId":"B","name":"Zulu"},
             {"trackerProjectId":"A","name":"\(name)"}]}}
            """.utf8)), source: .live)
        }
        let entry = try JSONDecoder().decode(Screen.Entry.self, from: Data(#"{"route":"/queue","text":"Queue"}"#.utf8))
        let input = ["address": "view=epics"]
        func response(_ name: String) -> Data {
            Data("""
            {"version":1,"presentation":"native","route":"/queue","requires":[],"revision":"one",
             "state":"ready","layout":"list","panel":{"text":"Queue"},"sections":[
             {"id":"group-\(name)","rows":[{"id":"epic:a","text":"Task"}]},
             {"id":"group-Zulu","rows":[{"id":"epic:z","text":"Second task"}]},
             {"id":"group-Finished","rows":[{"id":"epic:b","text":"Completed"}]}]}
            """.utf8)
        }
        let store = try open()
        try configure(store, "Atlas")
        try store.arrangeEpicProjects(["Atlas", "Zulu"])
        peer.read = { _ in response("Atlas") }
        let page = try await store.screen(entry, input: input)
        try store.rememberFold("group-Atlas", folded: true, in: page)
        try store.rememberFold("group-Finished", folded: false, in: page)
        let custom = try open()
        await custom.restoreTabPreviews()
        XCTAssertEqual(custom.epicProjectOrder, ["Atlas", "Zulu"])
        // Reset after the screen was cached. Neither order nor folds should
        // depend on another screen fetch before the process exits.
        try store.arrangeEpicProjects(nil)
        let next = try open()
        await next.restoreTabPreviews()
        let preview = try XCTUnwrap(next.preview("/queue", input: input))
        guard case .epics(let groups) = preview.destinationData(in: preview.sections, inspecting: false,
            epic: false, editingPlan: false, projectOrder: next.epicProjectOrder) else { return XCTFail("Expected Epics") }
        XCTAssertEqual(groups.compactMap(\.epicProject), ["Zulu", "Atlas"], "Match the live order before the catalog loads")
        var list = Screen.ListState()
        list.reconcile(preview, address: "view=epics", sectionFolds: next.sectionFolds(in: preview))
        XCTAssertEqual(list.folded, ["group-Atlas"])
        try configure(next, "Renamed")
        let renamed = try Screen.decode(response("Renamed"), route: "/queue")
        let folds = next.sectionFolds(in: renamed)
        list.reconcile(renamed, address: "view=epics&q=Task", sectionFolds: folds)
        XCTAssertTrue(list.folded.isEmpty)
        list.reconcile(renamed, address: "view=epics", sectionFolds: folds)
        XCTAssertEqual(list.folded, ["group-Renamed"])
        try next.rememberFold("group-Renamed", folded: false, in: renamed)
        let again = try open()
        try configure(again, "Renamed")
        XCTAssertEqual(again.sectionFolds(in: renamed)["group-Renamed"], false)
        again.logout()
        XCTAssertTrue(try open().sectionFolds(in: renamed).isEmpty)
    }

    func testFirstTabVisitUsesOnlyAnUnchangedPreparedReadOnce() async throws {
        for route in ["/", "/queue", "/runs", "/sources", "/controls"] {
            try await verifyPreparedVisit(route)
        }
    }

    private func verifyPreparedVisit(_ route: String) async throws {
        let tab = Screen.Entry(route: route, text: "Tab", symbol: nil)
        let peer = Peer()
        var revision = 0
        peer.read = { request in
            guard case .screen = request else { throw LiveError.invalid }
            revision += 1
            return Data("""
            {"contract":"forge.data.v1","version":1,"route":"\(route)","requires":[],"state":"ready",
             "revision":"\(revision)","invalidateOn":["jobs"],"actions":{},"collections":{}}
            """.utf8)
        }
        let store = try LiveStore(file: directory().appending(path: "session"), transport: peer)
        let input = ["/", "/controls"].contains(route) ? store.requestInput(overview: true)
            : route == "/queue" ? store.requestInput(overview: false) : [:]
        store.prepareTab(tab)
        await store.preparingTabs[route]?.value
        let connected = try JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"jobs":[{"id":"a"}]}}"#.utf8))
        try store.apply(connected, source: .live)
        await store.preparingTabs[route]?.value
        XCTAssertEqual(store.preview(route, input: input)?.revision, "1", "\(route) must be ready before selection")
        let initial = try await store.screen(tab, input: input)
        XCTAssertEqual(initial.revision, "1", "The first visit must not wait on a second request")
        let refresh = try await store.screen(tab, input: input)
        XCTAssertEqual(refresh.revision, "2")

        store.prepareTab(tab)
        await store.preparingTabs[route]?.value
        let frame = try JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"jobs":[]}}"#.utf8))
        try store.apply(frame, source: .live)
        let changed = try await store.screen(tab, input: input)
        XCTAssertEqual(changed.revision, "4", "A live change invalidates prepared actions")

        store.prepareTab(tab)
        await store.preparingTabs[route]?.value
        var changedInput = input
        if route == "/" || route == "/controls" {
            store.dismissIssue("issue")
            changedInput = store.requestInput(overview: true)
        } else {
            changedInput["address"] = "q=other"
        }
        let updated = try await store.screen(tab, input: changedInput)
        XCTAssertEqual(updated.revision, "6", "A local change invalidates prepared actions")
    }

    func testTabBadgesShareControlsReadUntilTheLiveStateChanges() async throws {
        let entry = Screen.Entry(route: "/controls", text: "Controls", symbol: nil)
        let peer = Peer(), store = try LiveStore(file: directory().appending(path: "session"), transport: peer)
        store.dashboardConnection(true)
        var reads = 0
        peer.read = { request in
            guard case .screen = request else { throw LiveError.invalid }
            reads += 1
            return Data("""
            {"contract":"forge.data.v1","version":1,"route":"/controls","requires":[],"state":"ready",
             "revision":"\(reads)","badges":{"/":\(reads)},"invalidateOn":["jobs"],"actions":{},"collections":{}}
            """.utf8)
        }
        let input = store.requestInput(overview: true)
        let first = try await store.screen(entry, input: input)
        let badge = try await store.badgeScreen(entry, input: input)
        XCTAssertEqual(badge.badges, first.badges)
        let frame = try JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"jobs":[]}}"#.utf8))
        try store.apply(frame, source: .live)
        async let queue = store.badgeScreen(entry, input: input)
        async let runs = store.badgeScreen(entry, input: input)
        let updated = try await [queue, runs]
        XCTAssertEqual(updated.map { $0.badges?["/"] }, [2, 2])
        let explicit = try await store.screen(entry, input: input)
        XCTAssertEqual(explicit.badges?["/"], 3, "Manual refresh must still contact Forge")
    }

    func testRelaunchKeepsStartOptionsIncludingOverrides() throws {
        let file = try directory().appending(path: "saved")
        func relaunch(_ store: LiveStore? = nil) throws -> LiveStore {
            store?.suspend()
            return try LiveStore(file: file, transport: Peer())
        }
        let store = try relaunch()
        store.rememberStart(["provider": "codex", "model": "auto", "limits": "idle,reserve"])
        let reopened = try relaunch(store)
        XCTAssertEqual(reopened.startDraft, ["provider": "codex", "model": "auto", "limits": "idle,reserve"])
        reopened.rememberStart(reopened.startDraft.merging(["limits": ""]) { _, new in new })
        XCTAssertEqual(try relaunch(reopened).startDraft["limits"], "")
    }

    func testRelaunchRestoresProtectedQueueRowsWithoutRestoringCommands() async throws {
        let root = try directory(), peer = Peer()
        func open(_ session: String = "installed", host: String = "forge.example") throws -> LiveStore {
            let origin = try XCTUnwrap(URL(string: "https://" + host))
            let cookie = try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields: [
                "Set-Cookie": "factory_session=\(session); Path=/; HttpOnly; Secure"
            ], for: origin).first)
            let file = LiveCache.file(root, dashboard: Dashboard(origin: origin), cookie: cookie)
            return try LiveStore(file: file, transport: peer, tabCache: LiveTabCache(file: file, cookie: cookie))
        }
        let entry = try JSONDecoder().decode(Screen.Entry.self, from: Data(#"{"route":"/queue","text":"Queue"}"#.utf8))
        peer.read = { _ in Data("""
        {"version":1,"presentation":"native","route":"/queue","requires":["lists"],"revision":"one",
         "state":"ready","layout":"list","panel":{"text":"Queue"},"sections":[{"id":"next","rows":[
          {"id":"APP-8","key":"APP-8","text":"APP-8 · private title","menu":[{"intent":"review","text":"Start"}]},
          {"id":"other","key":"invalid key","text":"private details"}]}]}
        """.utf8) }
        let store = try open()
        _ = try await store.screen(entry, input: [:])
        XCTAssertEqual(store.preview("/queue", input: [:])?.sections.first?.rows.first?.text, "APP-8 · private title")
        XCTAssertNil(store.preview("/queue", input: ["address": "view=epics"]))
        let next = try XCTUnwrap(store.queuePreview(""))
        try store.rememberFold("next", folded: true, in: next)
        peer.read = { _ in Data("""
        {"version":1,"presentation":"native","route":"/queue","requires":["lists"],"revision":"two",
         "state":"ready","layout":"list","panel":{"text":"Queue"},"sections":[{"id":"sessions","rows":[
          {"id":"APP-9","text":"private session"}]}]}
        """.utf8) }
        _ = try await store.screen(entry, input: ["address": "origin=sessions"])
        let reopened = try open()
        XCTAssertNil(reopened.preview("/queue", input: [:]))
        await reopened.restoreTabPreviews()
        let page = try XCTUnwrap(reopened.preview("/queue", input: [:]))
        XCTAssertEqual(reopened.sectionFolds(in: page)["next"], true)
        XCTAssertEqual(reopened.queuePreview("origin=sessions")?.sections.first?.id, "sessions")
        XCTAssertNil(reopened.queuePreview("origin=sessions&q=private"))
        let ticket = try XCTUnwrap(page.sections.first?.visibleRows.first)
        XCTAssertEqual(ticket.text, "APP-8 · private title")
        XCTAssertNotNil(page.savedAt)
        XCTAssertNil(ticket.menu)
        XCTAssertNil(ticket.link)
        XCTAssertNil(reopened.preview("/queue", input: ["address": "view=epics"]))
        XCTAssertNil(reopened.preview("/queue", input: ["review": "yes"]))
        XCTAssertTrue(reopened.lastKnownStatus?.contains("APP-8") == true)
        for case let url as URL in try XCTUnwrap(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)).allObjects {
            if try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true {
                let data = try Data(contentsOf: url)
                for value in ["private", "invalid key", "review", "Start", "installed"] {
                    XCTAssertNil(data.range(of: Data(value.utf8)))
                }
            }
        }
        for other in [try open("other"), try open(host: "another.example")] {
            await other.restoreTabPreviews()
            XCTAssertNil(other.preview("/queue", input: [:]))
        }
        reopened.logout()
        let signedOut = try open()
        await signedOut.restoreTabPreviews()
        XCTAssertNil(signedOut.preview("/queue", input: [:]))
        XCTAssertNil(signedOut.queuePreview("origin=sessions"))
        XCTAssertNil(signedOut.lastKnownStatus)
    }

    func testFailedPollBacksOffAndRevocationEndsRecovery() async throws {
        let peer = Peer()
        var delays: [Duration] = []
        let store = try LiveStore(file: directory().appending(path: "view"), transport: peer) { delay in
            delays.append(delay)
            if delays.count > 7 { throw CancellationError() }
        }
        store.rememberWaiting(1)
        peer.read = { _ in
            if delays.count == 7 { throw LiveError.revoked }
            throw LiveError.unavailable
        }
        store.foreground()
        await store.subscription?.value
        XCTAssertEqual(delays, [1, 2, 4, 8, 16, 30, 30].map { .seconds($0) })
        XCTAssertEqual(store.connection, .signedOut)
        XCTAssertNil(store.lastKnownStatus)
        XCTAssertFalse(store.canWrite)
    }

    func testLinkReplacementDuringOutageDiscardsOldSnapshot() async throws {
        let peer = Peer()
        let store = try LiveStore(file: directory().appending(path: "view"), transport: peer) { _ in throw CancellationError() }
        defer { store.suspend() }
        peer.read = { [weak store] request in
            switch request {
            case .snapshot([.epics]):
                store?.select(.init(sections: [.upNext], report: "new"))
                return Data(#"{"status":{"epics":["old"]}}"#.utf8)
            case .snapshot([.upNext]): return Data(#"{"status":{"upNext":{"tickets":[]}}}"#.utf8)
            case .report("new"):
                return Data(#"{"job":{"id":"new"}}"#.utf8)
            default: throw LiveError.invalid
            }
        }

        store.select(.init(sections: [.epics], report: "old"))
        await store.subscription?.value
        await store.subscription?.value
        await store.reads?.value
        XCTAssertEqual(store.report?["job"]?["id"], .string("new"))
        XCTAssertNil(store.state.status["epics"])
        XCTAssertEqual(store.state.status["upNext"]?["tickets"], .array([]))
        XCTAssertEqual(peer.requests, [.events([.epics]), .snapshot([.epics]), .events([.upNext]),
                                       .snapshot([.upNext]), .report("new")])
    }

    func testLiveBurstCoalescesReadsAndDoesNotCachePrivateFields() async throws {
        let peer = Peer(), file = try directory().appending(path: "session")
        let store = try LiveStore(file: file, transport: peer) { _ in throw CancellationError() }
        defer { store.suspend() }
        peer.stream = { [weak store] receive in
            var stream = LiveStream()
            for id in 1...100 {
                let jobs = #"[{"id":"a","state":"waiting","title":"private"}]"#
                let frame = "event: state\nid: \(id)\ndata: {\"delta\":\(id > 1),\"status\":{\"jobs\":\(jobs)}}"
                if let next = try stream.parse(frame) { try receive(next) }
            }
            await store?.reads?.value
            store?.suspend()
        }
        peer.read = { request in
            guard request == .report("a") else { throw LiveError.invalid }
            return Data(#"{"job":{"id":"a"},"report":{"raw":"private"}}"#.utf8)
        }
        store.select(.init(sections: [.sessionTickets], report: "a"))
        await store.subscription?.value
        XCTAssertEqual(peer.requests, [.events([.sessionTickets]), .report("a")])
        XCTAssertEqual(store.report?["report"]?["raw"], .string("private"))
        let restored = try LiveStore(file: file, transport: peer)
        XCTAssertEqual(restored.lastKnownRuns, ["a": "waiting"])
        XCTAssertFalse(try String(contentsOf: file, encoding: .utf8).contains("private"))
    }

    func testDetailChangeKeepsTheStreamButRejectsThePriorResponse() async throws {
        let peer = Peer()
        let store = try LiveStore(file: directory().appending(path: "view"), transport: peer) { _ in throw CancellationError() }
        defer { store.suspend() }
        peer.stream = { [weak store] receive in
            try receive(JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"jobs":[]}}"#.utf8)))
            await store?.reads?.value
            await store?.reads?.value
            store?.suspend()
        }
        peer.read = { [weak store] request in
            switch request {
            case .report("a"):
                store?.select(.init(report: "b"))
                return Data(#"{"job":{"id":"a"}}"#.utf8)
            case .report("b"): throw LiveError.missing
            default: throw LiveError.invalid
            }
        }
        store.select(.init(report: "a"))
        await store.subscription?.value
        XCTAssertEqual(peer.requests, [.events([]), .report("a"), .report("b")])
        XCTAssertNil(store.report)
    }

    func testExpiredConfirmationAllowsFreshDecisionForSameSubject() async throws {
        let peer = Peer(), file = try directory().appending(path: "saved")
        let store = try LiveStore(file: file, transport: peer) { _ in throw CancellationError() }
        defer { store.suspend() }
        let expired = UUID(), fresh = UUID()
        func action(_ token: String) -> Data {
            Data("""
            {"route":"/runs","intent":"stopJob","subjectId":"job","parameters":{},"revision":"\(String(repeating: "a", count: 64))",
             "confirmation":{"token":"\(String(repeating: token, count: 43))","expiresAt":"2026-01-01T00:00:00Z"}}
            """.utf8)
        }
        let old = action("a"), new = action("b")
        peer.read = { request in
            switch request {
            case .action(expired, old):
                let url = URL(string: "https://app.example/api/native/action")!
                var post = URLRequest(url: url)
                post.httpMethod = "POST"
                let response = HTTPURLResponse(url: url, statusCode: 409, httpVersion: nil, headerFields: nil)!
                let body = Data(#"{"reason":"confirmation-expired","message":"Review again","recovery":"refresh"}"#.utf8)
                try LiveHTTP.validate(response, for: post, data: body)
                return body
            case .operation(expired): throw LiveError.missing
            case .action(fresh, new):
                return Data("""
                {"id":"\(fresh)","state":"done","result":{"code":0,"data":{}}}
                """.utf8)
            default: throw LiveError.invalid
            }
        }
        try store.apply(JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{}}"#.utf8)), source: .live)
        do {
            try await store.submit(id: expired, body: old, ticketKeyRevision: nil)
            XCTFail("accepted expired confirmation")
        } catch is LiveError {}
        await store.reconciliation?.value
        let saved = try LiveCache.read(file)
        XCTAssertEqual(saved.operations[expired]?.state, .failed)
        XCTAssertEqual(saved.operations[expired]?.reason, "confirmation-expired")
        try await store.submit(id: fresh, body: new, ticketKeyRevision: nil)
        XCTAssertEqual(store.operations[fresh]?.code, 0)
        XCTAssertEqual(peer.requests, [.action(expired, old), .action(fresh, new)])
    }

    func testJobsDeltaUpdatesHistoryBeforeTheCursorWithoutAnotherRead() async throws {
        let peer = Peer()
        let store = try LiveStore(file: directory().appending(path: "view"), transport: peer) { _ in throw CancellationError() }
        defer { store.suspend() }
        let old = #"{"id":"old","state":"running","createdAt":"2026-01-01T00:00:00.000Z"}"#
        let completed = #"{"id":"finished","state":"complete","createdAt":"2026-01-02T00:00:00.000Z"}"#
        let new = #"{"id":"new","state":"running","createdAt":"2026-01-03T00:00:00.000Z"}"#
        peer.read = { request in
            guard request == .history(nil) else { throw LiveError.invalid }
            return Data("[\(completed),\(old)]".utf8)
        }
        peer.stream = { [weak store] receive in
            let first = "{\"status\":{\"jobs\":[\(old),\(completed)]}}"
            try receive(JSONDecoder().decode(LiveFrame.self, from: Data(first.utf8)))
            await store?.reads?.value
            let waiting = old.replacingOccurrences(of: "running", with: "waiting")
            let change = "{\"delta\":true,\"status\":{\"jobs\":[\(waiting),\(new),\(completed)]}}"
            try receive(JSONDecoder().decode(LiveFrame.self, from: Data(change.utf8)))
            await store?.reads?.value
            store?.suspend()
        }
        store.select(.init(history: true))
        await store.subscription?.value
        XCTAssertEqual(store.runs.map(\.id), ["new", "finished", "old"])
        XCTAssertEqual(store.runs.map(\.state), ["running", "complete", "waiting"])
        XCTAssertEqual(peer.requests, [.events([]), .history(nil)])
    }

    private func reviewed(_ tickets: [String], origin: String? = nil) throws -> Screen {
        let route = origin == nil ? "/start/new" : "/queue"
        let source = origin.map { #""origin":"\#($0)","# } ?? ""
        let items = tickets.map { ticket in
            #"{"subjectId":"\#(ticket)","revision":"\#(String(repeating: "e", count: 64))","parameters":{\#(source)"ticket":"\#(ticket)","limits":"idle","model":"small","provider":"auto"}}"#
        }
        return try Screen.decode(Data("""
        {"version":1,"presentation":"native","route":"\(route)","requires":["start.v1","queue.v1"],"revision":"page",
         "numbering":"one","layout":"list","state":"ready","panel":{"text":"Start"},"sections":[],
         "form":{"id":"start","trigger":"submit","fields":[],"buttons":[{"intent":"apply","text":"Review"}]},
         "decision":{"title":"Start?","confirm":"Start","message":"Override idle","items":[\(items.joined(separator: ","))]}}
        """.utf8), route: route)
    }

    func testUnansweredOriginChainLeavesLaterTicketsUnsentAndRecoverable() async throws {
        let peer = Peer(), file = try directory().appending(path: "saved")
        let store = try LiveStore(file: file, transport: peer)
        defer { store.suspend() }
        try store.apply(JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"ticketKeyRevision":"one"}}"#.utf8)), source: .live)
        let page = try reviewed(["APP-8", "APP-9", "APP-10"], origin: "sessions")
        try store.enqueue(page)
        let ids = store.starts.map(\.id)
        var submitted = [UUID]()
        peer.read = { request in
            guard case .action(let id, let body) = request else { throw LiveError.invalid }
            if try JSONDecoder().decode(LiveValue.self, from: body)["confirmation"] == nil {
                return Data(#"{"confirmation":{"token":"fixture","expiresAt":"2027-01-01T00:00:00Z"}}"#.utf8)
            }
            submitted.append(id)
            let reason = id == ids[0] ? "dispatched" : "blocked-ticket-plan-required"
            return Data(#"{"id":"\#(id)","state":"done","result":{"code":\#(id == ids[0] ? 0 : 1),"data":{"reason":"\#(reason)"}}}"#.utf8)
        }
        await store.reconciliation?.value
        XCTAssertEqual(submitted, Array(ids.prefix(2)))
        let restored = try LiveStore(file: file, transport: peer)
        XCTAssertEqual(restored.starts.filter(\.retryable).map(\.subjectID), ["APP-10"])
    }

    func testLostPromptPausesTheBatchUntilExplicitRetry() async throws {
        let peer = Peer(), file = try directory().appending(path: "saved")
        let store = try LiveStore(file: file, transport: peer)
        defer { store.suspend() }
        try store.apply(JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"ticketKeyRevision":"one"}}"#.utf8)), source: .live)
        peer.read = { _ in throw LiveError.unavailable }
        try store.enqueue(reviewed(["APP-8", "APP-9"]))
        await store.reconciliation?.value
        XCTAssertEqual(peer.requests.count, 1, "A lost prompt must not dispatch the next ticket")
        let restored = try LiveStore(file: file, transport: peer)
        XCTAssertEqual(restored.starts.filter { $0.needsAttention && $0.retryable }.map(\.subjectID), ["APP-8", "APP-9"])
    }

    func testMixedBatchWaitsForTheFirstResultAndRetainsBothReceipts() async throws {
        let peer = Peer(), file = try directory().appending(path: "saved")
        let store = try LiveStore(file: file, transport: peer)
        defer { store.suspend() }
        try store.apply(JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"ticketKeyRevision":"one"}}"#.utf8)), source: .live)
        let page = try reviewed(["APP-8", "APP-9"])
        try store.enqueue(page)
        XCTAssertThrowsError(try store.enqueue(page))
        let first = try XCTUnwrap(store.starts.first?.id), second = try XCTUnwrap(store.starts.last?.id)
        var trace = [String]()
        peer.read = { request in
            switch request {
            case .action(let id, let body):
                let action = try JSONDecoder().decode(LiveValue.self, from: body)
                let key = id == first ? "APP-8" : "APP-9"
                XCTAssertEqual(action["parameters"]?["ticket"]?.text, key)
                XCTAssertEqual(action["parameters"]?["limits"]?.text, "idle")
                if action["confirmation"] == nil {
                    return Data(#"{"confirmation":{"token":"private","expiresAt":"2026-12-01T01:02:03Z"}}"#.utf8)
                }
                XCTAssertEqual(try LiveCache.read(file).operations[id]?.state, .pending)
                trace.append(key)
                if id == first { return Data(#"{"id":"\#(id)","state":"running"}"#.utf8) }
                return Data(#"{"id":"\#(id)","state":"done","result":{"code":0,"data":{"reason":"dispatched"}}}"#.utf8)
            case .operation(let id) where id == first:
                trace.append("refused")
                return Data(#"{"id":"\#(id)","state":"done","result":{"code":1,"data":{"reason":"refused"}}}"#.utf8)
            default: throw LiveError.invalid
            }
        }
        store.rememberStart(["model": "other"])
        store.leaveStart()
        await store.reconciliation?.value
        XCTAssertEqual(trace, ["APP-8", "refused", "APP-9"])
        let restored = try LiveStore(file: file, transport: peer)
        XCTAssertEqual(restored.starts.map(\.id), [first], "A successful start needs nothing more from the owner")
        XCTAssertEqual(restored.starts.map(\.reason), ["refused"])
        XCTAssertEqual(restored.operations[second]?.reason, "dispatched", "The banner still reads the result")
        XCTAssertFalse(try String(contentsOf: file, encoding: .utf8).contains("private"))
        try restored.dismissStart(first)
        XCTAssertTrue(restored.starts.isEmpty)
        defer { restored.suspend() }
        try restored.apply(JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"ticketKeyRevision":"one"}}"#.utf8)), source: .live)
        try restored.enqueue(reviewed(["APP-10"]))
        XCTAssertNil(try LiveCache.read(file).operations[second], "The next start clears earlier successes")
    }

    func testReopenedRequestChoicesNeverTransferPermissionToAnotherRequest() async throws {
        let peer = Peer(), file = try directory().appending(path: "requests")
        let failed = UUID(), uncertain = UUID(), choice = UUID(), pending = UUID()
        var cache = LiveCache()
        for (order, pair) in [(failed, LiveOperation.State.failed), (uncertain, .uncertain), (choice, .done), (pending, .running)].enumerated() {
            cache.operations[pair.0] = LiveOperation(id: pair.0, subjectID: "APP-" + String(order), ticketKeyRevision: "one",
                                                   state: pair.1, route: "/start/new", order: order)
        }
        try cache.save(file)
        let store = try LiveStore(file: file, transport: peer)
        defer { store.suspend() }
        try store.apply(JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"ticketKeyRevision":"one"}}"#.utf8)), source: .live)
        XCTAssertThrowsError(try store.retryStart(uncertain))
        XCTAssertThrowsError(try store.dismissStart(pending))
        try store.dismissStart(uncertain)
        try store.dismissStart(failed)

        let data = Data("""
        {"version":1,"presentation":"native","route":"/start/new","requires":["start.v1"],"revision":"updated",
         "numbering":"one","layout":"list","state":"ready","panel":{"text":"Start"},"sections":[],
         "form":{"id":"start","trigger":"submit","buttons":[],"fields":[]},
         "decision":{"title":"Review","message":"Run chain","confirm":"Start","items":[
         {"subjectId":"APP-8","revision":"\(String(repeating: "e", count: 64))","parameters":{"source":"\(choice)","ticket":"APP-8","choice":"all"}}]}}
        """.utf8)
        try store.enqueue(Screen.decode(data, route: "/start/new"))
        store.suspend()
        let reopened = try LiveStore(file: file, transport: peer)
        XCTAssertEqual(reopened.starts.map(\.subjectID), ["APP-3","APP-8"])
        XCTAssertTrue(peer.requests.isEmpty)
    }

    func testMissingStartRequiresExplicitRetryWithTheSameID() async throws {
        let peer = Peer(), file = try directory().appending(path: "saved")
        let store = try LiveStore(file: file, transport: peer)
        defer { store.suspend() }
        let snapshot = try JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"ticketKeyRevision":"one"}}"#.utf8))
        try store.apply(snapshot, source: .live)
        try store.enqueue(reviewed(["APP-1"]))
        let original = try XCTUnwrap(store.starts.first?.id)
        XCTAssertThrowsError(try store.dismissStart(original))
        var sent = [UUID]()
        peer.read = { request in
            if case .operation(original) = request { throw LiveError.missing }
            guard case .action(let id, let body) = request else { throw LiveError.invalid }
            if try JSONDecoder().decode(LiveValue.self, from: body)["confirmation"] == nil {
                return Data(#"{"confirmation":{"token":"private","expiresAt":"2026-12-01T01:02:03Z"}}"#.utf8)
            }
            sent.append(id)
            if sent.count == 1 { throw LiveError.unavailable }
            return Data(#"{"id":"\#(id)","state":"done","result":{"code":0,"data":{"reason":"dispatched"}}}"#.utf8)
        }
        await store.reconciliation?.value
        let restored = try LiveStore(file: file, transport: peer)
        defer { restored.suspend() }
        try restored.apply(snapshot, source: .live)
        await restored.reconciliation?.value
        XCTAssertEqual(sent, [original])
        try restored.retryStart(original)
        await restored.reconciliation?.value
        XCTAssertEqual(sent, [original, original])
        XCTAssertEqual(restored.operations[original]?.reason, "dispatched")
    }


    func testLostResponseReconcilesOnlyByIDAcrossRelaunchAndRenumbering() async throws {
        let peer = Peer(), file = try directory().appending(path: "saved")
        let first = try LiveStore(file: file, transport: peer)
        let id = UUID(), body = Data(#"{"subjectId":"ticket-id","confirmation":{"token":"private"}}"#.utf8)
        let snapshot = try JSONDecoder().decode(LiveFrame.self, from: Data(#"{"status":{"ticketKeyRevision":"one"}}"#.utf8))
        do {
            try await first.submit(id: id, body: body, ticketKeyRevision: nil)
            XCTFail("offline send")
        } catch LiveError.readOnly {}
        try first.apply(snapshot, source: .live)
        peer.read = { request in
            guard request == .action(id, body), try LiveCache.read(file).operations[id]?.state == .pending
            else { throw LiveError.invalid }
            first.suspend()
            throw LiveError.unavailable
        }
        do {
            try await first.submit(id: id, body: body, ticketKeyRevision: "one")
            XCTFail("expected lost acknowledgement")
        } catch LiveError.unavailable {}
        XCTAssertFalse(try String(contentsOf: file, encoding: .utf8).contains("private"))
        let restored = try LiveStore(file: file, transport: peer) { _ in throw CancellationError() }
        defer { restored.suspend() }
        peer.read = { _ in throw LiveError.missing }
        try restored.apply(snapshot, source: .live)
        await restored.reconciliation?.value
        XCTAssertEqual(restored.operations[id]?.state, .uncertain)
        peer.read = { _ in Data("""
            {"id":"\(id)","state":"done","result":{"code":0,"data":{"jobId":"success"}}}
            """.utf8) }
        let changed = #"{"delta":true,"status":{"ticketKeyRevision":"two"}}"#
        try restored.apply(JSONDecoder().decode(LiveFrame.self, from: Data(changed.utf8)), source: .live)
        await restored.reconciliation?.value
        XCTAssertEqual(try LiveCache.read(file).operations[id]?.jobID, "success")
        XCTAssertEqual(peer.requests, [.action(id, body), .operation(id), .operation(id)])
    }
}

@MainActor
private final class Peer: LiveTransport {
    var requests: [LiveRequest] = []
    var read: ((LiveRequest) throws -> Data)?
    var stream: ((@MainActor @Sendable (LiveFrame) throws -> Void) async throws -> Void)?

    func send(_ request: LiveRequest) async throws -> Data {
        requests.append(request)
        guard let read else { throw LiveError.invalid }
        return try read(request)
    }

    func events(_ sections: Set<LiveSection>, receive: @MainActor @Sendable (LiveFrame) throws -> Void) async throws {
        requests.append(.events(sections))
        guard let stream else { throw LiveError.unavailable }
        try await stream(receive)
    }
}

extension LiveStoreTests {
    func testStopReviewKeepsOneRequestIDAndSavesOnlyTheConfirmedReceipt() async throws {
        let peer = Peer(), file = try directory().appending(path: "saved")
        let store = try LiveStore(file: file, transport: peer)
        defer { store.suspend() }
        let command = try JSONDecoder().decode(Screen.Command.self, from: Data("""
        {"intent":"stopJob","text":"Stop run","verb":"submit","confirmation":"required","available":true,
         "subjectId":"run","destructive":true,"result":{"kind":"operation"},"revision":"\(String(repeating: "a", count: 64))"}
        """.utf8))
        let token = String(repeating: "b", count: 43)
        var reviewed: UUID?
        peer.read = { request in
            guard case .action(let id, let body) = request else { throw LiveError.invalid }
            let payload = try JSONDecoder().decode(LiveValue.self, from: body)
            XCTAssertEqual(payload["subjectId"]?.text, "run")
            XCTAssertEqual(payload["revision"]?.text, command.revision)
            if let reviewed {
                XCTAssertEqual(reviewed, id)
                XCTAssertEqual(payload["confirmation"]?["token"]?.text, token)
                XCTAssertEqual(try LiveCache.read(file).operations[id]?.state, .pending)
                return Data(#"{"id":"\#(id)","state":"done","result":{"code":0}}"#.utf8)
            }
            XCTAssertNil(payload["confirmation"])
            reviewed = id
            return Data("""
            {"title":"Stop run?","consequence":"Run ends.","confirmation":{"token":"\(token)","expiresAt":"2026-01-01T00:00:00Z"}}
            """.utf8)
        }
        store.dashboardConnection(true)
        let stop = try await store.reviewAction(command, route: "/runs")
        XCTAssertEqual(stop.consequence, "Run ends.")
        XCTAssertTrue(store.operations.isEmpty)
        store.dashboardConnection(false)
        do {
            try await store.confirmAction(stop)
            XCTFail("A stale dashboard cannot submit")
        } catch LiveError.readOnly {}
        store.dashboardConnection(true)
        try await store.confirmAction(stop)
        let id = try XCTUnwrap(reviewed)
        XCTAssertEqual(try LiveCache.read(file).operations[id]?.state, .done)
        XCTAssertEqual(peer.requests.count, 2)
    }
}

extension LiveStoreTests {
    func testReturningToRepairRefreshesStatusWithoutReplacingUnsentChoices() async throws {
        let peer = Peer(), draft = SettingsDraft(transport: peer)
        var result = "Following 10"
        peer.read = { request in
            guard case .screen = request else { throw LiveError.invalid }
            return Data("""
            {"version":1,"presentation":"native","route":"/settings","requires":["settings.v1"],
             "base":"\(String(repeating: "a", count: 64))","changes":0,"tabs":[
             {"id":"repair","text":"Repair","paths":["/settings/repair"],"groups":[
              {"id":"app","text":"App","fields":[{"id":"choices","text":"Workflows","control":"chips","value":"ci,build",
               "options":[{"value":"ci","text":"CI"},{"value":"build","text":"Build"}]}],"menu":[],"actions":[]},
              {"id":"app.ci","text":"CI","detail":"\(result)","fields":[],"menu":[],"actions":[]}]}]}
            """.utf8)
        }
        await draft.open("/settings/repair")
        XCTAssertEqual(draft.values["choices"], "ci,build")
        draft.update(["choices": "ci"])
        result = "Passed 10"
        await draft.open("/settings/repair")
        XCTAssertEqual(draft.page?.tabs.first?.groups.last?.detail, "Passed 10")
        XCTAssertEqual(draft.values["choices"], "ci")
        XCTAssertEqual(draft.changes, 1)
    }

    func testSettingsKeepUnsentChangesAcrossRemovedFieldsAndSaveFailure() async throws {
        let peer = Peer(), store = try LiveStore(file: directory().appending(path: "state"), transport: peer)
        let draft = store.settings
        let field = #"{"id":"future","text":"Future option","control":"text","value":"old"}"#
        func page(_ fields: String) -> Data {
            Data("""
            {"version":1,"presentation":"native","route":"/settings","requires":["settings.v1"],
             "base":"\(String(repeating: "a", count: 64))","changes":0,
             "tabs":[{"id":"one","text":"One","groups":[{"id":"new","text":"New","fields":[\(fields)],"menu":[],"actions":[]}]},
                     {"id":"two","text":"Two","groups":[]}]}
            """.utf8)
        }
        peer.read = { _ in page(field) }
        await draft.perform()
        XCTAssertEqual(draft.values["future"], "old")
        draft.update(["future":"edited"])
        draft.tab = "two"
        peer.read = { _ in page("") }
        await draft.perform()
        XCTAssertNotNil(draft.message)
        XCTAssertEqual(draft.changes, 1)
        peer.read = { request in
            guard case .saveSettings(let body) = request else { XCTFail("Expected a save"); throw LiveError.invalid }
            XCTAssertTrue(String(decoding: body, as: UTF8.self).contains("edited"))
            throw LiveError.unavailable
        }
        await draft.perform(.save)
        draft.tab = "one"
        XCTAssertEqual(store.settings.values["future"], "edited")
        XCTAssertNotNil(draft.message)
        store.logout()
        XCTAssertTrue(draft.values.isEmpty)
    }
}

extension LiveStoreTests {
    func testDisclosureIsNotRestoredByListReadsAndEndsOnLogout() async throws {
        let peer = Peer(), store = try LiveStore(file: directory().appending(path: "state"), transport: peer)
        let access = store.tokens
        peer.read = { request in
            switch request {
            case .tokens(.list, nil, nil, nil):
                return Data(#"{"tokens":[],"create":{"intent":"create","text":"Create"},"fields":[{"id":"name","control":"text","text":"Name","required":true}],"permissions":[]}"#.utf8)
            case .tokens(.create, nil, nil, let body):
                let value = try JSONSerialization.jsonObject(with: XCTUnwrap(body)) as? [String: Any]
                XCTAssertEqual(value?["permissions"] as? [String], [])
                return Data(#"{"secret":"synthetic-only"}"#.utf8)
            default: throw LiveError.invalid
            }
        }
        await access.perform(.list)
        await access.perform(.create, values: ["name":"fixture"])
        XCTAssertEqual(access.disclosure, "synthetic-only")
        XCTAssertTrue(store.settings.values.isEmpty)
        access.clearDisclosure()
        await access.perform(.list)
        XCTAssertNil(access.disclosure)
        await access.perform(.create, values: ["name":"second"])
        XCTAssertNotNil(access.disclosure)
        store.logout()
        XCTAssertNil(access.disclosure)
        XCTAssertNil(access.catalog)
    }
}

extension LiveStoreTests {
    func testLogReopensWithLastAcceptedKind() async throws {
        let peer = Peer(), store = try LiveStore(file: directory().appending(path: "saved"), transport: peer)
        let entry = try JSONDecoder().decode(Screen.Entry.self, from: Data(#"{"route":"/activity","text":"Log"}"#.utf8))
        peer.read = { request in
            guard case .screen(let body) = request,
                  let fields = try JSONSerialization.jsonObject(with: body) as? [String: Any],
                  let input = fields["input"] as? [String: String] else { throw LiveError.invalid }
            let kind = input["kind"] ?? "all"
            return Data("""
            {"route":"/activity","version":1,"presentation":"native","requires":["controls"],"revision":"log",
             "state":"ready","panel":{"text":"Log"},"layout":"list","sections":[],
             "form":{"id":"journal","trigger":"submit","buttons":[],"fields":[{"id":"kind","control":"segment",
             "text":"Kind","options":[{"value":"all","text":"All"},{"value":"cleanup","text":"Cleanup"}],"value":"\(kind)"}]}}
            """.utf8)
        }
        _ = try await store.screen(entry, input: ["kind": "cleanup"])
        let reopened = try await store.screen(entry, input: [:])
        XCTAssertEqual(reopened.form?.initial["kind"], "cleanup")
    }
}

extension LiveStoreTests {
    func testProjectIconAddressKeepsAnyTrackerIDInOnePathComponent() throws {
        let origin = try XCTUnwrap(URL(string: "https://app.example"))
        let cookie = try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields:
            ["Set-Cookie": "factory_session=fixture; HttpOnly; Secure; Path=/"], for: origin).first)
        let transport = SessionTransport(dashboard: Dashboard(origin: origin))
        for (id, path) in [("a-1", "a-1"), ("p/1", "p%2F1"), ("50% done?", "50%25%20done%3F")] {
            let request = try LiveRequest.projectIcon(id).request(using: transport, cookie: cookie)
            XCTAssertEqual(request.url?.absoluteString, "https://app.example/api/projects/\(path)/icon")
        }
    }
}
