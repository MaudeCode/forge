import CryptoKit
import Foundation

// Persist the receipt, never the command, confirmation, session or arbitrary result payload.
public struct LiveOperation: Codable, Identifiable, Equatable, Sendable {
    public enum State: String, Codable, Sendable { case queued, pending, running, uncertain, failed, done }
    public let id: UUID
    public let subjectID: String
    public let ticketKeyRevision: String?
    public internal(set) var state: State = .pending
    public fileprivate(set) var code: Int?
    public fileprivate(set) var jobID: String?
    public fileprivate(set) var reason: String?
    var item: Screen.Decision.Item?
    var route: String?
    var order: Int?
    var batch: UUID?
    public internal(set) var origin: String?
    public var needsAttention: Bool { (state == .queued && reason != nil) || state == .failed || state == .uncertain || (code ?? 0) != 0 || reason == "blocked-ticket-plan-required" }
    var succeeded: Bool { state == .done && !needsAttention }
    var absent: Bool?
    public var retryable: Bool { state == .queued || (state == .uncertain && absent == true) }
    public var dismissible: Bool { settled || state == .uncertain }
    var settled: Bool { state == .done || state == .failed }

    mutating func accept(_ data: Data) throws {
        struct Receipt: Decodable {
            struct Result: Decodable { let code: Int; let data: LiveValue? }
            let id: UUID
            let state: State
            let result: Result?
        }
        let reply = try JSONDecoder().decode(Receipt.self, from: data)
        guard reply.id == id else { throw LiveError.invalid }
        if settled { return }
        guard reply.state != .queued else { throw LiveError.invalid }
        absent = nil
        state = reply.state
        if settled { item = nil }
        code = reply.result?.code
        jobID = reply.result?.data?["jobId"]?.text ?? jobID
        reason = reply.result?.data?["reason"]?.text
    }

    mutating func pauseStart(_ paused: Bool) {
        guard state == .queued else { return }
        reason = paused ? "start-paused" : nil
    }

    mutating func missing() {
        if !settled { state = .uncertain; absent = true }
    }

    mutating func reject(_ reason: String) {
        guard !settled else { return }
        state = .failed
        item = nil
        self.reason = reason
    }
}

struct LiveCache: Codable {
    var waiting: Int?
    var queueKeys: [String]?
    var startDraft: [String: String]?
    var recentProjects: [String]?
    var epicProjectOrder: [String]?
    // Preserve the existing installed-session key from the first Epics build.
    var sectionFolds: [String: Bool]?
    var epicFolds: [String: Bool]?
    var tabAddresses: [String: String]?
    var runs = [String: String]()
    var operations = [UUID: LiveOperation]()

    mutating func update(_ jobs: [LiveValue]) {
        runs.removeAll(keepingCapacity: true)
        for job in jobs {
            guard let id = job["id"]?.text, id.wholeMatch(of: #/[a-zA-Z0-9_-]{1,128}/#) != nil,
                  let state = job["state"]?.text,
                  ["dispatching", "running", "waiting", "complete", "dismissed"].contains(state) else { continue }
            runs[id] = state
        }
        waiting = runs.values.count { $0 == "waiting" }
    }

    // Forge exposes no stable account ID. A host and installed session are a narrower boundary.
    static func file(_ directory: URL, dashboard: Dashboard, cookie: HTTPCookie) -> URL {
        let scope = [dashboard.origin.absoluteString, cookie.name, cookie.value].joined(separator: "\u{0}")
        let key = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appending(path: key + ".json")
    }

    static func read(_ file: URL) throws -> Self {
        do { return try JSONDecoder().decode(Self.self, from: Data(contentsOf: file)) }
        catch CocoaError.fileReadNoSuchFile { return Self() }
    }

    func save(_ file: URL) throws {
        try Self.write(JSONEncoder().encode(self), to: file)
    }

    static func write(_ data: Data, to file: URL) throws {
        var directory = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
        try data.write(to: file, options: [.atomic, .completeFileProtection])
    }
}

// The receipt journal has a different privacy and durability contract. Keep
// one encrypted, replaceable display document per root beside that journal.
struct LiveTabCache: Sendable {
    struct Preview: Sendable {
        let address: String
        let page: Screen
        let epicKeys: [String: String]
    }

