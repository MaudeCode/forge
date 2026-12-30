import Combine
import Foundation

extension Screen {
    public struct Settings: Decodable, Sendable {
        public struct Tab: Decodable, Identifiable, Sendable {
            public let id, text: String
            public let groups: [Group]
            public let paths: [String]?
            private enum Keys: CodingKey { case id, paths, records, groups, text }
            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: Keys.self)
                id = try c.decode(String.self, forKey: .id)
                paths = try c.decodeIfPresent([String].self, forKey: .paths)
                groups = try c.decode([Group].self, forKey: c.contains(.records) ? .records : .groups)
                text = try c.decodeIfPresent(String.self, forKey: .text) ?? Screen.domainTitle(id)
            }
        }
        public struct Group: Decodable, Identifiable, Sendable {
            public let id, text: String
            public let detail, order, parent, editor: String?
            public let dates: [Form.Option]?
            public let workflowFiles: [String]?
            private let parameters, legacy: [Form.Field]?
            private enum CodingKeys: String, CodingKey {
                case id, text, detail, order, parent, editor, dates, workflowFiles, parameters, menu, actions, head
                case legacy = "fields"
            }
            public var fields: [Form.Field] { parameters ?? legacy ?? [] }
            var hasParameters: Bool { (parameters != nil) != (legacy != nil) }
            public let menu, actions: [Command]
            public let head: [Command]?
        }
        public let version, changes: Int
        public let presentation, route, base: String
        public let requires: [String]
        public let tabs: [Tab]
        private enum Keys: CodingKey { case version, changes, presentation, route, base, requires, tabs, domains, contract }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            version = try c.decode(Int.self, forKey: .version)
            changes = try c.decode(Int.self, forKey: .changes)
            route = try c.decode(String.self, forKey: .route)
            base = try c.decode(String.self, forKey: .base)
            requires = try c.decode([String].self, forKey: .requires)
            if c.contains(.contract) {
                guard try c.decode(String.self, forKey: .contract) == "forge.data.v1",
                      !c.contains(.presentation), !c.contains(.tabs) else { throw LiveError.invalid }
                presentation = "native"
                tabs = try c.decode([Tab].self, forKey: .domains)
            } else {
                presentation = try c.decode(String.self, forKey: .presentation)
                tabs = try c.decode([Tab].self, forKey: .tabs)
            }
        }
        var fields: [Form.Field] { tabs.flatMap(\.groups).flatMap(\.fields) }

        @concurrent static func decode(_ data: Data) async throws -> Self {
            guard data.count <= byteLimit, let page = try? JSONDecoder().decode(Self.self, from: data),
                  page.version == 1, page.presentation == "native", page.route == "/settings",
                  page.requires.allSatisfy(capabilities.contains), page.base.count == 64,
                  page.tabs.allSatisfy({ $0.groups.allSatisfy(\.hasParameters) }),
                  unique(page.tabs), unique(page.tabs.flatMap(\.groups)), unique(page.fields),
                  page.fields.allSatisfy({ $0.supported || $0.required != true }) else { throw LiveError.invalid }
            return page
        }
    }
}

// One in-memory journal per signed-in session. Only accepted projections advance
// the journal. A failed refresh, stale save or dismissed sheet keeps local input.
@MainActor
public final class SettingsDraft: ObservableObject {
    private struct Edit: Codable, Sendable {
        let values: [String: String]
        let action: String?
    }
    private struct Request: Encodable {
        let route = "/settings", versions = [1], capabilities = Screen.capabilities
        let input: Input
        struct Input: Encodable {
            let base: String?
            let edits: [Edit]
        }
    }

    private struct LocalDraft: Codable, Sendable {
        let base: String
        let edits: [Edit]
        let pending: [String: String]
    }

    var localCache: LiveTabCache?
    private var draftWrite: Task<Void, Never>?

    func persist() {
        draftWrite?.cancel()
        guard let page, let localCache, !signedOut else { return }
        let draft = changes == 0 ? nil : LocalDraft(base: page.base, edits: edits, pending: pending)
        localCache.writeLocal(draft, name: "settings-draft")
    }

