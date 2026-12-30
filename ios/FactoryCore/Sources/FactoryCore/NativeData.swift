import Foundation

// Transport records and operation offers stop here. Both the original screen
// response and the data contract feed the same phone destinations.
extension Screen {
    public static func mobileTitle(_ route: String) -> String {
        switch route {
        case "/": "Now"
        case "/queue": "Queue"
        case "/runs": "Runs"
        case "/runs/:id": "Run"
        case "/ticket": "Ticket"
        case "/run-summary": "Run summary"
        case "/sources": "Sources"
        case "/activity": "Log"
        case "/controls": "Controls"
        case "/cleanup": "Worktrees"
        case "/start", "/start/new": "Start a run"
        default: "Forge"
        }
    }

    public static func domainTitle(_ id: String) -> String {
        switch id {
        case "sources": "Source settings"
        case "upstream": "Watched releases"
        case "sessions": "Session imports"
        case "triage": "Inbox"
        default: id.capitalized
        }
    }

    public enum DestinationData {
        case now(attention: [Section], work: [Section], queue: [Section], capacity: [Section])
        case backlog(plans: [Section], available: [Section], blocked: [Section])
        case epic(members: [Section], brief: [Section], comments: [Section])
        case epics([Section])
        case intake(reports: [Section], processing: [Section], resolved: [Section], sources: [Section])
        case imports([Section])
        case ticket(relationships: [Section], brief: [Section], attempts: [Section])
        case runs([Section])
        case attempt(progress: [Section], events: [Section], timing: [Section])
        case summary(counts: [Section], recent: [Section])
        case start([Section])
        case plan
        case controls(issues: [Section], switches: [Section], tools: [Row])
        case journal([Section])
        case storage(alerts: [Section], inventory: [Section], history: [Section])
        case folder(identity: [Section], checks: [Section], files: [Section])
        case unavailable
    }

    // The buckets below are stable data identities, not labels or positions.
    // A server may shuffle its collections without moving a single task.
    public func destinationData(in records: [Section], inspecting: Bool, epic: Bool, editingPlan: Bool,
                                projectOrder: [String] = []) -> DestinationData {
        func take(_ names: String...) -> [Section] {
            names.flatMap { name in
                records.filter { $0.role == name }.sorted { $0.id.localizedStandardCompare($1.id) == .orderedAscending }
            }
        }
        switch route {
        case "/":
            return .now(attention: take("needs", "requests"), work: take("working", "ci"),
                        queue: take("mine"), capacity: take("capacity"))
        case "/queue" where editingPlan: return .plan
        case "/queue" where epic || records.contains(where: { $0.id == "members" }):
            return .epic(members: take("members"), brief: take("notes"), comments: take("discussion"))
        case "/queue" where records.contains(where: { $0.role == "group" }):
            let order = groupsByProject ? projectOrder : ["Pinned", "Running", "Queued", "Ready", "Can’t start", "Blocked"]
            let groups = records.filter { $0.role == "group" }
            // A stable sort keeps the original order while the catalog loads.
            return .epics(groups.sorted { $0.epicRank(order) < $1.epicRank(order) })
        case "/queue" where records.contains(where: { ["sessions", "reports"].contains($0.id) }):
            return .imports(take("sessions", "reports", "requests"))
        case _ where route == "/sources" || (route == "/queue" && records.contains(where: {
            ["inboxes", "needs", "matched", "history", "working"].contains($0.id)
        })):
            return .intake(reports: take("needs", "requests"), processing: take("working"),
                           resolved: take("matched", "history"), sources: take("inboxes"))
        case "/queue":
            return .backlog(plans: take("mine", "requests"), available: take("next", "manual"), blocked: take("held"))
        case "/ticket":
            return .ticket(relationships: take("inbox", "facts", "waits", "blocks", "source", "epic"),
                           brief: take("description", "acceptance"), attempts: take("runs"))
        case "/runs": return .runs(take("runs"))
        case "/runs/:id": return .attempt(progress: take("progress", "details"), events: take("events"), timing: take("timing"))
        case "/run-summary": return .summary(counts: take("totals", "attention"), recent: take("recent"))
        case "/start", "/start/new": return .start(take("requests", "held"))
        case "/controls":
            return .controls(issues: take("issues", "requests"), switches: take("automation"),
                             tools: take("destinations").flatMap(\.visibleRows))
        case "/activity": return .journal(take("events"))
        case "/cleanup" where inspecting:
            return .folder(identity: take("folder"), checks: take("checks"), files: take("details"))
        case "/cleanup": return .storage(alerts: take("alerts"), inventory: take("list"), history: take("history"))
        default: return .unavailable
        }
    }
}

