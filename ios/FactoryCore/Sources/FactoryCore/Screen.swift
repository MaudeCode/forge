import Foundation

/// Fixed-depth v1 grammar. Descriptors name controls and local intents, never code or endpoints.
public struct Screen: Decodable, Sendable {
    static let byteLimit = 512 * 1024
    public static let capabilities = ["controls", "screen.v1", "navigation", "rail", "lists", "runDetail", "runs", "segment", "search", "listActions", "filterPages", "actions", "start.v1", "ticket", "inspection", "storage", "settings.v1", "sources.v1", "workflow-files.v1", "repair.v1", "queue.v1", "now", "journal", "controlsPage", "inbox", "triage"]
    public struct Entry: Decodable, Sendable {
        public let route, text: String
        public let symbol: String?
        // Extension routes are opaque screen IDs, never navigable web addresses.
        public static func extensionRoute(_ path: String) -> Bool {
            path.wholeMatch(of: #//screens/[a-z][a-z0-9-]{0,62}/#) != nil
        }
        public var valid: Bool {
            route.utf8.count <= 128 && (route == "/" || route == "/runs/:id" || route.wholeMatch(of: #//[a-z][a-z0-9-]*(?:/[a-z][a-z0-9-]*)*/#) != nil)
                && !text.isEmpty && text.count <= 128
        }
    }
    public struct Condition: Decodable, Sendable {
        public let field, equals: String
        public func matches(_ draft: [String: String]) -> Bool { draft[field] == equals }
    }
    public struct Command: Decodable, Sendable, Identifiable {
        public struct Dialog: Decodable, Sendable {
            public let title, message, confirm: String
        }
        public struct Alternate: Decodable, Sendable {
            public let text, symbol: String
        }
        public struct Result: Decodable, Sendable { public let kind: String }
        public let result: Result?
        public let alternate: Alternate?
        public let intent, text: String
        public let target, denial, revision, subjectId: String?
        public let destructive, swipe: Bool?
        public let symbol, verb, confirmation: String?
        public let available, required: Bool?
        public let dialog: Dialog?
        public let values: [String: String]?
        public var id: String { intent + (target.map { ":" + $0 } ?? "") }
        public var supported: Bool {
            if intent == "stopJob" || intent == "reviewRelease" {
                return verb == "submit" && confirmation == "required" && result?.kind == "operation"
                    && subjectId != nil && revision != nil && (intent == "reviewRelease" || destructive == true)
            }
            return verb == nil && confirmation == nil && (destructive != true || dialog != nil) &&
                ["operate", "dismissIssue", "navigate", "signOut", "copyText", "open", "openNew", "copyLink", "refresh", "apply", "external", "session", "copyKey",
                 "selectionMode", "startOptions", "select", "selectAll", "clear", "done", "copySelected", "collapse", "filter", "review", "editPlan", "queueChange", "runSelected", "removeSelected", "choose", "chain", "investigate",
                 "stopQueue", "dismissCleanup", "expand", "check", "delete", "force", "retry", "selected", "unused", "rescan", "run", "thread",
                 "ticketPanel", "cleanup", "composeTicket", "investigateTicket", "dismissPlan", "dismissSession", "pinEpic", "unpinEpic"].contains(intent)
        }
    }
    public struct Link: Decodable, Sendable {
        public let path: String?
        private enum CodingKeys: String, CodingKey { case route, presentation, available, input }

        public init(from decoder: Decoder) throws {
            let data = try decoder.container(keyedBy: CodingKeys.self)
            path = try Self.resolve(route: data.decode(String.self, forKey: .route),
                                    presentation: data.decode(String.self, forKey: .presentation),
                                    available: data.decodeIfPresent(Bool.self, forKey: .available),
                                    input: data.decodeIfPresent([String: String].self, forKey: .input))
        }

        public static func runPath(_ id: String) -> String? {
            id.wholeMatch(of: #/[a-zA-Z0-9_-]{1,128}/#) != nil ? "/runs/" + id : nil
        }
        public static func ticketPath(_ id: String) -> String? {
            id.wholeMatch(of: #/[A-Za-z0-9]{1,32}-[0-9]{1,9}/#) != nil ? "/queue?ticket=" + id : nil
        }
        private static func resolve(route: String, presentation: String, available: Bool?, input: [String: String]?) -> String? {
            guard available != false, presentation == "legacy" || presentation == "native" else { return nil }
            if route == "/runs/:id", let id = input?["id"], input?.count == 1 { return Self.runPath(id) }
            if let id = input?["id"], input?.count == 1 {
                if route == "/ticket" { return Self.ticketPath(id) }
                if route == "/epic", id.wholeMatch(of: #/[A-Za-z0-9_-]{1,64}/#) != nil { return "/queue?epic=" + id }
            }
            if presentation == "native", input == nil, Entry.extensionRoute(route) { return route }
            return input == nil && Dashboard.isPagePath(route) ? route : nil
        }
    }
    public struct WebLink: Decodable, Sendable, Identifiable {
        public let key: String?
        public let id, text, href: String
        public let symbol: String?
        public let menu: [Command]
        public var url: URL? { Screen.webURL(href) }
    }

    public static func webURL(_ href: String) -> URL? {
        guard let url = URL(string: href), url.scheme == "https", let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, !href.contains("\\") else { return nil }
        return url
    }

    public struct Row: Decodable, Sendable, Identifiable {
        public struct Status: Decodable, Sendable { public let text, tone: String }
        public struct Facts: Decodable, Sendable {
            public let key, state, title, startedAt, category, repository, branch, priority, difficulty: String?
            public let completed, total, queued, running, attention, readyCount, held, bytes: Int?
            public let pinned, ready: Bool?
            /// Tracker projects whose icons the row shows, the main one first.
            public let projects: [String]?
        }
        public let facts: Facts?
        public let id: String
        public fileprivate(set) var text: String
        public let drag: [String: String]?
        /// Names the syntax of `detail` when it is not plain text.
        public let format: String?
        public fileprivate(set) var detail: String?
        public let kind, metadata, symbol, tone, provider, attention: String?
        public let value, total: Int?
        public let enabled: Bool?
        public let required: Bool?
        public let status: Status?
        public let link: Link?
        public let links: [WebLink]?
        public let key: String?
        public let buttons, menu: [Command]?
        public var supported: Bool {
            ["row", "metadata", "count", "timeline", "markdown", "meter", "notice", "link"].contains(kind ?? "row")
        }

        /// The server cuts a long body wherever it reaches the string limit, so
        /// a fence or table can span rows. Put each body back together.
        fileprivate static func visible(_ rows: [Row]) -> [Row] {
            rows.filter(\.supported).reduce(into: []) { result, row in
                if let last = result.last, last.kind == "markdown", row.kind == "markdown" {
                    result[result.count - 1].text += row.text
                } else if let last = result.last, last.format == "markdown", row.format == "markdown", row.id.hasPrefix(last.id + ":") {
                    result[result.count - 1].detail = (last.detail ?? "") + (row.detail ?? "")
                } else { result.append(row) }
            }
        }
    }
    public struct Heading: Decodable, Sendable {
        public let text: String
        public let symbol: String?
        public let buttons, menu: [Command]?
    }
    public struct Section: Decodable, Sendable, Identifiable {
        public let id: String
        public let heading: Heading?
        public let when: Condition?
        public let rows: [Row]
        public let visibleRows: [Row]
        public let hasLinks: Bool

        /// Regroup validated rows for presentation without manufacturing
        /// commands or changing the offers held by the original document.
        public func displaying(_ items: [Row], id: String, title: String, symbol: String) -> Section {
            Section(id: id, heading: Heading(text: title, symbol: symbol, buttons: heading?.buttons, menu: heading?.menu), rows: items)
        }

        fileprivate init(id: String, heading: Heading?, rows: [Row], when: Condition? = nil) {
            self.id = id
            self.heading = heading
            self.rows = rows
            self.when = when
            visibleRows = Row.visible(rows)
            hasLinks = visibleRows.contains { $0.links?.isEmpty == false }
        }

        private enum CodingKeys: CodingKey { case id, heading, when, rows, rowPages }

        public init(from decoder: Decoder) throws {
            let data = try decoder.container(keyedBy: CodingKeys.self)
            id = try data.decode(String.self, forKey: .id)
            heading = try data.decodeIfPresent(Heading.self, forKey: .heading)
            when = try data.decodeIfPresent(Condition.self, forKey: .when)
            rows = try data.combined(.rows, .rowPages)
            visibleRows = Row.visible(rows)
            hasLinks = visibleRows.contains { $0.links?.isEmpty == false }
        }
    }

    // Only a Start preview can produce a batch. Its entries carry choices, never URLs or tokens.
    public struct Decision: Decodable, Sendable, Identifiable {
        public struct Item: Codable, Sendable, Equatable {
            public let subjectId, revision: String
            public let parameters: [String: String]
        }
        public let title, message, confirm: String
        public let items: [Item]
        public var id: String { items.map(\.revision).joined() }
    }
    // Cleanup has no launch parameters. Each entry names a reviewed directory
    // and either an inspection fingerprint or a server-issued force review.
    public struct Cleanup: Decodable, Sendable {
        public struct Item: Codable, Sendable {
            public let type, path, projectId: String
            public let fingerprint, reviewId: String?
        }
        public let title, message, confirm: String
        let items: [Item]
        let pages: [[Item]]?
        public var targets: [Item] { items + (pages ?? []).flatMap { $0 } }
    }
    // Set only by the device after reading a protected, display-only snapshot.
    public internal(set) var savedAt: Date?
    public let cleanup: Cleanup?
    public struct Destination: Decodable, Sendable, Identifiable {
        public let id, text, address: String
        public let count: Int?
    }
    public let badges: [String: Int]?
    public let invalidateOn: [String]?
    public let views: [Destination]?
    public let decision: Decision?
    public let numbering, hold: String?

    public let version: Int
    public let route, presentation, revision, layout, state: String
    public let requires: [String]
    public let panel: Heading
    public let message: String?
    public let form: Form?
    public internal(set) var filters: FilterForm?
    public private(set) var selection: Selection?
    public private(set) var pagination: Pagination?
    public let head: Row?
    public private(set) var sections: [Section]

    // A single read contract for both generations of server. The UI never
    // requests a second read to obtain the offers for displayed records.
    private enum Keys: CodingKey {
        case contract, version, requires, state, revision, route, badges, invalidateOn, message
        case cleanup, decision, numbering, hold, filters, selection, pagination
        case actions, name, collections, origins, input, subject
        case presentation, layout, panel, sections, views, form, head
    }
    private struct Offers: Decodable {
        let buttons, menu: [Command]?
    }
    private struct ResourceCollection: Decodable {
        let items: [Row]
        let more: [[Row]]?
        let buttons, menu: [Command]?
        let when: Condition?
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        version = try c.decode(Int.self, forKey: .version)
        requires = try c.decode([String].self, forKey: .requires)
        route = try c.decode(String.self, forKey: .route)
        revision = try c.decode(String.self, forKey: .revision)
        state = try c.decode(String.self, forKey: .state)
        message = try c.decodeIfPresent(String.self, forKey: .message)
        badges = try c.decodeIfPresent([String:Int].self, forKey: .badges)
        invalidateOn = try c.decodeIfPresent([String].self, forKey: .invalidateOn)
        cleanup = try c.decodeIfPresent(Cleanup.self, forKey: .cleanup)
        decision = try c.decodeIfPresent(Decision.self, forKey: .decision)
        numbering = try c.decodeIfPresent(String.self, forKey: .numbering)
        hold = try c.decodeIfPresent(String.self, forKey: .hold)
        filters = try c.decodeIfPresent(FilterForm.self, forKey: .filters)
        selection = try c.decodeIfPresent(Selection.self, forKey: .selection)
        pagination = try c.decodeIfPresent(Pagination.self, forKey: .pagination)
        if c.contains(.contract) {
            guard try c.decode(String.self, forKey: .contract) == "forge.data.v1",
                  !c.contains(.sections), !c.contains(.panel), !c.contains(.presentation) else { throw LiveError.invalid }
            presentation = "native"
            // Route identity, never a server layout hint, determines which
            // cached responses must match a single requested subject.
            layout = route == "/runs/:id" || route == "/ticket" ? "detail" : "list"
            let offers = try c.decode(Offers.self, forKey: .actions)
            let name = try c.decodeIfPresent(String.self, forKey: .name)
            panel = Heading(text: name ?? Self.mobileTitle(route), symbol: nil, buttons: offers.buttons, menu: offers.menu)
            views = try c.decodeIfPresent([Destination].self, forKey: .origins)
            head = try c.decodeIfPresent(Row.self, forKey: .subject)
            form = try c.decodeIfPresent(Form.self, forKey: .input)
            let collections = try c.decode([String: ResourceCollection].self, forKey: .collections)
            sections = try collections.map { key, data in
                guard !key.isEmpty, key.utf16.count <= 4096 else { throw LiveError.invalid }
                let heading = Heading(text: key, symbol: nil, buttons: data.buttons, menu: data.menu)
                return Section(id: key, heading: heading, rows: data.items + (data.more ?? []).flatMap { $0 }, when: data.when)
            }.sorted { $0.id.localizedStandardCompare($1.id) == .orderedAscending }
        } else {
            presentation = try c.decode(String.self, forKey: .presentation)
            layout = try c.decode(String.self, forKey: .layout)
            guard ["list","detail"].contains(layout) else { throw LiveError.invalid }
            panel = try c.decode(Heading.self, forKey: .panel)
            sections = try c.decode([Section].self, forKey: .sections)
            views = try c.decodeIfPresent([Destination].self, forKey: .views)
            form = try c.decodeIfPresent(Form.self, forKey: .form)
            head = try c.decodeIfPresent(Row.self, forKey: .head)
        }
    }

    // Structural validation and decoding can walk thousands of values.
    // Keep both passes off the main actor, even when a tab initiated the read.
    // Only append the paged collection. Repeated history, alerts, and
    // commands belong to the first page, not to each new batch.
    public func appending(_ batch: Screen) throws -> Screen {
        guard let current = pagination, let next = batch.pagination, let cursor = current.next,
              next.offset == cursor, next.limit == current.limit, batch.route == route,
              batch.state == "ready", batch.cleanup == nil, batch.decision == nil,
              filters?.values == batch.filters?.values, filters?.text == batch.filters?.text,
              route == "/runs" || route == "/cleanup" else { throw LiveError.invalid }
        let role = route == "/runs" ? "runs" : "list"
        guard let index = sections.lastIndex(where: { $0.role == role }) else { throw LiveError.invalid }
        let first = sections[index]
        var seen = Set(sections.flatMap(\.rows).map(\.id))
        let added = batch.sections.filter { $0.role == role }.flatMap(\.rows).filter { seen.insert($0.id).inserted }
        guard !added.isEmpty else { throw LiveError.invalid }
        var result = self
        result.sections[index] = Section(id: first.id, heading: first.heading, rows: first.rows + added, when: first.when)
        result.pagination = Pagination(offset: current.offset, limit: current.limit, total: next.total, next: next.next)
        if route == "/cleanup", let selection, let more = batch.selection {
            result.selection = selection.appending(more)
        }
        return result
    }

    public func offset(for row: Row) -> Int {
        guard let pagination, route == "/cleanup",
              let index = sections.filter({ $0.role == "list" }).flatMap(\.rows).firstIndex(where: { $0.id == row.id })
        else { return pagination?.offset ?? 0 }
        return pagination.offset + index / pagination.limit * pagination.limit
    }

    @concurrent static func read(_ data: Data, route: String) async throws -> Self {
        try Task.checkCancellation()
        return try decode(data, route: route)
    }

    public static func decode(_ data: Data, route: String) throws -> Self {
        guard data.count <= byteLimit else { throw LiveError.invalid }
        // Bound even ignored extensions before decoding typed children. A structural key
        // in the wrong container is malformed, not an ignorable future leaf property.
        func check(_ value: Any, _ path: String = "", depth: Int = 0) throws {
            guard depth <= 12 else { throw LiveError.invalid }
            if let object = value as? [String: Any] {
                for (key, child) in object {
                    switch key {
                    case "sections", "form", "head": guard path.isEmpty else { throw LiveError.invalid }
                    case "rows": guard path == "sections" else { throw LiveError.invalid }
                    case "fields": guard path == "form" || path == "filters" else { throw LiveError.invalid }
                    case "options": guard path == "fields" || path == "parameters" else { throw LiveError.invalid }
                    default: break
                    }
                    try check(child, key, depth: depth + 1)
                }
            } else if let array = value as? [Any] {
                guard array.count <= 100 else { throw LiveError.invalid }
                for child in array { try check(child, path, depth: depth + 1) }
            } else if let string = value as? String, string.utf16.count > 4096 { throw LiveError.invalid }
        }
        let object = try JSONSerialization.jsonObject(with: data)
        if (object as? [String: Any])?["presentation"] as? String == "legacy" { throw LiveError.missing }
        try check(object)
        let page = try JSONDecoder().decode(Self.self, from: data)
        guard page.presentation == "native", page.route == route, page.version == 1, !page.revision.isEmpty,
              page.requires.allSatisfy(capabilities.contains),
              ["ready","empty","error"].contains(page.state), !page.panel.text.isEmpty,
              page.sections.count <= 32, unique(page.sections) else { throw LiveError.invalid }
        if let cleanup = page.cleanup {
            let targets = cleanup.targets
            guard route == "/cleanup", page.decision == nil, page.state == "ready", !targets.isEmpty,
                  !cleanup.title.isEmpty, !cleanup.message.isEmpty, !cleanup.confirm.isEmpty,
                  Set(targets.map(\.path)).count == targets.count, targets.allSatisfy({ item in
                      guard item.path.hasPrefix("/"), !item.projectId.isEmpty else { return false }
                      if item.type == "force" { return item.fingerprint == nil && item.reviewId.flatMap(UUID.init(uuidString:)) != nil }
                      return ["remove", "retry"].contains(item.type) && item.reviewId == nil &&
                          item.fingerprint?.wholeMatch(of: #/[a-f0-9]{64}/#) != nil
                  }) else { throw LiveError.invalid }
        }
        if let decision = page.decision {
            guard (["/start", "/start/new"].contains(route) && page.form?.id == "start" ||
                   route == "/queue" && page.requires.contains("queue.v1")), page.requires.contains("start.v1"),
                  page.state == "ready", page.numbering != nil,
                  !decision.title.isEmpty, !decision.message.isEmpty, !decision.confirm.isEmpty,
                  (1...25).contains(decision.items.count),
                  Set(decision.items.map(\.subjectId)).count == decision.items.count,
                  decision.items.allSatisfy({ item in
                      item.revision.wholeMatch(of: #/[a-f0-9]{64}/#) != nil &&
                      item.subjectId == (item.parameters["epic"].map { "epic-" + $0 } ??
                          (item.parameters["ticket"] == "" ? "next" : item.parameters["ticket"]))
                  }) else { throw LiveError.invalid }
        }
        func commands(_ items: [Command]?, form: Bool = false) throws {
            guard let items else { return }
            guard items.count <= 32, unique(items), items.allSatisfy({
                !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                    ($0.intent != "apply" || form) && ($0.required != true || $0.supported)
            }) else { throw LiveError.invalid }
        }
        func heading(_ value: Heading?) throws {
            try commands(value?.buttons)
            try commands(value?.menu)
        }
        try heading(page.panel)
        try page.filters?.validate()
        if let selection = page.selection {
            try commands(selection.menu)
            let ids = selection.ids
            guard selection.members.count == ids.count, ids.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 128 }),
                  unique(page.sections.flatMap(\.rows)) else { throw LiveError.invalid }
        }
        if let window = page.pagination {
            guard window.offset >= 0, window.total >= 0, window.offset <= window.total, (1...100).contains(window.limit),
                  window.next.map({ $0 > window.offset && $0 < window.total }) ?? true else { throw LiveError.invalid }
        }
        if let form = page.form {
            try form.validate()
            try commands(form.buttons, form: true)
        }
        for section in page.sections {
            guard unique(section.rows) else { throw LiveError.invalid }
            if let condition = section.when, page.form?.accepts(condition) != true { throw LiveError.invalid }
            try heading(section.heading)
        }
        for row in page.sections.flatMap(\.rows) + [page.head].compactMap({ $0 }) {
            guard row.required != true || row.supported else { throw LiveError.invalid }
            if row.kind == "meter" || row.kind == "count" {
                guard let value = row.value, value >= 0, row.kind == "count" || (row.total ?? -1) >= value
                    else { throw LiveError.invalid }
            }
            if let links = row.links {
                guard unique(links) else { throw LiveError.invalid }
                for link in links { try commands(link.menu) }
            }
            try commands(row.buttons)
            try commands(row.menu)
        }
        return page
    }

    static func unique<T: Identifiable>(_ items: [T]) -> Bool where T.ID == String {
        items.allSatisfy { !$0.id.isEmpty && $0.id.utf8.count <= 128 } && Set(items.map(\.id)).count == items.count
    }
}