    private let transport: any LiveTransport
    private var edits = [Edit]()
    var sessionExpired: (() -> Void)?
    private var signedOut = false
    private var refreshPending = false
    private var statusRead: UUID?
    private let incompatible = PassthroughSubject<Void, Never>()
    public var requiresDashboard: AnyPublisher<Void, Never> { incompatible.eraseToAnyPublisher() }
    @Published public private(set) var page: Screen.Settings?
    @Published public private(set) var busy = false
    @Published public private(set) var message: String?
    @Published public var tab = ""
    @Published public private(set) var values = [String: String]()
    public var changes: Int { (page?.changes ?? 0) + pending.count }
    /// Keep the scope of a shared draft visible when the user leaves an editor.
    public var changedItems: [String] {
        guard changes > 0, let page else { return [] }
        let ids = Set(edits.flatMap { $0.values.keys }).union(pending.keys)
        let actions = Set(edits.compactMap { $0.action })
        var names = [String]()
        for tab in page.tabs {
            for group in tab.groups where group.fields.contains(where: { ids.contains($0.id) }) ||
                (group.actions + group.menu).contains(where: { actions.contains($0.target ?? "") }) {
                let owner = group.parent.flatMap { id in tab.groups.first { $0.id == id } } ?? group
                let name = owner.order == nil ? tab.text : owner.text
                if !names.contains(name) { names.append(name) }
            }
        }
        return names.isEmpty ? ["Settings"] : names
    }

    private var pending: [String: String] {
        var result = [String: String]()
        for field in page?.fields ?? [] where field.immediate == nil && field.visible(values) {
            if let value = values[field.id], value != field.initial { result[field.id] = value }
        }
        return result
    }

    init(transport: any LiveTransport) { self.transport = transport }

    public func clearSuccess() {
        if message == "Settings saved." || message == "Test notification sent." { message = nil }
    }