extension Screen {
    public var groupsByProject: Bool {
        let order = filters?.fields.first { $0.key == "order" }?.selected.first
        return order == nil || order == "project"
    }
}

extension Screen.Section {
    public var epicProject: String? {
        guard role == "group", !isEpicTail else { return nil }
        return String(id.dropFirst(6))
    }

    public var isEpicTail: Bool { id == "group-Finished" || id == "group-No project" }

    fileprivate func epicRank(_ order: [String]) -> Int {
        if id == "group-Finished" { return order.count + 2 }
        if id == "group-No project" { return order.count + 1 }
        return order.indexOf(epicProject ?? "")
    }

    public var role: String {
        if id.hasPrefix("group-") { return "group" }
        let stem = id.reversed().drop(while: { $0.isNumber }).reversed()
        let key = String(stem)
        return key.hasSuffix("-") ? String(key.dropLast()) : key
    }

    private var inventorySummary: String {
        var counts = [String: Int]()
        for row in visibleRows {
            if let status = row.storageState ?? row.metadata?.components(separatedBy: " · ").last {
                counts[status, default: 0] += 1
            }
        }
        let result = ["Unused", "In use", "Blocked", "Retrying", "Deleted"].compactMap { state in
            counts[state].map { "\($0) " + state.lowercased() }
        }
        return result.isEmpty ? "Inventory" : result.joined(separator: " · ")
    }

    public var mobileHeading: Screen.Heading {
        let title: String = switch role {
        case "group": String(id.dropFirst(6))
        case "needs": "Needs you"
        case "ci": "CI and review"
        case "mine": "Your queue"
        case "next": "Up next"
        case "manual": "Manual only"
        case "held": "Held"
        case "facts": "Status"
        case "waits": "Waits on"
        case "source": "Source report"
        case "acceptance": "Acceptance criteria"
        case "members": "Tickets"
        case "progress": "Run details"
        case "events": "Timeline"
        case "totals": "All runs"
        case "recent": "Recent runs"
        case "alerts": "Inventory"
        case "list": inventorySummary
        case "folder": "Worktree"
        case "details": "Files and owners"
        case "history": "History"
        case "inboxes": "Inboxes"
        case "members.done", "members.needs", "members.working", "members.held", "members.next": heading?.text ?? "Tickets"
        default: role.capitalized
        }
        let counted = ["group", "needs", "working", "ci", "mine", "next", "manual", "held", "members", "discussion", "matched", "issues"]
        let count = role == "group" ? visibleRows.filter { $0.id.hasPrefix("epic:") }.count : visibleRows.count
        let label = counted.contains(role) ? title + " · " + String(count) : title
        let symbol: String? = switch id {
        case "group-Finished": "checkmark.circle"
        case "group-No project": "tray"
        default: role.hasPrefix("members.") ? heading?.symbol : nil
        }
        return Screen.Heading(text: label, symbol: symbol, buttons: heading?.buttons, menu: heading?.menu)
    }
}

extension Screen {
    public var mobileOrigins: [Destination]? {
        let keys = route == "/sources" ? ["triage", "discovery", "upstream", "sessions"] :
            ["next", "epics", "sessions", "reports", "inbox"]
        return views?.sorted { keys.indexOf($0.id) < keys.indexOf($1.id) }
    }
}

