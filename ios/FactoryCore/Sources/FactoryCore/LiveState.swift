import Foundation

public enum LiveSection: String, CaseIterable, Sendable {
    case epics, upNext, sessionTickets
}

public enum LiveError: Error, Equatable {
    case gap, invalid, unavailable, revoked, missing, readOnly
    case rejected(String)
}

// Section contents evolve independently of the installed binary. Keep unknown fields inert
// and preserve explicit null (a removed section) separately from an absent delta key.
public enum LiveValue: Decodable, Sendable, Equatable {
    case string(String), number(Double), bool(Bool), array([Self]), object([String: Self]), null

    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let text = try? value.decode(String.self) { self = .string(text) }
        else if let flag = try? value.decode(Bool.self) { self = .bool(flag) }
        else if let number = try? value.decode(Double.self) { self = .number(number) }
        else if let rows = try? value.decode([Self].self) { self = .array(rows) }
        else { self = .object(try value.decode([String: Self].self)) }
    }

    public subscript(key: String) -> Self? {
        if case .object(let fields) = self { return fields[key] }
        return nil
    }

    public var text: String? {
        if case .string(let value) = self { return value }
        return nil
    }
}

struct LiveFrame: Decodable, Sendable {
    let delta: Bool?
    let status: [String: LiveValue]
    let sessionMeta: [String: LiveValue]?
    let config: LiveValue?
    let version, now, runtimeName, runtimeShortName: String?
}

// A cheap stand-in for the sections a screen depends on. Two stamps are equal
// exactly when none of those sections, the configuration, the version or the
// request input changed between them.
public struct LiveStamp: Equatable, Sendable {
    var marks = [Int]()
    var version: String?
    var input: [String: String]?
    public init() {}
    public var isEmpty: Bool { marks.isEmpty && input == nil }
}

public struct LiveState: Sendable {
    public private(set) var status = [String: LiveValue]()
    public private(set) var config: LiveValue?
    public private(set) var workflows = [Workflow.ID: Workflow]()
    public private(set) var projectRuns = [String: [LiveRun]]()
    public private(set) var repairRuns = [String: Workflow.ID]()
    public private(set) var projectNames = [String: String]()
    private(set) var projectOrder = [String]()
    public func projectID(named name: String) -> String? { projectOrder.first { projectNames[$0] == name } }
    public private(set) var version, now, runtimeName, runtimeShortName: String?
    public var ticketKeyRevision: String? { status["ticketKeyRevision"]?.text }

    // One number per section, raised when that section's value changes. The
    // counter survives a snapshot, so a number never names two values.
    private var marks = [String: Int]()
    private var configMark = 0, statusMark = 0, clock = 0

    public func stamp(for fields: [String]?, input: [String: String]? = nil) -> LiveStamp {
        var stamp = LiveStamp()
        stamp.marks = (fields?.map { marks[$0] ?? 0 } ?? [statusMark]) + [configMark]
        stamp.version = version
        stamp.input = input
        return stamp
    }

