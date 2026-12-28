import Combine
import Foundation

/// One instance per installed session. A selection owns the stream and its lazy reads.
/// Operation receipts belong to the session, independent of navigation.
@MainActor
public final class LiveStore: ObservableObject {
    public enum Connection { case stale, polling, live, signedOut }
    public struct Selection: Equatable, Sendable {
        public var sections: Set<LiveSection>
        public var history: Bool
        public var report: String?

        public init(sections: Set<LiveSection> = [], history: Bool = false, report: String? = nil) {
            self.sections = sections
            self.history = history
            self.report = report
        }
    }

    @Published public private(set) var connection = Connection.stale
    @Published public private(set) var state = LiveState()
    @Published public private(set) var report: LiveValue?
    @Published public private(set) var readFailed = false
    @Published private var history = RunHistory()
    @Published private var cache: LiveCache
    public var runs: [LiveRun] { history.rows }
    public var lastKnownRuns: [String: String] { cache.runs }
    public var operations: [UUID: LiveOperation] { cache.operations }
    public var canWrite: Bool { connection == .live || connection == .polling }
    public var lastKnownStatus: String? {
        guard let count = cache.waiting else { return nil }
        return "Last known status · Read only\n" + (count == 1 ? "1 run waiting" : "\(count) runs waiting")
    }

    private let file: URL
    private let transport: any LiveTransport
    private var selection = Selection()
    private var generation = 0
    private var selectionVersion = 0
    private let wait: @MainActor (Duration) async throws -> Void
    private(set) var subscription: Task<Void, Never>?
    private(set) var reads: Task<Void, Never>?
    private(set) var reconciliation: Task<Void, Never>?
    private var dirtyHistory = false, dirtyReport = false
    private var recheck = false

    public convenience init(dashboard: Dashboard, cookie: HTTPCookie, directory: URL) throws {
        guard dashboard.isSession(cookie), !cookie.value.isEmpty, (cookie.expiresDate ?? .distantFuture) > Date()
            else { throw LiveError.revoked }
        try self.init(file: LiveCache.file(directory, dashboard: dashboard, cookie: cookie),
                      transport: LiveHTTP(transport: SessionTransport(dashboard: dashboard), cookie: cookie))
    }

    init(file: URL, transport: any LiveTransport,
         wait: @escaping @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) throws {
        self.wait = wait
        self.file = file
        self.transport = transport
        cache = try LiveCache.read(file)
    }

    deinit {
        subscription?.cancel()
        reads?.cancel()
        reconciliation?.cancel()
    }

    // During migration WebKit already owns the stream. Share its signed-in projection without
    // fetching another copy of the dashboard or persisting a page, report or settings.
    public func rememberWaiting(_ count: Int) {
        guard connection != .signedOut, count >= 0, cache.waiting != count else { return }
        cache.waiting = count
        try? cache.save(file)
    }

    public func screen(_ entry: Screen.Entry, input: [String: String]) async throws -> Screen {
        guard entry.valid, connection != .signedOut else { throw LiveError.invalid }
        let body = try JSONSerialization.data(withJSONObject: [
            "route": entry.route, "versions": [1], "capabilities": Screen.capabilities, "input": input,
        ] as [String: Any])
        let data = try await transport.send(.screen(body))
        try Task.checkCancellation()
        guard connection != .signedOut else { throw LiveError.revoked }
        // A legacy or incompatible projection returns to the mounted dashboard.
        guard let page = try? Screen.decode(data, route: entry.route) else { throw LiveError.missing }
        return page
    }

    private func cancelReads() {
        selectionVersion += 1
        reads?.cancel()
        reads = nil
        dirtyHistory = false
        dirtyReport = false
        readFailed = false
    }

    public func suspend() {
        generation += 1
        subscription?.cancel()
        subscription = nil
        cancelReads()
        reconciliation?.cancel()
        reconciliation = nil
        if connection != .signedOut { connection = .stale }
    }

    public func logout() {
        suspend()
        connection = .signedOut
        cache = LiveCache()
        state = LiveState()
        report = nil
        history = RunHistory()
        selection = Selection()
        try? FileManager.default.removeItem(at: file)
    }

    public func select(_ next: Selection) {
        guard connection != .signedOut, next != selection || subscription == nil else { return }
        let keepStream = connection == .live && selection.sections == next.sections
        if selection.report != next.report { report = nil }
        selection = next
        if keepStream {
            cancelReads()
            dirtyHistory = next.history
            dirtyReport = next.report != nil
            readSelection()
        } else { foreground() }
    }