    private static let io = DispatchQueue(label: "Forge.tabPreviews", qos: .utility)
    private static let routes = ["/", "/queue", "/runs", "/sources", "/controls"]
    // Only fixed, read-only destinations may be warmed. Never treat filter
    // text, detail addresses or server-supplied paths as file names.
    static let queueSections = ["next": "", "epics": "view=epics", "sessions": "origin=sessions",
                                "reports": "origin=reports", "inbox": "origin=inbox"]

    static func slot(_ route: String, _ address: String) -> String {
        guard route == "/queue" else { return route }
        if address.isEmpty { return route }
        return "/queue-" + (queueSections.first { $0.value == address }?.key ?? "filtered")
    }

    private static var slots: [String] {
        routes + queueSections.values.filter { !$0.isEmpty }.map { slot("/queue", $0) } + ["/queue-filtered"]
    }

    private static let limit = 128 * 1024
    private let directory: URL
    private let key: SymmetricKey

    init(file: URL, cookie: HTTPCookie) {
        directory = file.deletingPathExtension().appendingPathExtension("tabs")
        key = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: Data(cookie.value.utf8)),
                                      salt: Data(file.lastPathComponent.utf8),
                                      info: Data("Forge tab previews v1".utf8), outputByteCount: 32)
    }

    static func address(_ route: String, _ input: [String: String]) -> String? {
        guard routes.contains(route), input["review"] == nil, input["id"] == nil,
              (input["offset"] ?? "0") == "0", (input["expanded"] ?? "").isEmpty,
              input["edit"] == nil, input["tickets"] == nil else { return nil }
        let query = input["address"] ?? ""
        guard query.utf16.count <= 4096, let parts = URLComponents(string: route + "?" + query),
              !(parts.queryItems ?? []).contains(where: { ["ticket", "epic", "open"].contains($0.name) })
        else { return nil }
        return query
    }

    private func file(_ route: String) -> URL {
        directory.appending(path: route == "/" ? "now" : String(route.dropFirst()))
    }

    // Copy only visible values. No links, menus, drafts, filters, switches,
    // command targets, pending requests, or server revisions go to disk.
    private static func display(_ row: Screen.Row, id: String) -> [String: Any] {
        var values: [String: Any] = ["id": id, "text": String(row.text.prefix(512))]
        if let key = row.key, Screen.Link.ticketPath(key) != nil { values["key"] = key }
        if let detail = row.detail, row.id != "connection" { values["detail"] = String(detail.prefix(512)) }
        if let status = row.status { values["status"] = ["text": status.text, "tone": status.tone] }
        if let enabled = row.enabled { values["status"] = ["text": enabled ? "On" : "Paused", "tone": enabled ? "ok" : "neutral"] }
        if let time = row.metadata, Date.forgeTimestamp(time) != nil { values["metadata"] = time }
        if let provider = row.provider { values["provider"] = provider }
        if let attention = row.attention { values["attention"] = String(attention.prefix(256)) }
        return values
    }

    private static func encode(_ page: Screen, address: String, epicKeys: [String: String],
                               projectOrder: [String]) throws -> Data {
        var remaining = 40
        var sections = [[String: Any]]()
        // Collection order differs between the installed and data protocols.
        // Give decisions priority over inventory and completed work.
        let order = ["needs", "issues", "automation", "mine", "working", "ci", "next", "manual", "held"]
        let ordered: [Screen.Section]
        if page.route == "/queue", case .epics(let groups) = page.destinationData(
            in: page.sections, inspecting: false, epic: false, editingPlan: false, projectOrder: projectOrder
        ) {
            ordered = groups
        } else {
            ordered = page.sections.sorted {
                (order.firstIndex(of: $0.id) ?? order.count) < (order.firstIndex(of: $1.id) ?? order.count)
            }
        }
        for section in ordered where remaining > 0 && !["requests", "capacity"].contains(section.id) {
            let rows = section.visibleRows.prefix(remaining).enumerated().compactMap { index, row -> [String: Any]? in
                guard row.kind != "markdown", !row.id.hasSuffix("-empty") else { return nil }
                let role: String
                if row.link?.path?.hasPrefix("/runs/") == true { role = "run" }
                else if row.link?.path?.hasPrefix("/queue?epic=") == true { role = "epic" }
                else { role = "row" }
                return display(row, id: "saved-\(role)-\(sections.count)-\(index)")
            }
            if !rows.isEmpty {
                // Compute counts from the full list, before applying the display budget.
                sections.append(["id": section.id, "heading": ["text": section.mobileHeading.text], "rows": rows])
                remaining -= rows.count
            }
        }
        var document: [String: Any] = [
            "route": page.route, "version": 1, "presentation": "native", "layout": "list",
            "panel": ["text": Screen.mobileTitle(page.route)], "requires": [String](),
            "revision": "saved", "state": "ready", "sections": sections,
            "savedAddress": address, "savedAt": Date().timeIntervalSince1970
        ]
        // The first paint can precede the live project catalog. Keep the
        // section-to-project mapping with its encrypted display snapshot.
        if page.route == "/queue", let views = page.mobileOrigins {
            document["views"] = views.compactMap { view -> [String: Any]? in
                guard queueSections[view.id] == view.address else { return nil }
                var item: [String: Any] = ["id": view.id, "address": view.address, "text": view.text]
                if let count = view.count { item["count"] = count }
                return item
            }
        }
        if !epicKeys.isEmpty {
            document["epicKeys"] = epicKeys.filter { key, _ in sections.contains { $0["id"] as? String == key } }
        }
        if let head = page.head, head.supported {
            document["head"] = display(head, id: head.id == "summary" ? "summary" : "saved")
        }
        if let message = page.message { document["message"] = String(message.prefix(512)) }
        return try JSONSerialization.data(withJSONObject: document)
    }

    // These small, login-scoped records must survive a cold launch but must
    // never become defaults for a different installation or account.
    func writeLocal<T: Encodable & Sendable>(_ value: T?, name: String) {
        Self.io.async {
            let path = file("/" + name)
            guard let value else { try? FileManager.default.removeItem(at: path); return }
            do {
                let data = try JSONEncoder().encode(value)
                guard data.count <= Self.limit,
                      let sealed = try AES.GCM.seal(data, using: key, authenticating: Data(name.utf8)).combined else {
                    throw LiveError.invalid
                }
                try LiveCache.write(sealed, to: path)
            } catch { try? FileManager.default.removeItem(at: path) }
        }
    }

    func readLocal<T: Decodable>(_ type: T.Type, name: String) -> T? {
        Self.io.sync {
            guard let sealed = try? Data(contentsOf: file("/" + name)), sealed.count <= Self.limit + 64,
                  let box = try? AES.GCM.SealedBox(combined: sealed),
                  let data = try? AES.GCM.open(box, using: key, authenticating: Data(name.utf8)) else { return nil }
            return try? JSONDecoder().decode(type, from: data)
        }
    }

    func save(_ page: Screen, address: String, epicKeys: [String: String], projectOrder: [String]) {
        Self.io.async {
            let path = file(Self.slot(page.route, address))
            do {
                let data = try Self.encode(page, address: address, epicKeys: epicKeys, projectOrder: projectOrder)
                guard data.count <= Self.limit, let sealed = try AES.GCM.seal(data, using: key,
                    authenticating: Data(page.route.utf8)).combined else { throw LiveError.invalid }
                try LiveCache.write(sealed, to: path)
            } catch {
                // A disposable preview must never block a live response.
                try? FileManager.default.removeItem(at: path)
            }
        }
    }

    func load() async -> [String: Preview] {
        await withCheckedContinuation { continuation in
            Self.io.async {
                var result = [String: Preview]()
                for slot in Self.slots {
                    let route = slot.hasPrefix("/queue-") ? "/queue" : slot
                    let path = file(slot)
                    guard let size = try? path.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                          size <= Self.limit + 64 else { continue }
                    do {
                        let box = try AES.GCM.SealedBox(combined: Data(contentsOf: path))
                        let data = try AES.GCM.open(box, using: key, authenticating: Data(route.utf8))
                        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                              let address = json["savedAddress"] as? String,
                              let time = json["savedAt"] as? Double else { throw LiveError.invalid }
                        var page = try Screen.decode(data, route: route)
                        page.savedAt = Date(timeIntervalSince1970: time)
                        let keys = json["epicKeys"] as? [String: String] ?? [:]
                        result[Self.slot(route, address)] = Preview(address: address, page: page, epicKeys: keys)
                    } catch CocoaError.fileReadNoPermission { continue }
                    catch { try? FileManager.default.removeItem(at: path) }
                }
                continuation.resume(returning: result)
            }
        }
    }

    func discard(_ route: String? = nil) {
        Self.io.sync {
            if let route, !Self.routes.contains(route) { return }
            guard let route else { try? FileManager.default.removeItem(at: directory); return }
            for slot in Self.slots where slot == route || slot.hasPrefix(route + "-") {
                try? FileManager.default.removeItem(at: file(slot))
            }
        }
    }
}