    public func update(_ next: [String: String]) {
        guard !busy, !signedOut else { return }
        values = next
        draftWrite?.cancel()
        draftWrite = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            self?.persist()
        }
    }

    public func invalid(_ field: Screen.Form.Field) -> Bool {
        guard field.available != false, field.visible(values), let v = values[field.id] else { return false }
        return (v != field.initial || field.required == true) && !field.accepts(v, draft: values)
    }

    public func open(_ address: String?) async {
        await perform(.status)
        if let id = section(for: address) { tab = id }
    }

    public func section(for address: String?) -> String? {
        guard let address, let tabs = page?.tabs else { return nil }
        let components = URLComponents(string: address)
        let view = components?.queryItems?.first { $0.name == "view" }?.value
        let path = components?.path ?? address
        let target = view.map { path + "?view=" + $0 } ?? path
        return (tabs.first(where: { $0.paths?.contains(target) == true }) ??
            tabs.first(where: { $0.paths?.contains(path) == true }))?.id
    }

    public enum Operation: Sendable {
        case refresh, status, stage(String), save, discard, toggle(String, Bool), testNotification
    }

    public func perform(_ operation: Operation = .refresh) async {
        guard !signedOut else { return }
        let background: Bool
        if case .status = operation, page != nil { background = true } else { background = false }
        if busy || (background && statusRead != nil) {
            if case .status = operation { refreshPending = true }
            return
        }
        // Keep the active editor and keyboard available during background reads.
        // An explicit operation supersedes any earlier status response.
        let token = background ? UUID() : nil
        statusRead = token
        if !background {
            busy = true
            message = nil
        }
        defer {
            if !background { busy = false }
            if statusRead == token { statusRead = nil }
            if !busy && statusRead == nil && refreshPending {
                refreshPending = false
                Task { await perform(.status) }
            }
        }
        var action: String?
        var saving = false, committed = false, preserveInput = false
        do {
            switch operation {
            case .testNotification:
                struct Outcome: Decodable { let ok: Bool }
                let data = try await transport.send(.testNotification)
                guard !signedOut else { return }
                message = try JSONDecoder().decode(Outcome.self, from: data).ok
                    ? "Test notification sent." : "Phone notifications are off."
                return
            case .discard: clear()
            case .status: preserveInput = true
            case .toggle(let key, let enabled):
                preserveInput = true
                guard page?.fields.contains(where: { $0.immediate == key && $0.available != false }) == true else { return }
                _ = try await transport.send(.toggle(key, enabled))
            case .stage(let key): action = key
            case .save: saving = true
            case .refresh: break
            }
            guard !signedOut else { return }
            // A live result must not submit partially typed fields or turn
            // an uncommitted selection into a new server-side edit.
            var changed = preserveInput ? [:] : pending
            // Pin even an untouched date picker when a timer is switched on.
            for field in page?.fields ?? [] where field.control == "datetime" && field.visible(values) {
                if let parent = field.when?.field, changed[parent] != nil { changed[field.id] = values[field.id] }
            }
            var journal = edits
            if !changed.isEmpty || action != nil { journal.append(Edit(values: changed, action: action)) }
            let request = Request(input: .init(base: journal.isEmpty && (!preserveInput || pending.isEmpty) ? nil : page?.base, edits: journal))
            if saving {
                guard changes > 0, page?.fields.contains(where: invalid) == false else {
                    if let tab = page?.tabs.first(where: { $0.groups.contains { $0.fields.contains(where: invalid) } }) {
                        message = "Check the highlighted settings in " + tab.text + "."
                    } else { message = "Check the highlighted settings." }
                    return
                }
                _ = try await transport.send(.saveSettings(JSONEncoder().encode(["native": request])))
                guard !signedOut else { return }
                // Keep the mounted editor and scroll position until its replacement arrives.
                committed = true
                journal = []
            }
            let load = saving ? Request(input: .init(base: nil, edits: [])) : request
            var next: Screen.Settings
            do {
                let data = try await transport.send(.screen(JSONEncoder().encode(load)))
                guard !signedOut, statusRead == token else { return }
                // The server also uses "unavailable" to reject a stale journal.
                // Keep that draft in the editor so it can be retried or discarded.
                if load.input.base != nil, let response = try? JSONDecoder().decode([String: String].self, from: data),
                   response["presentation"] == "legacy", response["reason"] == "unavailable" {
                    throw LiveError.unavailable
                }
                if let reply = try? JSONDecoder().decode([String: String].self, from: data),
                   reply["presentation"] == "legacy", reply["reason"] == "disabled" {
                    incompatible.send()
                    throw LiveError.missing
                }
                next = try await Screen.Settings.decode(data)
                guard !signedOut, statusRead == token else { return }
            }
            // A background read leaves the editor enabled throughout transport and decoding.
            // Merge what is in the editor now, before replacing its field definitions.
            var local = preserveInput ? pending : [:]
            let base = page?.base ?? next.base
            if page == nil, let saved = localCache?.readLocal(LocalDraft.self, name: "settings-draft") {
                if saved.base == next.base {
                    if !saved.edits.isEmpty {
                        let restore = Request(input: .init(base: saved.base, edits: saved.edits))
                        let response = try await transport.send(.screen(JSONEncoder().encode(restore)))
                        next = try await Screen.Settings.decode(response)
                        guard !signedOut, statusRead == token else { return }
                    }
                    journal = saved.edits
                    local = saved.pending
                } else {
                    message = "Settings changed elsewhere. The previous draft no longer matches."
                }
            }
            guard (journal.isEmpty && local.isEmpty) || (base == next.base &&
                (action != nil || Set(changed.keys).union(local.keys).allSatisfy({ key in next.fields.contains { $0.id == key && $0.supported } })))
                else { throw LiveError.invalid }
            edits = next.changes == 0 ? [] : journal
            page = next
            values = Dictionary(uniqueKeysWithValues: next.fields.filter(\.supported).map { ($0.id, local[$0.id] ?? $0.initial) })
            if !next.tabs.contains(where: { $0.id == tab }) { tab = next.tabs.first?.id ?? "" }
            persist()
            if saving { message = "Settings saved." }
        } catch {
            guard !signedOut, statusRead == token else { return }
            if committed { clear() }
            if error as? LiveError == .revoked { message = "Session expired. Sign in again."; sessionExpired?() }
            else if committed { message = "Saved. Pull down to reload the settings." }
            else if case .testNotification = operation { message = "Couldn’t send the test notification." }
            else if changes > 0 { message = "Settings may have changed. Your edits are here. Retry or discard to reload." }
            else { message = "Couldn’t load settings. Pull down to retry." }
        }
    }

    private func clear() {
        draftWrite?.cancel()
        localCache?.writeLocal(nil as LocalDraft?, name: "settings-draft")
        page = nil
        values = [:]
        edits = []
        message = nil
    }

    func logout() {
        signedOut = true
        clear()
    }
}

