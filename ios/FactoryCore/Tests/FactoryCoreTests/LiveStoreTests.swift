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