    /// Foreground and explicit Retry replace even a hung attempt on an old network route.
    public func foreground() {
        guard connection != .signedOut else { return }
        suspend()
        let token = generation, sections = selection.sections, wait = wait
        subscription = Task { [weak self, transport] in
            var delay = 1
            while !Task.isCancelled {
                do {
                    try await transport.events(sections) { [weak self] frame in
                        guard let self, self.generation == token else { throw CancellationError() }
                        try self.apply(frame, source: .live)
                    }
                } catch LiveError.revoked {
                    if self?.generation == token { self?.logout() }
                    return
                } catch { /* A new connection must start from a snapshot. */ }
                guard self?.generation == token, !Task.isCancelled else { return }
                if self?.connection == .live { delay = 1 }
                self?.connection = .stale
                do {
                    let data = try await transport.send(.snapshot(sections))
                    let frame = try JSONDecoder().decode(LiveFrame.self, from: data)
                    guard self?.generation == token else { return }
                    guard frame.delta != true else { throw LiveError.invalid }
                    try self?.apply(frame, source: .polling)
                } catch LiveError.revoked {
                    if self?.generation == token { self?.logout() }
                    return
                } catch { /* Remain read-only until a complete read succeeds. */ }
                do { try await wait(.seconds(delay)) } catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }

    func apply(_ frame: LiveFrame, source: Connection) throws {
        guard connection != .signedOut else { return }
        let previous = state.ticketKeyRevision
        try state.apply(frame)
        if connection != source { connection = source }
        if selection.history { history.mergeLive(frame.status["jobs"]) }
        if case .array(let jobs) = frame.status["jobs"] {
            var next = cache
            next.update(jobs)
            if next.runs != cache.runs || next.waiting != cache.waiting {
                cache = next
                try? cache.save(file)
            }
        }
        let snapshot = frame.delta != true
        if snapshot || previous != state.ticketKeyRevision { reconcile() }
        if selection.history && (snapshot || frame.status["recent"] != nil) { dirtyHistory = true }
        if selection.report != nil && (snapshot || frame.status["jobs"] != nil) { dirtyReport = true }
        readSelection()
    }

    // One in-flight read and one dirty bit per resource, even under a burst of updates.
    private func readSelection() {
        guard reads == nil, dirtyHistory || dirtyReport else { return }
        let token = selectionVersion
        reads = Task { [weak self] in
            guard let self else { return }
            defer { if selectionVersion == token { reads = nil } }
            while selectionVersion == token && (dirtyHistory || dirtyReport) {
                readFailed = false
                if dirtyHistory {
                    dirtyHistory = false
                    do {
                        let data = try await transport.send(.history(history.cursor))
                        guard selectionVersion == token else { return }
                        try history.merge(data)
                        // The stream can have advanced while this history page was in flight.
                        history.mergeLive(state.status["jobs"])
                    } catch { failedRead(error, token) }
                }
                if selectionVersion == token, dirtyReport, let id = selection.report {
                    dirtyReport = false
                    do {
                        let data = try await transport.send(.report(id))
                        guard selectionVersion == token else { return }
                        if dirtyReport { continue }
                        let detail = try JSONDecoder().decode(LiveValue.self, from: data)
                        guard detail["job"]?["id"]?.text == id else { throw LiveError.invalid }
                        report = detail
                    } catch { failedRead(error, token) }
                }
            }
        }
    }

    private func failedRead(_ error: Error, _ token: Int) {
        guard selectionVersion == token else { return }
        if case LiveError.revoked = error { logout() }
        else { readFailed = true }
    }

    /// Send an already confirmed native action once. Persist its ID before crossing the network.
    public func submit(id: UUID, body: Data, ticketKeyRevision: String?) async throws {
        guard canWrite, ticketKeyRevision == state.ticketKeyRevision else { throw LiveError.readOnly }
        let action = try JSONDecoder().decode(LiveValue.self, from: body)
        guard let subject = action["subjectId"]?.text, action["confirmation"]?["token"]?.text != nil,
              operations[id] == nil, !operations.values.contains(where: { !$0.settled && $0.subjectID == subject })
            else { throw LiveError.invalid }
        var next = cache
        next.operations[id] = LiveOperation(id: id, subjectID: subject, ticketKeyRevision: ticketKeyRevision)
        try next.save(file)
        cache = next
        defer { if canWrite { reconcile() } }
        do {
            let receipt = try await transport.send(.action(id, body))
            try record(receipt, id)
        } catch LiveError.rejected(let reason) {
            if operations[id] != nil {
                cache.operations[id]?.reject(reason)
                try cache.save(file)
            }
            throw LiveError.rejected(reason)
        } catch {
            if case LiveError.revoked = error { logout() }
            throw error
        }
    }

    private func record(_ data: Data, _ id: UUID) throws {
        guard var operation = operations[id], !operation.settled else { return }
        try operation.accept(data)
        cache.operations[id] = operation
        try cache.save(file)
    }

    public func reconcile() {
        // An authenticated legacy page can also resume saved receipts without starting a second stream.
        guard connection != .signedOut, operations.values.contains(where: { !$0.settled }) else { return }
        recheck = true
        guard reconciliation == nil else { return }
        let token = generation
        reconciliation = Task { [weak self] in
            defer { if self?.generation == token { self?.reconciliation = nil } }
            var delay = 1
            while !Task.isCancelled, let self, self.generation == token {
                self.recheck = false
                var retry = false
                for operation in self.operations.values where !operation.settled {
                    do {
                        let data = try await self.transport.send(.operation(operation.id))
                        guard self.generation == token else { return }
                        try self.record(data, operation.id)
                    } catch {
                        guard self.generation == token else { return }
                        if case LiveError.revoked = error { self.logout(); return }
                        if case LiveError.missing = error {
                            self.cache.operations[operation.id]?.missing()
                            try? self.cache.save(self.file)
                        } else { retry = true }
                    }
                }
                if self.recheck { continue }
                guard retry || self.operations.values.contains(where: { $0.state == .running || $0.state == .pending })
                    else { return }
                do { try await self.wait(.seconds(delay)) } catch { return }
                delay = min(30, delay * 2)
            }
        }
    }
}
