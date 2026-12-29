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
        var directory = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
        try JSONEncoder().encode(self).write(to: file, options: [.atomic, .completeFileProtection])
    }
}
