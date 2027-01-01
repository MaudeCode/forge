import Combine
import Foundation

/// One instance per installed session. A selection owns the stream and its lazy reads.
/// Operation receipts belong to the session, independent of navigation.
@MainActor
public final class LiveStore: ObservableObject {
    public enum Connection { case stale, polling, live, offline, signedOut }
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
    public private(set) var recovery = 0
    @Published public private(set) var report: LiveValue?
    @Published public private(set) var readFailed = false
    @Published private var history = RunHistory()
    @Published private var cache: LiveCache
    @Published public var submittedStart: UUID?
    public var runs: [LiveRun] { history.rows }
    public private(set) var jobsByID = [String: LiveValue]()
    public var lastKnownRuns: [String: String] { cache.runs }
    public var operations: [UUID: LiveOperation] { cache.operations }
    public func receipt(_ id: UUID) -> AnyPublisher<LiveOperation, Never> {
        $cache.compactMap { $0.operations[id] }.removeDuplicates().eraseToAnyPublisher()
    }
    public var canWrite: Bool { connection == .live || connection == .polling }
    public var lastKnownStatus: String? {
        var rows = [String]()
        if let count = cache.waiting { rows.append(count == 1 ? "1 run waiting" : "\(count) runs waiting") }
        if let keys = cache.queueKeys, !keys.isEmpty { rows.append("Up next · " + keys.joined(separator: ", ")) }
        return rows.isEmpty ? nil : (["Last known status · Read only"] + rows).joined(separator: "\n")
    }

    // Full projections stay in this session's memory. They are for display
    // while a new read is pending, never a response to a command or review.
    private var previews = [(route: String, input: [String: String], page: Screen)]()

    private let tabCache: LiveTabCache?
    private var restored = [String: LiveTabCache.Preview]()

    public func restoreTabPreviews() async {
        guard let tabCache, connection != .signedOut else { return }
        let pages = await tabCache.load()
        guard connection != .signedOut, !Task.isCancelled else { return }
        restored = pages
    }

    public func preview(_ route: String, input: [String: String]) -> Screen? {
        guard connection != .signedOut else { return nil }
        if let hit = previews.last(where: { $0.route == route && $0.input == input }) { return hit.page }
        guard let address = LiveTabCache.address(route, input),
              let saved = restored[LiveTabCache.slot(route, address)], address == saved.address else { return nil }
        return saved.page
    }

    public func summary(for subject: String) -> Screen.Row? {
        for snapshot in previews.reversed() where snapshot.page.layout == "list" {
            for section in snapshot.page.sections {
                if let row = section.visibleRows.first(where: { $0.key == subject || $0.id == subject }) { return row }
            }
        }
        return nil
    }

    private func remember(_ page: Screen, input: [String: String]) {
        guard ["/", "/queue", "/runs", "/ticket", "/runs/:id", "/sources", "/controls", "/activity"].contains(page.route),
              page.decision == nil, page.cleanup == nil, input["review"] == nil,
              page.form == nil || ["options", "ticket", "triage", "appearance", "journal"].contains(page.form?.id ?? ""),
              page.layout != "detail" || page.head?.id == input["id"] else { return }
        previews.removeAll { $0.route == page.route && $0.input == input }
        guard page.state != "error" else { return }
        if previews.count >= 10 { previews.removeFirst() }
        previews.append((page.route, input, page))
        if let address = LiveTabCache.address(page.route, input) {
            restored[LiveTabCache.slot(page.route, address)] = nil
            // Save the configured order. The latest local override (including
            // a reset) is applied when the preview is displayed.
            tabCache?.save(page, address: address, epicKeys: epicKeys(in: page),
                           projectOrder: page.route == "/queue" ? state.projectOrder.compactMap { state.projectNames[$0] } : [])
        }
        guard page.route == "/queue", (input["address"] ?? "").isEmpty, (input["offset"] ?? "0") == "0",
              let next = page.sections.first(where: { $0.id == "next" }) else { return }
        let keys = next.rows.prefix(6).compactMap(\.key).filter { Screen.Link.ticketPath($0) != nil }
        guard keys != cache.queueKeys else { return }
        cache.queueKeys = keys
        try? cache.save(file)
    }

    private let file: URL
    public let tokens: TokenAccess
    public let settings: SettingsDraft
    private let transport: any LiveTransport
    private var selection = Selection()
    private var generation = 0
    private var selectionVersion = 0
    private let wait: @MainActor (Duration) async throws -> Void
    private var draftWrite: Task<Void, Never>?
    private(set) var subscription: Task<Void, Never>?
    private(set) var reads: Task<Void, Never>?
    private(set) var reconciliation: Task<Void, Never>?
    private var dirtyHistory = false, dirtyReport = false
    private var recheck = false
    private var leaveAfterDelivery = false
    @Published private var preparing: UUID?
    @Published private var authorized = Set<UUID>()

    public convenience init(dashboard: Dashboard, cookie: HTTPCookie, directory: URL) throws {
        guard dashboard.isSession(cookie), !cookie.value.isEmpty, (cookie.expiresDate ?? .distantFuture) > Date()
            else { throw LiveError.revoked }
        let file = LiveCache.file(directory, dashboard: dashboard, cookie: cookie)
        try self.init(file: file, transport: LiveHTTP(transport: SessionTransport(dashboard: dashboard), cookie: cookie),
                      tabCache: LiveTabCache(file: file, cookie: cookie))
    }