    mutating func apply(_ frame: LiveFrame) throws {
        let before = status, earlier = config
        var next = self
        if frame.delta != true {
            next.status = [:]
            next.config = nil
            next.version = nil
            next.now = nil
            next.runtimeName = nil
            next.runtimeShortName = nil
        }
        if var metadata = frame.sessionMeta {
            guard case .array(let rows) = next.status["sessionTickets"]?["rows"],
                  metadata["total"] == .number(Double(rows.count)) else { throw LiveError.gap }
            metadata["rows"] = .array(rows)
            next.status["sessionTickets"] = .object(metadata)
        }
        next.status.merge(frame.status) { _, incoming in incoming }
        next.config = frame.config ?? next.config
        next.version = frame.version ?? next.version
        next.now = frame.now ?? next.now
        next.runtimeName = frame.runtimeName ?? next.runtimeName
        next.runtimeShortName = frame.runtimeShortName ?? next.runtimeShortName
        // Compare once here, and only what this frame could have changed: every
        // section of a snapshot, the named sections of a delta.
        var touched = Set(frame.status.keys)
        if frame.sessionMeta != nil { touched.insert("sessionTickets") }
        if frame.delta != true { touched.formUnion(before.keys) }
        var changed = false
        for key in touched where before[key] != next.status[key] {
            if key == "repairs" {
                let rows = next.status[key]?.elements.compactMap(Workflow.init) ?? []
                next.workflows = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            }
            if key == "jobs" {
                next.projectRuns = [:]
                next.repairRuns = [:]
                for value in next.status[key]?.elements ?? [] {
                    guard let id = value["projectId"]?.text, let run = LiveRun(value) else { continue }
                    if !run.terminal { next.projectRuns[id, default: []].append(run) }
                    if let file = value["repair"]?["workflow"]?.text {
                        next.repairRuns[run.id] = .init(project: id, file: file)
                    }
                }
            }
            next.clock += 1
            next.marks[key] = next.clock
            changed = true
        }
        if changed { next.statusMark = next.clock }
        if (frame.config != nil || frame.delta != true), earlier != next.config {
            next.clock += 1
            next.configMark = next.clock
            next.projectNames = [:]
            next.projectOrder = []
            for project in next.config?["projects"]?.elements ?? [] {
                if let id = project["trackerProjectId"]?.text, let name = project["name"]?.text ?? project["key"]?.text {
                    if next.projectNames[id] == nil { next.projectOrder.append(id) }
                    next.projectNames[id] = name
                }
            }
        }
        self = next
    }
}

// Each connection has its own sequence. A heartbeat also detects a missing final delta
// when no further changes are published. Pre-sequence servers fall back to state reads.
struct LiveStream {
    private var revision = 0

    mutating func parse(_ event: String) throws -> LiveFrame? {
        var kind = "", id: Int?, data = ""
        for line in event.split(separator: "\n") {
            if line.hasPrefix("event: ") { kind = String(line.dropFirst(7)) }
            if line.hasPrefix("id: ") { id = Int(line.dropFirst(4)) }
            if line.hasPrefix("data: ") { data += line.dropFirst(6) }
        }
        guard let id, id > 0 else { throw LiveError.gap }
        if kind == "heartbeat" {
            guard id <= revision else { throw LiveError.gap }
            return nil
        }
        guard kind == "state" else { throw LiveError.invalid }
        if id <= revision { return nil }
        guard id == revision + 1 else { throw LiveError.gap }
        let frame = try JSONDecoder().decode(LiveFrame.self, from: Data(data.utf8))
        guard (frame.delta == true) == (revision > 0) else { throw LiveError.gap }
        revision = id
        return frame
    }
}

public struct LiveRun: Decodable, Sendable, Identifiable {
    public let id, state, createdAt: String
    public let completedAt, dismissedAt, label, title, ticketKey, taskId: String?
    var terminal: Bool { state == "complete" || state == "dismissed" }

    init?(_ job: LiveValue) {
        guard let id = job["id"]?.text, let state = job["state"]?.text,
              let createdAt = job["createdAt"]?.text else { return nil }
        self.id = id
        self.state = state
        self.createdAt = createdAt
        completedAt = job["completedAt"]?.text
        dismissedAt = job["dismissedAt"]?.text
        label = job["label"]?.text
        title = job["title"]?.text
        ticketKey = job["ticketKey"]?.text
        taskId = job["taskId"]?.text
    }
}

extension Date {
    // JavaScript serializes milliseconds. Older projections can omit the fraction.
    public static func forgeTimestamp(_ value: String) -> Date? {
        value.wholeMatch(of: Date.ISO8601FormatStyle(includingFractionalSeconds: true))?.output
            ?? value.wholeMatch(of: Date.ISO8601FormatStyle())?.output
    }
}

struct RunHistory {
    private(set) var rows = [LiveRun]()
    private(set) var cursor: String?