extension Array where Element == String {
    fileprivate func indexOf(_ key: String) -> Int { firstIndex(of: key) ?? count }
}

extension Screen.Form {
    public var mobileFields: [Field] {
        let keys = ["project", "tickets", "answer", "afterPlanId", "provider", "model", "limits",
                    "query", "state", "order", "appearance", "palette"]
        return fields.sorted { keys.indexOf($0.id) < keys.indexOf($1.id) }
    }
}

extension Screen.Settings {
    public enum Domain {
        case projects, models, limits, delivery, sources, discovery, sessions, inbox, watches, tokens, repair
        case other
    }
}

extension Screen.Settings.Tab {
    public var domain: Screen.Settings.Domain {
        switch id {
        case "projects": .projects
        case "models": .models
        case "limits": .limits
        case "notifications": .delivery
        case "sources": .sources
        case "discovery": .discovery
        case "sessions": .sessions
        case "triage": .inbox
        case "upstream": .watches
        case "tokens": .tokens
        case "repair": .repair
        default: .other
        }
    }
    public var records: [Screen.Settings.Group] {
        groups.filter { $0.parent == nil }.sorted { $0.id.localizedStandardCompare($1.id) == .orderedAscending }
    }
}

extension Screen.Settings.Group {
    public var mobileFields: [Screen.Form.Field] {
        let order: [String]
        switch id.split(separator: ".").first {
        case "projects": order = ["name", "enabled", "githubRepo", "baseBranch", "runtime", "repoPath", "workspace",
                                   "tracker", "key", "readyStatuses", "doneStatuses", "rank", "limit", "customRank", "customLimit"]
        case "cowtail": order = ["needsYou", "failed", "providerAuth", "quotaHold", "noPr", "finished", "epicCompleted",
                                  "intakeNeedsYou", "intakeProblems", "intakeHeld", "intakePromoted", "intake"]
        case "models": order = ["name", "provider", "model", "automatic", "difficulty"]
        case "watch": order = ["project", "repo", "name", "prereleases", "firstBase", "custom", "checkMinutes"]
        case "schedule": order = ["on", "on.date", "off", "off.date"]
        case "timing": order = ["pollSeconds", "idleMinutes", "monitoringTimeoutMinutes", "quota.maxAgeSeconds",
                                "holdEpicTicketsUntilStarted", "maxWaitingPRs", "maxValidating"]
        case "quota": order = ["reserve", "floor", "reset"]
        case "discovery": order = ["emptyCooldownHours", "promptFile"]
        case "upstream": order = ["checkMinutes", "promptFile"]
        case "repair": order = ["enabled", "checkMinutes", "cooldownMinutes", "promptFile"]
        default: order = []
        }
        func rank(_ field: Screen.Form.Field) -> Int {
            order.indexOf(field.id.hasPrefix(id + ".") ? String(field.id.dropFirst(id.count + 1)) : field.id)
        }
        return fields.sorted { rank($0) < rank($1) }
    }
}

extension Screen.Row {
    public var awaitingDecision: Bool {
        if let state = facts?.state { return state == "waiting" }
        return status?.text == "Needs you"
    }
    public var storageState: String? {
        switch facts?.category {
        case "ready": "Unused"
        case "attention": "Blocked"
        case "protected": "In use"
        case "gone": "Deleted"
        case "retrying": "Retrying"
        default: nil
        }
    }
}

extension Screen.Entry {
    public static func mobileTabs(_ enabled: [Self]) -> [Self] {
        let tabs = [("/", "house"), ("/queue", "checklist"), ("/runs", "play.circle"),
                    ("/sources", "tray"), ("/controls", "slider.horizontal.3")]
        return tabs.compactMap { path, icon in
            guard enabled.contains(where: { $0.route == path && $0.valid }) else { return nil }
            return Self(route: path, text: Screen.mobileTitle(path), symbol: icon)
        }
    }
}