    init(file: URL, transport: any LiveTransport, tabCache: LiveTabCache? = nil,
         wait: @escaping @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) throws {
        self.wait = wait
        self.tabCache = tabCache
        self.file = file
        tokens = TokenAccess(transport: transport)
        settings = SettingsDraft(transport: transport)
        settings.localCache = tabCache
        self.transport = transport
        cache = try LiveCache.read(file)
        // Provider and model are preferences. Bypassing limits is a choice
        // for the current session only, including upgrades from older builds.
        cache.startDraft?["limits"] = nil
        if cache.sectionFolds == nil { cache.sectionFolds = cache.epicFolds }
        cache.epicFolds = nil
        settings.sessionExpired = { [weak self] in self?.logout() }
        tokens.sessionExpired = { [weak self] in self?.logout() }
    }

    deinit {
        subscription?.cancel()
        reads?.cancel()
        reconciliation?.cancel()
    }

    // During migration WebKit already owns the stream. Share its signed-in projection without
    // fetching another copy of the dashboard or persisting a page, report or settings.
    public func dashboardConnection(_ connected: Bool) {
        guard subscription == nil, connection != .signedOut else { return }
        connection = connected ? .polling : .stale
    }

    @Published public private(set) var tabCounts = [String: Int]()

    public func updateCounts(_ counts: [String: Int]) {
        if counts != tabCounts { tabCounts = counts }
    }

    // The store belongs to the installed session. Never use an address
    // from a different account, or restore a transient panel as a list.
    public func rememberList(_ url: URL, dashboard: Dashboard) {
        guard connection != .signedOut, ["/queue", "/runs", "/cleanup", "/sources"].contains(url.path),
              let path = dashboard.returnPath(url), path.utf16.count <= 4096,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              !(parts.queryItems ?? []).contains(where: { ["ticket", "epic", "open"].contains($0.name) }),
              cache.tabAddresses?[url.path] != path else { return }
        var next = cache
        let picked = (parts.queryItems ?? []).filter { $0.name == "projects" }.compactMap(\.value)
        if !picked.isEmpty {
            var seen = Set<String>()
            next.recentProjects = Array((picked + (next.recentProjects ?? [])).filter { seen.insert($0).inserted }.prefix(100))
        }
        next.tabAddresses = (next.tabAddresses ?? [:]).merging([url.path: path]) { _, current in current }
        guard (try? next.save(file)) != nil else { return }
        cache = next
    }

    public func rememberStack(_ paths: [String], dashboard: Dashboard) {
        guard connection != .signedOut, !paths.isEmpty, paths.count <= 16,
              paths.allSatisfy({ path in
                  guard path.utf16.count <= 4096, let url = dashboard.localPage(path) else { return false }
                  return dashboard.keepsPage(url)
              }) else { return }
        tabCache?.writeLocal(paths, name: "navigation")
    }

    public func restoredStack(endingAt path: String, dashboard: Dashboard) -> [String]? {
        guard connection != .signedOut, let paths = tabCache?.readLocal([String].self, name: "navigation"),
              (2...16).contains(paths.count), paths.last == path,
              paths.allSatisfy({ dashboard.localPage($0).map(dashboard.keepsPage) == true }) else { return nil }
        return paths
    }

    public func tabAddress(_ route: String, dashboard: Dashboard) -> String {
        guard let address = cache.tabAddresses?[route], dashboard.localPage(address)?.path == route else { return route }
        return address
    }

    // This is a display preference, independent of Forge's scheduling order.
    // Keep IDs on disk so renaming a project does not reset the arrangement.
    private var epicIDs: [String] {
        let preferred = (cache.epicProjectOrder ?? []).filter { state.projectNames[$0] != nil }
        let known = Set(preferred)
        return preferred + state.projectOrder.filter { !known.contains($0) }
    }

    public var epicProjectOrder: [String] {
        // A drag may be newer than the last saved screen. Apply its IDs
        // before the first live frame, leaving other groups in snapshot order.
        if state.config == nil, let saved = restored["/queue-epics"], let order = cache.epicProjectOrder {
            return order.compactMap { id in
                saved.page.sections.first { saved.epicKeys[$0.id] == "project:" + id }?.epicProject
            }
        }
        return epicIDs.compactMap { state.projectNames[$0] }
    }
    public var hasEpicOrder: Bool { cache.epicProjectOrder != nil }

    // The server labels groups by name. Store choices by tracker ID so
    // renaming a project or reusing its old name cannot transfer a fold.
    private func epicKeys(in page: Screen) -> [String: String] {
        guard page.route == "/queue" else { return [:] }
        if page.savedAt != nil { return restored.values.first { $0.page.savedAt == page.savedAt && $0.page.route == page.route }?.epicKeys ?? [:] }
        var keys = [String: String]()
        for section in page.sections where section.role == "group" {
            if section.isEpicTail || !page.groupsByProject {
                keys[section.id] = section.id
            } else if let name = section.epicProject,
                      let id = state.projectNames.first(where: { $0.value == name })?.key {
                keys[section.id] = "project:" + id
            }
        }
        return keys
    }