// The settings API is an adapter for offered IDs, allowed choices and edits.
// Compose projects and their workflows independently of group order or copy.
public struct RepairCatalog {
    public typealias Group = Screen.Settings.Group
    public struct Watch: Identifiable {
        public let record: Group
        public let option: Screen.Form.Option
        public let field: Screen.Form.Field
        public let workflow: Workflow?
        public let enabled: Bool
        public var id: String { record.id }
        public var summary: String {
            guard !changed else { return enabled ? "Starts watching on save" : "Stops watching on save" }
            guard let workflow else { return record.detail ?? "" }
            if let error = workflow.error { return error }
            if let hold = workflow.hold { return hold }
            if !workflow.failedJobs.isEmpty { return workflow.failedJobs.joined(separator: ", ") }
            return [workflow.runNumber.map { "Run #\($0)" }, workflow.branch]
                .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        }
        public var changed: Bool {
            field.initial.split(separator: ",").contains(Substring(option.value)) != enabled
        }
        public var status: String {
            if changed { return enabled ? "Adding" : "Removing" }
            return workflow?.state ?? "Not checked"
        }
    }
    public struct Project: Identifiable {
        public let record: Group
        public let repository, branch: String?
        public let watches: [Watch]
        public var id: String { record.id }
        public var location: String {
            [repository, branch].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        }
        public var priority: Int { needsAttention ? 0 : repairing ? 1 : 2 }
        public var status: String? {
            let candidates = watches.map(\.status)
            return ["Check failed", "Failed", "Repair due", "Repairing", "Checking", "Removing", "Adding", "Not checked"]
                .first(where: candidates.contains) ?? candidates.first
        }
        public var needsAttention: Bool { watches.contains { $0.enabled && $0.workflow?.needsAttention == true } }
        public var repairing: Bool { watches.contains { $0.enabled && $0.workflow?.repairing == true } }
    }
    public let preferences: Group
    public let projects: [Project]
    public let history: [Group]
    public let remaining: [Group]
    public let workflowCount: Int

    @MainActor public init?(draft: SettingsDraft, state: LiveState?) {
        guard let groups = draft.page?.tabs.first(where: { $0.id == "repair" })?.groups,
              let preferences = groups.first(where: { $0.id == "repair" }) else { return nil }
        self.preferences = preferences
        let entries = groups.filter { $0.id.hasPrefix("repair.") && Int($0.id.dropFirst(7)) != nil }
            .sorted { $0.id.localizedStandardCompare($1.id) == .orderedAscending }
        let history = groups.filter { $0.id.hasPrefix("repair.history.") }
        self.history = history
        var handled: Set<String> = ["repair", "repair.history"]
        handled.formUnion(history.map(\.id))
        var offers = [Workflow.ID: Group]()
        for record in groups where record.id.hasPrefix("workflow.") {
            let data = Data(record.id.dropFirst("workflow.".count).utf8)
            guard let parts = try? JSONSerialization.jsonObject(with: data) as? [Any],
                  parts.count == 2, let file = parts[1] as? String else { continue }
            let project = parts[0] as? String ?? "#\(parts[0])"
            offers[.init(project: project, file: file)] = record
        }
        var projects = [Project]()
        for record in entries {
            let index = record.id.dropFirst(7)
            let key = "projects.\(index)."
            let tracker = draft.values[key + "tracker"]
            let field = record.fields.first { $0.id == record.id + ".workflows" }
            var watches = [Watch]()
            if let field {
                let selected = Set((draft.values[field.id] ?? field.initial).split(separator: ",").map(String.init))
                for option in field.options ?? [] {
                    var identity = Workflow.ID(project: tracker ?? "#\(index)", file: option.text)
                    if offers[identity] == nil && entries.count == 1 && tracker == nil,
                       let only = offers.keys.first(where: { $0.file == option.text }) { identity = only }
                    guard let offer = offers[identity] else { continue }
                    handled.insert(offer.id)
                    watches.append(Watch(record: offer, option: option, field: field,
                                         workflow: state?.workflows[identity], enabled: selected.contains(option.value)))
                }
            }
            handled.insert(record.id)
            projects.append(Project(record: record, repository: draft.values[key + "githubRepo"],
                                    branch: draft.values[key + "baseBranch"], watches: watches))
        }
        self.projects = projects
        workflowCount = projects.reduce(0) { $0 + $1.watches.filter(\.enabled).count }
        remaining = groups.filter { !handled.contains($0.id) }
    }
}