    mutating func merge(_ data: Data) throws {
        struct Page: Decodable { let jobs: [LiveRun]; let cursor: String }
        if cursor == nil {
            rows = try JSONDecoder().decode([LiveRun].self, from: data)
            let dates = ISO8601DateFormatter()
            dates.formatOptions.insert(.withFractionalSeconds)
            cursor = rows.flatMap { [$0.createdAt, $0.completedAt, $0.dismissedAt] }
                .compactMap { $0 }.compactMap(Date.forgeTimestamp)
                .max().map(dates.string)
        } else {
            let page = try JSONDecoder().decode(Page.self, from: data)
            merge(page.jobs)
            cursor = page.cursor
        }
    }

    // Waiting and running can alternate without changing any cursor timestamp.
    // Preserve archived rows and never let an older stream snapshot reopen a completed run.
    mutating func mergeLive(_ section: LiveValue?) {
        if case .array(let jobs) = section { merge(jobs.compactMap(LiveRun.init)) }
    }

    private mutating func merge(_ jobs: [LiveRun]) {
        guard !jobs.isEmpty else { return }
        var byID = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for job in jobs {
            if byID[job.id]?.terminal == true && !job.terminal { continue }
            byID[job.id] = job
        }
        rows = byID.values.sorted { ($0.createdAt, $0.id) > ($1.createdAt, $1.id) }
    }
}

// Project IDs are stable across a rename or reorder. A workflow file is only
// unique within its project. Never attach CI results by display name.
public struct Workflow: Identifiable, Sendable {
    public struct ID: Hashable, Sendable {
        public let project, file: String
        public init(project: String, file: String) { self.project = project; self.file = file }
    }
    public let id: ID
    public let projectName, repository, branch: String
    public let conclusion, following, error, hold, lastJob: String?
    public let runNumber, followingNumber: Int?
    public let checked, cooldown, lastEnd: Date?
    public let failedJobs, unresolved: [String]
    public let repairing, due: Bool

    init?(_ row: LiveValue) {
        guard let project = row["projectId"]?.text, let file = row["workflow"]?.text,
              !project.isEmpty, !file.isEmpty else { return nil }
        id = ID(project: project, file: file)
        projectName = row["project"]?.text ?? project
        repository = row["repo"]?.text ?? ""
        branch = row["branch"]?.text ?? ""
        let run = row["finished"], next = row["following"], last = row["lastRepair"]
        runNumber = run?["id"]?.integer
        followingNumber = next?["id"]?.integer
        conclusion = run?["conclusion"]?.text
        following = next?["status"]?.text
        failedJobs = run?["failedJobs"]?.elements.compactMap(\.text) ?? []
        unresolved = last?["unrepaired"]?.elements.compactMap(\.text) ?? []
        error = row["checkError"]?.text
        hold = row["hold"]?.text
        repairing = row["repairing"] == .bool(true)
        due = row["pending"] == .bool(true)
        checked = row["checkedAt"]?.text.flatMap(Date.forgeTimestamp)
        cooldown = row["cooldownEndsAt"]?.text.flatMap(Date.forgeTimestamp)
        lastJob = last?["jobId"]?.text
        lastEnd = last?["endedAt"]?.text.flatMap(Date.forgeTimestamp)
    }

    public var state: String {
        if repairing { return "Repairing" }
        if error != nil { return "Check failed" }
        if due { return "Repair due" }
        if following != nil { return "Checking" }
        switch conclusion {
        case "success": return "Passing"
        case "failure", "timed_out", "startup_failure", "action_required": return "Failed"
        default: return conclusion?.replacingOccurrences(of: "_", with: " ").capitalized ?? "Not checked"
        }
    }

    public var needsAttention: Bool { error != nil || state == "Failed" || due }
}

private extension LiveValue {
    var elements: [LiveValue] {
        if case .array(let values) = self { return values }
        return []
    }
    var integer: Int? {
        if case .number(let value) = self { return Int(exactly: value) }
        return nil
    }
}