    public func sectionFolds(in page: Screen) -> [String: Bool] {
        guard let folds = cache.sectionFolds else { return [:] }
        let projects = epicKeys(in: page)
        var result = projects.compactMapValues { folds[$0] }
        for section in page.sections where section.role != "group" {
            result[section.id] = folds[page.route + ":" + section.id]
        }
        return result
    }

    public func folded(_ key: String) -> Bool? { cache.sectionFolds?[key] }

    public func rememberFold(_ key: String, folded: Bool) throws {
        guard connection != .signedOut else { throw LiveError.revoked }
        guard cache.sectionFolds?[key] != folded else { return }
        var next = cache
        next.sectionFolds = (next.sectionFolds ?? [:]).merging([key: folded]) { _, value in value }
        try next.save(file)
        cache = next
    }

    public func rememberFold(_ section: String, folded: Bool, in page: Screen) throws {
        if section.hasPrefix("group-") {
            guard let key = epicKeys(in: page)[section] else { return }
            try rememberFold(key, folded: folded)
        } else {
            try rememberFold(page.route + ":" + section, folded: folded)
        }
    }

    public func arrangeEpicProjects(_ visible: [String]?) throws {
        guard connection != .signedOut else { throw LiveError.revoked }
        var next = cache
        if let visible {
            let names = Set(visible)
            let ids = epicIDs
            let selected = ids.filter { names.contains(state.projectNames[$0] ?? "") }
            guard selected.count == visible.count, names.count == visible.count,
                  Set(selected.compactMap { state.projectNames[$0] }) == names else { throw LiveError.invalid }
            let byName = Dictionary(uniqueKeysWithValues: selected.compactMap { id in
                state.projectNames[id].map { ($0, id) }
            })
            var replacements = visible.compactMap { byName[$0] }.makeIterator()
            let slots = Set(selected)
            next.epicProjectOrder = ids.map { slots.contains($0) ? replacements.next() ?? $0 : $0 }
        } else { next.epicProjectOrder = nil }
        try next.save(file)
        cache = next
    }

    public func rememberWaiting(_ count: Int) {
        guard connection != .signedOut, count >= 0, cache.waiting != count else { return }
        cache.waiting = count
        try? cache.save(file)
    }

    @Published private var drivers = [String: String]()
    private var journalKind: String?
    public private(set) var dismissedIssues = Set<String>()

    public func requestInput(overview: Bool) -> [String: String] {
        let requests = starts
        var input = [
            "receipts": requests.map { $0.id.uuidString.lowercased() }.joined(separator: ","),
            "pending": requests.filter { !$0.dismissible || $0.state == .uncertain }.map(\.subjectID).joined(separator: ","),
        ]
        if overview {
            input["dismissed"] = dismissedIssues.sorted().suffix(100).joined(separator: ",")
            input["failures"] = requests.filter(\.needsAttention).map { $0.id.uuidString.lowercased() }.joined(separator: ",")
            input["queued"] = requests.filter { !$0.dismissible }.map { $0.id.uuidString.lowercased() }.joined(separator: ",")
        }
        return input
    }

    public func dismissIssue(_ id: String) { dismissedIssues.insert(id) }

    // Prepare at most one read per root, independently. A slow Queue must
    // neither delay Sources nor give a different filter its actions.
    private typealias TabRequest = (entry: Screen.Entry, input: [String: String], ready: @MainActor (Screen) -> Void)
    private var afterConnect = [String: TabRequest]()
    private(set) var preparingTabs = [String: Task<Void, Never>]()
    private var preparedTabs = [String: (page: Screen, stamp: LiveStamp, started: ContinuousClock.Instant)]()

    public func prepareTab(_ entry: Screen.Entry, input: [String: String] = [:],
                           ready: @escaping @MainActor (Screen) -> Void = { _ in }) {
        let route = entry.route
        guard ["/", "/runs", "/queue", "/sources", "/controls"].contains(route), entry.valid,
              connection != .signedOut, preparingTabs[route] == nil,
              input.keys.allSatisfy(["address", "offset", "expanded", "limits", "provider", "model",
                                     "afterPlanId", "appearance", "palette"].contains) else { return }
        // Install the first frame before taking the baseline for invalidation.
        guard canWrite else {
            afterConnect[route] = (entry, input, ready)
            return
        }
        var values = input
        if route == "/" || route == "/controls" || route == "/queue" {
            values.merge(requestInput(overview: route != "/queue")) { _, current in current }
        }
        preparingTabs[route] = Task(priority: .utility) { [weak self] in
            guard let self, !Task.isCancelled else { return }
            let snapshot = state
            let started = ContinuousClock.now
            defer { if !Task.isCancelled { preparingTabs[route] = nil } }
            do {
                let page = try await fetchScreen(entry, input: values)
                guard !Task.isCancelled, page.state != "error", page.decision == nil,
                      page.cleanup == nil, page.form == nil || ["options", "triage", "appearance"].contains(page.form?.id ?? "")
                else { return }
                let stamp = snapshot.stamp(for: page.observedFields, input: values)
                preparedTabs[route] = (page, stamp, started)
                ready(page)
            } catch LiveError.revoked {
                if !Task.isCancelled { logout() }
            } catch { /* A foreground visit retries just this tab. */ }
        }
    }

