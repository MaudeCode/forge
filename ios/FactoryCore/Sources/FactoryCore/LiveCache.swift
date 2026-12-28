import CryptoKit
import Foundation

// Persist the receipt, never the command, confirmation, session or arbitrary result payload.
public struct LiveOperation: Codable, Identifiable, Equatable, Sendable {
    public enum State: String, Codable, Sendable { case pending, running, uncertain, failed, done }
    public let id: UUID
    public let subjectID: String
    public let ticketKeyRevision: String?
    public fileprivate(set) var state: State = .pending
    public fileprivate(set) var code: Int?
    public fileprivate(set) var jobID: String?
    public fileprivate(set) var reason: String?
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
        state = reply.state
        code = reply.result?.code
        jobID = reply.result?.data?["jobId"]?.text ?? jobID
        reason = reply.result?.data?["reason"]?.text
    }

    mutating func missing() {
        if !settled { state = .uncertain }
    }

    mutating func reject(_ reason: String) {
        guard !settled else { return }
        state = .failed
        self.reason = reason
    }
}

struct LiveCache: Codable {
    var waiting: Int?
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