    private func preparedPage(_ route: String, input: [String: String]) -> Screen? {
        guard canWrite, let prepared = preparedTabs[route],
              prepared.started.duration(to: .now) < .seconds(30),
              prepared.stamp == state.stamp(for: prepared.page.observedFields, input: input) else { return nil }
        return prepared.page
    }

    // The rail can share the pending Controls read without consuming the
    // first interactive visit or cancelling its preparation.
    public func badgeScreen(_ entry: Screen.Entry, input: [String: String]) async throws -> Screen {
        try Task.checkCancellation()
        guard entry.route == "/controls" else { throw LiveError.invalid }
        return try await fetchScreen(entry, input: input, badgesOnly: true)
    }

    public func screen(_ entry: Screen.Entry, input: [String: String]) async throws -> Screen {
        try Task.checkCancellation()
        let route = entry.route
        afterConnect[route] = nil
        preparingTabs.removeValue(forKey: route)?.cancel()
        let prepared = preparedPage(route, input: input)
        preparedTabs[route] = nil
        if let prepared, entry.valid { return prepared }
        return try await fetchScreen(entry, input: input)
    }

    private var controlsRead: (id: UUID, stamp: LiveStamp, started: ContinuousClock.Instant,
                               task: Task<Screen, Error>, finished: Bool)?

    private func fetchScreen(_ entry: Screen.Entry, input: [String: String], badgesOnly: Bool = false) async throws -> Screen {
        guard entry.valid, connection != .signedOut else { throw LiveError.invalid }
        guard entry.route == "/controls" else { return try await requestScreen(entry, input: input) }
        // Several mounted tabs may observe the same badge change. Join the
        // in-flight read, but only badges may reuse its completed response.
        let stamp = state.stamp(for: nil, input: input)
        if let current = controlsRead, current.stamp == stamp, !current.finished || badgesOnly,
           current.started.duration(to: .now) < .seconds(30) {
            let page = try await current.task.value
            try Task.checkCancellation()
            return page
        }
        let id = UUID()
        let task = Task { try await requestScreen(entry, input: input) }
        controlsRead = (id, stamp, .now, task, false)
        do {
            let page = try await task.value
            if controlsRead?.id == id { controlsRead?.finished = true }
            try Task.checkCancellation()
            return page
        } catch {
            if controlsRead?.id == id { controlsRead = nil }
            throw error
        }
    }

    private var warmingSections = [String: Task<Void, Never>]()

    // These are display previews, never authority to submit a command.
    public func queuePreview(_ address: String) -> Screen? {
        guard connection != .signedOut else { return nil }
        if let hit = previews.last(where: {
            $0.route == "/queue" && LiveTabCache.address($0.route, $0.input) == address
        }) { return hit.page }
        return preview("/queue", input: ["address": address])
    }

    private func prepareSections(_ page: Screen, entry: Screen.Entry, input: [String: String]) {
        guard entry.route == "/queue", let views = page.views, page.state != "error",
              let address = LiveTabCache.address(entry.route, input), canWrite,
              !ProcessInfo.processInfo.isLowPowerModeEnabled else { return }
        for view in views where LiveTabCache.queueSections[view.id] == view.address && view.address != address {
            let target = view.address
            guard warmingSections[target] == nil, !previews.contains(where: {
                $0.route == entry.route && LiveTabCache.address($0.route, $0.input) == target
            }) else { continue }
            var values = input.filter { ["provider", "model", "limits", "afterPlanId"].contains($0.key) }
            values.merge(requestInput(overview: false)) { _, value in value }
            values["address"] = target
            values["expanded"] = ""
            warmingSections[target] = Task(priority: .utility) { [weak self] in
                guard let self, !Task.isCancelled else { return }
                defer { if !Task.isCancelled { warmingSections[target] = nil } }
                do { _ = try await requestScreen(entry, input: values, warming: true) }
                catch LiveError.revoked { if !Task.isCancelled { logout() } }
                catch { /* Retry on the foreground visit. */ }
            }
        }
    }

    private func requestScreen(_ entry: Screen.Entry, input: [String: String], warming: Bool = false) async throws -> Screen {
        guard entry.valid, connection != .signedOut else { throw LiveError.invalid }
        var input = input
        if entry.route == "/queue", !warming {
            warmingSections.removeValue(forKey: input["address"] ?? "")?.cancel()
        }
        if entry.route == "/activity", input["kind"] == nil { input["kind"] = journalKind }
        let body = try JSONSerialization.data(withJSONObject: [
            "route": entry.route, "versions": [1], "capabilities": Screen.capabilities, "input": input,
        ] as [String: Any])
        let data = try await transport.send(.screen(body))
        try Task.checkCancellation()
        guard connection != .signedOut else { throw LiveError.revoked }
        var page: Screen
        do { page = try await Screen.read(data, route: entry.route) }
        catch {
            try Task.checkCancellation()
            // A broken document is a failure of this read. Only an explicit
            // withdrawal of native support can replace the entire shell.
            guard let reply = try? JSONDecoder().decode([String: String].self, from: data),
                  reply["presentation"] == "legacy", reply["reason"] == "disabled" else { throw LiveError.invalid }
            if warming { throw LiveError.missing }
            previews.removeAll { $0.route == entry.route }
            restored = restored.filter { $0.value.page.route != entry.route }
            tabCache?.discard(entry.route)
            throw LiveError.missing
        }
        try Task.checkCancellation()
        guard connection != .signedOut else { throw LiveError.revoked }
        if let recent = cache.recentProjects { page.filters?.prioritizeProjects(recent) }
        if entry.route == "/activity" { journalKind = page.form?.initial["kind"] }
        remember(page, input: input)
        if !warming { prepareSections(page, entry: entry, input: input) }
        return page
    }

    public func cancelInspection(_ id: UUID) async {
        guard connection != .signedOut else { return }
        _ = try? await transport.send(.cancelCheck(id))
    }

    public func changeQueue(_ values: [String: String]) async throws {
        try await change(.queue(JSONEncoder().encode(values)))
    }

    public func operate(_ values: [String: String]) async throws {
        try await change(.operate(JSONEncoder().encode(values)))
    }

    public func ticketAction(_ command: Screen.Command) async throws {
        guard let id = command.subjectId, id.wholeMatch(of: #/[a-zA-Z0-9_-]{1,64}/#) != nil else { throw LiveError.invalid }
        switch command.intent {
        case "dismissSession": try await change(.dismissSession(id))
        case "pinEpic", "unpinEpic": try await change(.pin(id, command.intent == "pinEpic"))
        case "dismissPlan":
            guard let plans = command.values?["plans"]?.split(separator: ","), !plans.isEmpty,
                  plans.allSatisfy({ $0.wholeMatch(of: #/[a-zA-Z0-9_-]{1,64}/#) != nil }) else { throw LiveError.invalid }
            for plan in plans { try await change(.dismissPlan(String(plan), id)) }
        default: throw LiveError.invalid
        }
    }

    public func sessionLink(_ id: String, job: Bool) async throws -> URL {
        guard connection != .signedOut else { throw LiveError.revoked }
        var thread = id
        if job {
            let data = try await transport.send(.report(id))
            let report = try JSONDecoder().decode(LiveValue.self, from: data)
            guard report["job"]?["id"]?.text == id, let value = report["job"]?["threadId"]?.text else { throw LiveError.missing }
            thread = value
        }
        let data = try await transport.send(.thread(thread))
        guard connection != .signedOut, let url = URL(string: String(decoding: data, as: UTF8.self)),
              url.scheme == "t3code", url.host == "threads", url.user == nil, url.password == nil,
              url.port == nil, url.fragment == nil, url.query == nil,
              url.lastPathComponent == thread else { throw LiveError.invalid }
        return url
    }

    public func projectIcon(_ id: String) async throws -> Data {
        try await transport.send(.projectIcon(id))
    }

    public func signOut() async throws {
        _ = try await transport.send(.signOut)
        logout()
    }

    public var cleanups: [LiveOperation] { operations.values.filter { $0.route == "/cleanup" } }

    public func dismissCleanups() throws {
        var next = cache
        for item in cleanups where item.settled { next.operations[item.id] = nil }
        try next.save(file)
        cache = next
    }

    // Only the confirmed, foreground batch holds deletion authority. The
    // receipt file carries IDs, never a replayable command or a private path.
    @Published public private(set) var queuedCleanup = 0
    private var cleanupQueue: [Screen.Cleanup.Item] = []

    public func stopCleanup() {
        cleanupQueue.removeAll()
        queuedCleanup = 0
    }

    public func submitCleanup(_ review: Screen.Cleanup) async throws {
        guard canWrite, cleanupQueue.isEmpty, !cleanups.contains(where: { !$0.settled }) else { throw LiveError.readOnly }
        cleanupQueue = review.targets
        queuedCleanup = cleanupQueue.count
        try await sendCleanup()
    }

    private func sendCleanup() async throws {
        guard canWrite, let target = cleanupQueue.first else { throw LiveError.readOnly }
        cleanupQueue.removeFirst()
        queuedCleanup = cleanupQueue.count
        let id = UUID()
        var body: [String: Any] = ["type": target.type, "reason": "Reviewed in Storage"]
        if let proof = target.reviewId {
            body["reviewId"] = proof
            body["confirmation"] = target.path
        } else if let fingerprint = target.fingerprint {
            body["targets"] = [["projectId": target.projectId, "path": target.path, "fingerprint": fingerprint]]
        } else { throw LiveError.invalid }
        let operation = LiveOperation(id: id, subjectID: id.uuidString, ticketKeyRevision: nil, route: "/cleanup")
        do { try await sendConfirmed(operation, body: JSONSerialization.data(withJSONObject: body)) }
        catch { stopCleanup(); throw error }
    }

    private func change(_ request: LiveRequest) async throws {
        guard canWrite else { throw LiveError.readOnly }
        do {
            _ = try await transport.send(request)
        } catch LiveError.revoked {
            logout()
            throw LiveError.revoked
        }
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
        settings.persist()
        controlsRead?.task.cancel()
        controlsRead = nil
        for task in preparingTabs.values { task.cancel() }
        preparingTabs.removeAll()
        for task in warmingSections.values { task.cancel() }
        warmingSections.removeAll()
        afterConnect.removeAll()
        preparedTabs.removeAll()
        if let draftWrite {
            draftWrite.cancel()
            self.draftWrite = nil
            try? cache.save(file)
        }
        stopCleanup()
        leaveAfterDelivery = false
        authorized.removeAll()
        preparing = nil
        generation += 1
        subscription?.cancel()
        subscription = nil
        cancelReads()
        reconciliation?.cancel()
        reconciliation = nil
        if connection != .signedOut && connection != .offline { connection = .stale }
    }

    public func logout() {
        suspend()
        tokens.logout()
        settings.logout()
        connection = .signedOut
        tabCounts = [:]
        previews.removeAll()
        restored.removeAll()
        tabCache?.discard()
        cache = LiveCache()
        submittedStart = nil
        state = LiveState()
        drivers = [:]
        report = nil
        history = RunHistory()
        jobsByID.removeAll()
        selection = Selection()
        try? FileManager.default.removeItem(at: file)
    }

    // Let the store finish a confirmed batch even when the operator closes the sheet.
    // Backgrounding and logout still suspend immediately.
    public func leaveStart() {
        if reconciliation != nil { leaveAfterDelivery = true }
        else { suspend() }
    }

    public func select(_ next: Selection) {
        leaveAfterDelivery = false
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
                if self?.connection == .live {
                    delay = 1
                    self?.connection = .stale
                }
                do {
                    let data = try await transport.send(.snapshot(sections))
                    let frame = try JSONDecoder().decode(LiveFrame.self, from: data)
                    guard self?.generation == token else { return }
                    guard frame.delta != true else { throw LiveError.invalid }
                    try self?.apply(frame, source: .polling)
                } catch LiveError.revoked {
                    if self?.generation == token { self?.logout() }
                    return
                } catch {
                    guard self?.generation == token, !Task.isCancelled else { return }
                    if self?.connection != .offline { self?.connection = .offline }
                }
                do { try await wait(.seconds(delay)) } catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }

    func apply(_ frame: LiveFrame, source: Connection) throws {
        guard connection != .signedOut else { return }
        let previous = state.ticketKeyRevision
        try state.apply(frame)
        // A screen request can fail between two healthy stream snapshots.
        // Publish the successful reconnect even if SwiftUI coalesces the intermediate states.
        if !canWrite { recovery += 1 }
        if connection != source { connection = source }
        if canWrite && !afterConnect.isEmpty {
            let waiting = afterConnect
            afterConnect.removeAll()
            for request in waiting.values { prepareTab(request.entry, input: request.input, ready: request.ready) }
        }
        if selection.history { history.mergeLive(frame.status["jobs"]) }
        if frame.delta != true || frame.status["jobs"] != nil { jobsByID.removeAll(keepingCapacity: true) }
        if case .array(let jobs) = frame.status["jobs"] {
            for job in jobs { if let id = job["id"]?.text { jobsByID[id] = job } }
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

    // The dashboard owns the event stream during preview. A fresh challenge
    // authenticates this exact offer independently of the cached live state.
    public struct ActionConfirmation: Sendable {
        public let title, consequence: String
        public let id: UUID
        fileprivate let body: Data
        fileprivate let numbering: String?
    }

    public func reviewAction(_ command: Screen.Command, route: String) async throws -> ActionConfirmation {
        guard canWrite else { throw LiveError.readOnly }
        guard command.supported, command.available == true,
              let subject = command.subjectId, let revision = command.revision,
              (command.intent == "stopJob" && ["/", "/runs", "/runs/:id", "/ticket"].contains(route) ||
               command.intent == "reviewRelease" && route == "/settings"),
              !operations.values.contains(where: { !$0.settled && $0.subjectID == subject }) else { throw LiveError.invalid }
        let id = UUID(), numbering = state.ticketKeyRevision
        var request: [String: Any] = ["route": route, "intent": command.intent, "subjectId": subject,
                                      "revision": revision, "parameters": [String: String]()]
        let data = try await transport.send(.action(id, JSONSerialization.data(withJSONObject: request)))
        try Task.checkCancellation()
        guard canWrite, let response = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let title = response["title"] as? String, let consequence = response["consequence"] as? String,
              let proof = response["confirmation"] as? [String: String], proof["token"]?.count == 43,
              proof["expiresAt"] != nil else { throw LiveError.invalid }
        request["confirmation"] = proof
        return ActionConfirmation(title: title, consequence: consequence, id: id,
                                body: try JSONSerialization.data(withJSONObject: request), numbering: numbering)
    }

    public func confirmAction(_ action: ActionConfirmation) async throws {
        try await submit(id: action.id, body: action.body, ticketKeyRevision: action.numbering)
    }

    /// Send an already confirmed native action once. Persist its ID before crossing the network.
    public func submit(id: UUID, body: Data, ticketKeyRevision: String?) async throws {
        guard canWrite, ticketKeyRevision == state.ticketKeyRevision else { throw LiveError.readOnly }
        let action = try JSONDecoder().decode(LiveValue.self, from: body)
        guard let subject = action["subjectId"]?.text, action["confirmation"]?["token"]?.text != nil,
              operations[id] == nil, !operations.values.contains(where: { !$0.settled && $0.subjectID == subject })
            else { throw LiveError.invalid }
        try await sendConfirmed(LiveOperation(id: id, subjectID: subject, ticketKeyRevision: ticketKeyRevision), body: body)
    }

    private func sendConfirmed(_ operation: LiveOperation, body: Data) async throws {
        let id = operation.id
        var next = cache
        next.operations[id] = operation
        try next.save(file)
        cache = next
        defer { if canWrite { reconcile() } }
        do {
            let receipt = try await transport.send(operation.route == "/cleanup" ? .cleanup(id, body) : .action(id, body))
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
        // A blocker choice suspends only the remainder of its origin batch.
        // The saved IDs remain available to explicit Retry, including after relaunch.
        if operation.settled, operation.reason == "blocked-ticket-plan-required", operation.origin != nil, let batch = operation.batch {
            authorized.subtract(starts.filter { $0.batch == batch && $0.state == .queued }.map(\.id))
        }
        cache.operations[id] = operation
        try cache.save(file)
    }

    public func reconcile() {
        // An authenticated legacy page can also resume saved receipts without starting a second stream.
        guard connection != .signedOut, !cleanupQueue.isEmpty || operations.values.contains(where: { !$0.settled }) else { return }
        recheck = true
        guard reconciliation == nil else { return }
        let token = generation
        reconciliation = Task { [weak self] in
            defer {
                if let self, self.generation == token {
                    self.reconciliation = nil
                    if self.leaveAfterDelivery { self.suspend() }
                }
            }
            var delay = 1
            while !Task.isCancelled, let self, self.generation == token {
                self.recheck = false
                var retry = false
                // Never look up an unsent ID or resend a pending, running or uncertain one.
                for operation in self.operations.values where !operation.settled && operation.state != .queued {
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
                if !self.cleanupQueue.isEmpty, self.cleanups.contains(where: { $0.state == .uncertain }) {
                    self.stopCleanup()
                }
                if self.recheck { continue }
                if self.canWrite, !self.cleanupQueue.isEmpty, self.cleanups.allSatisfy(\.settled) {
                    do { try await self.sendCleanup() } catch { self.stopCleanup() }
                    continue
                }
                if self.canWrite, !self.starts.contains(where: { $0.state == .pending || $0.state == .running }),
                   let next = self.starts.first(where: { $0.state == .queued && self.authorized.contains($0.id) }) {
                    self.preparing = next.id
                    self.authorized.remove(next.id)
                    await self.deliver(next, generation: token)
                    if self.generation == token { self.preparing = nil }
                    continue
                }
                guard retry || self.operations.values.contains(where: { $0.state == .running || $0.state == .pending })
                    else { return }
                do { try await self.wait(.seconds(delay)) } catch { return }
                delay = min(30, delay * 2)
            }
        }
    }
}

// Start shares the receipt file and reconciler with other native actions. Only a
// fresh tap grants permission to send. A restored queue has no such permission.
extension LiveStore {
    // A successful start shows up as its run or Epic, so only the rest are listed.
    public var starts: [LiveOperation] {
        operations.values.filter { $0.order != nil && !$0.succeeded }.sorted { $0.order! < $1.order! }
    }

    public func canRetry(_ operation: LiveOperation) -> Bool {
        operation.retryable && !authorized.contains(operation.id) && preparing != operation.id
    }

    // A preset belongs to a runtime instance. Most instances are named
    // after their driver. Resolve custom ones from the same catalog as web.
    private var modelInstances: [String: String] {
        guard case .array(let models) = state.status["models"] ?? state.config?["models"] else { return [:] }
        var result = [String: String]()
        for model in models {
            if let id = model["id"]?.text, let instance = model["model"]?["instanceId"]?.text {
                result[id] = instance
            }
        }
        return result
    }

    public func presetDrivers(_ providers: Set<String>) -> [String: String] {
        modelInstances.compactMapValues { drivers[$0] ?? (providers.contains($0) ? $0 : nil) }
    }

    public func resolveProviders(_ providers: Set<String>) async {
        guard !providers.isEmpty, canWrite,
              modelInstances.values.contains(where: { !providers.contains($0) && drivers[$0] == nil }) else { return }
        do {
            let data = try await transport.send(.modelCatalog)
            guard !Task.isCancelled, connection != .signedOut,
                  case .array(let rows) = try JSONDecoder().decode(LiveValue.self, from: data)["providers"] else { return }
            var resolved = [String: String]()
            for row in rows {
                if let id = row["instanceId"]?.text, let driver = row["driver"]?.text { resolved[id] = driver }
            }
            if resolved != drivers { drivers = resolved }
        } catch LiveError.revoked {
            if !Task.isCancelled { logout() }
        } catch { /* Leave unknown presets out of provider-specific choices. */ }
    }

    public var startDraft: [String: String] {
        var values = cache.startDraft ?? [:]
        if values["limits"] == nil { values["limits"] = "" }
        return values
    }

    public func rememberStart(_ values: [String: String]) {
        guard connection != .signedOut else { return }
        let draft = values.filter { ["project", "tickets", "model", "provider", "limits", "hold", "answer", "numbering"].contains($0.key) }
        guard draft != cache.startDraft else { return }
        cache.startDraft = draft
        // Coalesce keystrokes. Receipts and suspension still synchronously
        // persist the latest snapshot before yielding delivery authority.
        draftWrite?.cancel()
        draftWrite = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            guard let self, connection != .signedOut else { return }
            draftWrite = nil
            try? cache.save(file)
        }
    }

    public func dismissStart(_ id: UUID) throws {
        guard let operation = operations[id], operation.order != nil, operation.dismissible else { throw LiveError.invalid }
        var next = cache
        next.operations[id] = nil
        try next.save(file)
        cache = next
    }

    public func enqueue(_ page: Screen) throws {
        guard let decision = page.decision, canWrite, page.numbering == (state.ticketKeyRevision ?? ""),
              starts.count + decision.items.count <= 100 else { throw LiveError.readOnly }
        var next = cache
        var order = starts.last?.order ?? 0
        var ids = Set<UUID>()
        let batch = UUID()
        for item in decision.items {
            guard !next.operations.values.contains(where: { !$0.settled && $0.subjectID == item.subjectId })
                else { throw LiveError.invalid }
            if let source = item.parameters["source"], let id = UUID(uuidString: source) {
                guard next.operations[id]?.settled == true else { throw LiveError.invalid }
                next.operations[id] = nil
            }
            let id = UUID()
            order += 1
            next.operations[id] = LiveOperation(id: id, subjectID: item.subjectId, ticketKeyRevision: state.ticketKeyRevision,
                                                state: .queued, item: item, route: page.route, order: order,
                                                batch: batch, origin: item.parameters["origin"])
            ids.insert(id)
        }
        next.operations = next.operations.filter { $0.value.order == nil || !$0.value.succeeded }
        if page.route == "/start/new" {
            next.startDraft?["tickets"] = ""
            next.startDraft?["answer"] = nil
            next.startDraft?["hold"] = nil
        }
        try next.save(file)
        cache = next
        authorized.formUnion(ids)
        submittedStart = starts.last(where: { ids.contains($0.id) })?.id
        reconcile()
    }

    public func retryStart(_ id: UUID) throws {
        guard canWrite, var operation = operations[id], canRetry(operation), operation.item != nil else { throw LiveError.invalid }
        guard operation.ticketKeyRevision == state.ticketKeyRevision else {
            if operation.state == .queued {
                cache.operations[id]?.reject("ticket-keys-changed")
                try cache.save(file)
            }
            throw LiveError.readOnly
        }
        operation.pauseStart(false)
        operation.absent = nil
        operation.state = .queued
        var next = cache
        next.operations[id] = operation
        try next.save(file)
        cache = next
        authorized.insert(id)
        reconcile()
    }

    private func deliver(_ operation: LiveOperation, generation token: Int) async {
        let id = operation.id
        guard let item = operation.item, let route = operation.route else { return }
        var body: [String: Any] = ["route": route, "intent": "compose", "subjectId": item.subjectId,
                                   "revision": item.revision, "parameters": item.parameters]
        do {
            guard operation.ticketKeyRevision == state.ticketKeyRevision else { throw LiveError.rejected("ticket-keys-changed") }
            let prompt = try await transport.send(.action(id, JSONSerialization.data(withJSONObject: body)))
            guard token == generation, canWrite, operations[id]?.state == .queued else { return }
            guard operation.ticketKeyRevision == state.ticketKeyRevision else { throw LiveError.rejected("ticket-keys-changed") }
            guard let fields = try JSONSerialization.jsonObject(with: prompt) as? [String: Any],
                  let confirmation = fields["confirmation"] as? [String: String], confirmation["token"] != nil,
                  confirmation["expiresAt"] != nil else { throw LiveError.invalid }
            body["confirmation"] = confirmation
            var pending = operation
            pending.state = .pending
            try await sendConfirmed(pending, body: JSONSerialization.data(withJSONObject: body))
        } catch {
            guard token == generation else { return }
            if case LiveError.revoked = error { logout(); return }
            if case LiveError.rejected(let reason) = error {
                cache.operations[id]?.reject(reason)
                try? cache.save(file)
            }
            if operations[id]?.state == .queued {
                // A prompt never starts work. Keep every unsent item recoverable
                // under its original ID and stop only this batch.
                for item in starts where item.state == .queued && (item.id == id || (operation.batch != nil && item.batch == operation.batch)) {
                    authorized.remove(item.id)
                    cache.operations[item.id]?.pauseStart(true)
                }
                try? cache.save(file)
            }
            // A failed prompt is still unsent. A lost confirmation can only be checked by ID.
        }
    }
}

extension Screen {
    // Older servers omit several independent Queue dependencies. Use the
    // same revision test both for prepared responses and retained views.
    public var observedFields: [String]? {
        guard let fields = invalidateOn else { return nil }
        let extra = route == "/queue" ? ["epics", "epicsError", "pinnedEpics", "sessionTickets", "queueCounts", "triageStreams", "epicDetailsRevision"]
            : route == "/ticket" ? ["epics", "sessionTickets"] : []
        return fields + extra.filter { !fields.contains($0) }
    }
}
