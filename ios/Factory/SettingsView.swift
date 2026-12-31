import Combine
import FactoryCore
import SwiftUI

struct LiveSettingsView: View {
    @ObservedObject var live: LiveStore
    let view: SettingsView
    private static let observed = ["discovery", "upstreams", "repairs", "milestones", "sessionTickets", "triageReports", "streams", "jobs"]

    private var revision: LiveStamp { live.state.stamp(for: Self.observed) }

    var body: some View {
        view.onChange(of: revision) { _, _ in
            guard live.canWrite, live.settings.page != nil else { return }
            Task { await live.settings.perform(.status) }
        }
    }
}

extension Screen.Settings.Tab {
    // Projects also owns the bare /settings alias. Use the specific link so
    // the chosen section survives a reorder in the server catalog.
    var controlPath: String? {
        let paths = self.paths ?? []
        return paths.first { $0.hasPrefix("/settings/") && Dashboard.isPagePath($0) }
            ?? paths.first { $0 == "/settings" }
    }

    var controlSymbol: String { ForgeSections<Self>.symbol(id) }
}

// The same destinations are shortcuts on Controls and a list beside a wide
// editor. Observe the shared draft here so its catalog can arrive independently.
struct ControlLinks: View {
    @ObservedObject var draft: SettingsDraft
    var tools = [Screen.Row]()
    var selection: String?
    var online = true
    var workspace: LiveState?
    let open: (String) -> Void
    let browser: (String) -> Void
    let copy: (String) -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    @State private var requested = false
    @State private var reviewingDraft = false
    @State private var discardingDraft = false
    private var sidebar: Bool { selection != nil }

    var body: some View {
        VStack(spacing: 4) {
            if !sidebar && draft.changes > 0 {
                Button { reviewingDraft = true } label: {
                    HStack {
                        Label("Unsaved changes · " + draft.changedItems.joined(separator: ", "), systemImage: "pencil.circle")
                        Spacer()
                        Image(systemName: "chevron.forward")
                    }
                    .font(.subheadline.weight(.medium)).padding(8).frame(minHeight: 44).contentShape(Rectangle())
                }
                .disabled(draft.busy || !online)
                .confirmationDialog("Review unsaved settings", isPresented: $reviewingDraft, titleVisibility: .visible) {
                    Button("Save all changes") { Task { await draft.perform(.save) } }
                    Button("Discard all changes", role: .destructive) { discardingDraft = true }
                    Button("Keep editing", role: .cancel) {}
                } message: { Text(draft.changedItems.joined(separator: ", ")) }
                .alert("Discard all unsaved settings?", isPresented: $discardingDraft) {
                    Button("Discard changes", role: .destructive) { Task { await draft.perform(.discard) } }
                    Button("Cancel", role: .cancel) {}
                }
            }
            // Reserve the grid while fetching its first catalog. Never put
            // a temporary Settings button where a different shortcut will land.
            if !sidebar && online && draft.page == nil && (!requested || draft.busy) {
                ProgressView("Loading controls").frame(maxWidth: .infinity, minHeight: 206)
            } else {
                links
            }
        }
        .task(id: online) {
            guard online, !sidebar, draft.page == nil else { return }
            await draft.perform(.status)
            requested = true
        }
    }

    static func toolSymbol(_ symbol: String?, path: String) -> String {
        path == "/cleanup" ? "externaldrive" : ScreenView.symbol(symbol)
    }

    private var links: some View {
        let tabs = draft.page?.tabs.filter { $0.controlPath != nil } ?? []
        let columns = sidebar || typeSize.isAccessibilitySize ? 1 : 2
        let order = ["projects", "repair", "models", "limits", "sources", "notifications", "tokens"]
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: columns), spacing: 4) {
            ForEach(tabs.sorted { (order.firstIndex(of: $0.id) ?? order.count) < (order.firstIndex(of: $1.id) ?? order.count) }) { tab in
                if let path = tab.controlPath {
                    link(tab.text, symbol: tab.controlSymbol, path: path, selected: selection == tab.id, summary: subtitle(tab))
                }
            }
            ForEach(tools) { item in
                if let path = item.link?.path, path != "/settings" || tabs.isEmpty {
                    link(item.text, symbol: Self.toolSymbol(item.symbol, path: path), path: path)
                }
            }
        }
        .buttonStyle(.plain)
    }

    private func subtitle(_ tab: Screen.Settings.Tab) -> String? {
        guard !sidebar else { return nil }
        switch tab.id {
        case "projects", "models":
            let items = tab.groups.filter { $0.order == tab.id }
            let key = tab.id == "models" ? ".automatic" : ".enabled"
            let enabled = items.filter { draft.values[$0.id + key] == "true" }.count
            return "\(enabled) of \(items.count) automatic"
        case "repair":
            let workflows = workspace?.workflows.values
            let problems = workflows?.filter(\.needsAttention).count ?? 0
            if problems > 0 { return "\(problems) need attention" }
            let running = workflows?.filter(\.repairing).count ?? 0
            if running > 0 { return "\(running) repairing" }
            let count = tab.groups.filter { $0.id.hasPrefix("workflow.") }.count
            return count == 1 ? "1 workflow" : "\(count) workflows"
        case "limits": return "Schedule & capacity"
        case "notifications": return "Event delivery"
        case "sources": return "Intake & releases"
        case "tokens": return "Client access"
        default: return nil
        }
    }

    private func link(_ text: String, symbol: String, path: String, selected: Bool = false, summary: String? = nil) -> some View {
        Button { if !selected { open(path) } } label: {
            HStack(spacing: 8) {
                Image(systemName: symbol)
                    .font(.body.weight(.medium)).foregroundStyle(.tint)
                    .frame(width: 22).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: text).font(.subheadline.weight(.medium))
                    if let summary {
                        Text(verbatim: summary).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, sidebar ? 10 : 4)
            .frame(maxWidth: .infinity, minHeight: sidebar ? 46 : 58)
            .background(selected ? Color.accentColor.opacity(0.18) : .clear, in: RoundedRectangle(cornerRadius: 12))
            .contentShape(Rectangle())
        }
        .accessibilityLabel(text)
        .accessibilityValue(summary ?? "")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .help(text)
        .screenMenu([], includeLinks: true) { _, _ in
            Button("Open in browser", systemImage: "safari") { browser(path) }
            Button("Copy link", systemImage: "link") { copy(path) }
        }
    }
}

struct SettingsView: View {
    typealias Group = Screen.Settings.Group
    @ObservedObject var draft: SettingsDraft
    var tokens: TokenAccess?
    var live: LiveStore?
    var address: String?
    var pushed = false
    var editorID: String?
    var pushEditor: ((String, String) -> Void)?
    var close: (() -> Void)?
    var onTabChange: ((String) -> Void)?
    var browser: (String) -> Void = { _ in }
    var copyLink: (String) -> Void = { _ in }
    let open: (String) -> Void
    @FocusState private var typing: String?
    @State private var review: LiveStore.ActionConfirmation?
    @State private var receipt: AnyCancellable?
    @State private var submitting = false
    @State private var result: String?
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var presentedEditor: Group?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var ordering = false
    @State private var confirm: Screen.Command?
    @State private var leaving = false
    @State private var discarding = false
    @State private var reviewingChanges = false
    @State private var dragID = UUID().uuidString

    @State private var selectedPath: String?
    @State private var inspected = [String]()
    @Environment(\.toolbarPosture) private var posture
    @State private var wide = false

    // Settings and Sources share unsaved edits, but each navigation stack
    // owns the section it displays.
    private var sectionID: String {
        let id = draft.section(for: selectedPath ?? address) ?? draft.tab
        return sections.first { $0.id == id }?.id ?? sections.first?.id ?? ""
    }

    private func selectTab(_ id: String) {
        draft.tab = id
        if let tab = draft.page?.tabs.first(where: { $0.id == id }), let path = tab.controlPath ?? tab.paths?.first {
            selectedPath = path
            onTabChange?(path)
        }
    }

    private var currentTab: Screen.Settings.Tab? { sections.first { $0.id == sectionID } }
    private var active: Group? { currentTab?.groups.first { $0.id == editorID } }

    private func editItem(_ id: String) {
        guard !ordering, let tab = currentTab, let item = tab.groups.first(where: { $0.id == id }) else { return }
        if wide, editorID == nil {
            withAnimation(reduceMotion ? nil : .snappy) { inspected = [id] }
        } else if let pushEditor, let path = tab.controlPath ?? tab.paths?.first {
            pushEditor(path, id)
        } else {
            presentedEditor = item
        }
    }

    private var sources: Bool { address?.hasPrefix("/sources") == true }

    private var direct: Bool { !sources && close != nil }

    private var sections: [Screen.Settings.Tab] {
        let tabs = draft.page?.tabs ?? []
        guard sources else { return tabs.filter { $0.paths == nil || $0.controlPath != nil } }
        // The Inbox projection and the settings catalog list the same pages
        // in different orders. Keep each control in the same place.
        let order = ["triage", "discovery", "upstream", "sessions"]
        return tabs.filter { $0.paths?.contains { $0.hasPrefix("/sources") } == true }
            .sorted { (order.firstIndex(of: $0.id) ?? order.count) < (order.firstIndex(of: $1.id) ?? order.count) }
    }

    var body: some View {
        VStack(spacing: 0) {
            let current = direct || editorID != nil ? nil : currentTab
            ScreenHeader(heading: title, actions: header, scene: sources ? "/sources" : "/settings", commands: close == nil ? nil : toolbarItems,
                         title: name + (current.map { " · " + $0.text } ?? ""), section: current?.text)
            HStack(spacing: 0) {
                if editorID == nil && direct && wide && sections.count > 1 {
                    ScrollView {
                        ControlLinks(draft: draft, selection: sectionID, open: { path in
                            if let id = draft.section(for: path) { selectTab(id) }
                        }, browser: browser, copy: copyLink)
                        .padding(10)
                    }
                    .frame(width: 204)
                    .disabled(draft.busy || submitting)
                    Divider()
                }
                editor
                    .frame(maxWidth: inspected.isEmpty ? .infinity : (wide ? 295 : 0))
                    .clipped().accessibilityHidden(!wide && !inspected.isEmpty)
                if let id = inspected.last, let tab = currentTab {
                    Divider()
                    inspection(id, in: tab)
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                }
            }
            .onGeometryChange(for: Bool.self) { $0.size.width >= 600 && !typeSize.isAccessibilitySize } action: { wide = $0 }
            .confirmationDialog("Leave with unsaved settings?", isPresented: $leaving, titleVisibility: .visible) {
                Button("Keep draft and close") { leave() }
                Button("Keep editing", role: .cancel) {}
            }
            .confirmationDialog("Discard unsaved changes?", isPresented: $discarding, titleVisibility: .visible) {
                Button("Discard changes", role: .destructive) { run(.discard) }
            }
            .alert(confirm?.dialog?.title ?? "", isPresented: Binding(get: { confirm != nil },
                set: { if !$0 { confirm = nil } }), presenting: confirm) { command in
                Button(command.dialog?.confirm ?? command.text, role: .destructive) { invoke(command) }
                Button("Cancel", role: .cancel) {}
            } message: { command in Text(verbatim: command.dialog?.message ?? "") }
        }
        .background(Color(uiColor: FactoryScene.canvas))
        .interactiveDismissDisabled(draft.busy || draft.changes > 0)
        .task { if editorID == nil || draft.page == nil { await draft.open(selectedPath ?? address) } }
        .confirmationDialog("Save all changes?", isPresented: $reviewingChanges, titleVisibility: .visible) {
            Button("Save all changes") { run(.save) }
            Button("Cancel", role: .cancel) {}
        } message: { Text(draft.changedItems.joined(separator: ", ")) }
        .sheet(item: $presentedEditor) { item in
            SettingsView(draft: draft, tokens: tokens, live: live, address: selectedPath ?? address,
                         editorID: item.id, browser: browser, copyLink: copyLink, open: open)
        }
        .onChange(of: sectionID) { _, _ in ordering = false; inspected = [] }
        .onChange(of: draft.message) { _, message in
            if message == "Settings saved.", let id = inspected.last,
               currentTab?.groups.contains(where: { $0.id == id }) != true { inspected = [] }
        }
        .onChange(of: posture?.settingsPath) { _, path in
            guard let path, let id = draft.section(for: path) else { return }
            posture?.settingsPath = nil
            inspected = []
            selectTab(id)
        }
        .task(id: draft.message) {
            guard draft.message == "Settings saved." || draft.message == "Test notification sent." else { return }
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            draft.clearSuccess()
        }
        .onDisappear { receipt = nil }
        .alert(review?.title ?? "", isPresented: Binding(get: { review != nil },
            set: { if !$0 { review = nil } }), presenting: review) { offer in
            Button("Review now") { submit(offer) }
            Button("Cancel", role: .cancel) {}
        } message: { offer in Text(verbatim: offer.consequence) }
    }

    private func inspection(_ id: String, in tab: Screen.Settings.Tab) -> some View {
        var detail = self
        detail.editorID = id
        detail.pushEditor = { path, child in
            if tab.paths?.contains(path) == true {
                withAnimation(reduceMotion ? nil : .snappy) { inspected.append(child) }
            } else { pushEditor?(path, child) }
        }
        let target = detail
        return VStack(spacing: 0) {
            HStack {
                if close == nil {
                    Button("Close editor", systemImage: "xmark") { _ = inspected.popLast() }
                        .labelStyle(.iconOnly).frame(width: 44, height: 44)
                }
                Text(target.active?.text ?? tab.text).font(.headline)
                    .padding(.leading, 16).frame(minHeight: 44)
                Spacer()
            }
            List { target.content(tab) }.forgeList().id(id)
        }
        .disabled(draft.busy || submitting || live?.connection == .offline)
    }

    private func refreshSettings() async {
        guard live?.connection != .offline else { return }
        if sectionID == "tokens", let tokens { await tokens.perform(.list) }
        else { await draft.perform(draft.changes > 0 ? .status : .refresh) }
    }

    private var editor: some View {
        SwiftUI.Group {
            if sectionID == "tokens", let tokens {
                TokenPanel(access: tokens) { settingsRows }
            } else {
                List { settingsRows }
            }
        }
        .forgeList()
        .environment(\.editMode, .constant(ordering ? .active : .inactive))
        .id(sectionID)
        .transition(.opacity.combined(with: .offset(y: 5)))
        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: sectionID)
        .safeAreaPadding(.bottom, typing == nil ? 0 : 16)
        .safeAreaInset(edge: .top, spacing: 0) {
            if let message = draft.message {
                let ok = message == "Settings saved." || message == "Test notification sent."
                ScreenView.notice(message, symbol: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .foregroundStyle(ok ? ScreenView.runningColor : .orange)
                    .accessibilityAddTraits(.updatesFrequently)
                    .padding(.horizontal, 16).padding(.vertical, 8)
                    .background(Color(uiColor: FactoryScene.canvas))
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if editorID == nil && !direct {
                ForgeSections(items: sections, selected: sectionID, title: { $0.text }, choose: pick)
            }
        }
        .refreshable { await refreshSettings() }
        .disabled(draft.busy || submitting)
        .scrollDismissesKeyboard(.interactively)
    }

    @ViewBuilder private var settingsRows: some View {
        if let result {
            let ok = result.hasPrefix("Review started")
            ScreenView.notice(result, symbol: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                .foregroundStyle(ok ? ScreenView.runningColor : .orange)
                .accessibilityAddTraits(.updatesFrequently)
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
        }
        if let page = draft.page {
            if let tab = page.tabs.first(where: { $0.id == sectionID }) {
                content(tab)
            }
        } else if draft.busy {
            ProgressView("Loading settings")
                .frame(maxWidth: .infinity, alignment: .center)
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
        } else {
            ContentUnavailableView("Settings unavailable", systemImage: "gearshape")
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
        }
    }

    private func pick(_ tab: Screen.Settings.Tab) {
        if sources, tab.id == "triage" { open("/sources") }
        else { selectTab(tab.id) }
    }

    private var name: String {
        let heading = editorID == "repair" ? "Repair settings" : active?.text ?? (direct ? currentTab?.text ?? "Settings" : sources ? "Sources" : "Settings")
        return draft.changes == 0 ? heading : heading + (direct ? " · Unsaved" : " · \(draft.changes)")
    }

    private var title: some View {
        return Text(name)
            .font(.title2.bold().monospacedDigit()).accessibilityAddTraits(.isHeader)
            .accessibilityValue(draft.changes == 0 ? "" : "\(draft.changes) unsaved")
            .contextMenu { titleActions }
            .accessibilityActions { titleActions }
    }

    @ViewBuilder private var titleActions: some View {
        if !draft.busy && !submitting { editActions }
        if let tab = draft.page?.tabs.first(where: { $0.id == sectionID }), let path = tab.paths?.first {
            Button("Copy page link", systemImage: "link") { copyLink(path) }
        }
    }

    private func leave() { if let close { close() } else { dismiss() } }

    @ViewBuilder private var editActions: some View {
        if draft.changes > 0 {
            Button("Discard changes", systemImage: "arrow.uturn.backward") { discarding = true }
                .frame(minWidth: 44, minHeight: 44).help("Discard changes")
            Button("Save changes", systemImage: "checkmark") { save() }
                .frame(minWidth: 44, minHeight: 44).help("Save changes").keyboardShortcut("s")
        }
    }

    private func save() {
        let items = draft.changedItems
        if direct && (items.count > 1 || items.first != (active?.text ?? currentTab?.text) && items.first != currentTab?.text) {
            reviewingChanges = true
        } else { run(.save) }
    }

    private func requestClose() {
        if draft.changes > 0 { leaving = true } else { leave() }
    }

    private var toolbarItems: [UIBarButtonItem] {
        var items = [UIBarButtonItem]()
        if draft.changes > 0 {
            items.append(PageToolbar.button("Discard changes", "arrow.uturn.backward") { discarding = true })
            items.append(PageToolbar.button("Save changes", "checkmark.circle.fill", key: "s") { save() })
        }
        if editorID == nil, inspected.isEmpty, let tab = currentTab, tab.groups.filter({ $0.parent == nil && $0.order != nil }).count > 1 {
            items.append(PageToolbar.button(ordering ? "Finish reordering" : "Reorder", ordering ? "checkmark.circle" : "arrow.up.arrow.down") {
                ordering.toggle()
            })
        }
        if !inspected.isEmpty {
            items.insert(PageToolbar.button(inspected.count > 1 ? "Back to project" : "Close editor",
                                            inspected.count > 1 ? "chevron.backward" : "xmark", key: UIKeyCommand.inputEscape) {
                withAnimation(reduceMotion ? nil : .snappy) { _ = inspected.popLast() }
            }, at: 0)
        }
        if draft.changes == 0 || sectionID == "tokens" {
            items.append(PageToolbar.button(sectionID == "tokens" ? "Refresh tokens" : "Refresh settings", "arrow.clockwise", key: "r") {
                Task { await refreshSettings() }
            })
        }
        if sources, draft.page?.tabs.contains(where: { $0.id == "sources" }) == true {
            items.append(PageToolbar.button("Source settings", "gearshape") { open("/settings/sources") })
        }
        if sources, let path = draft.page?.tabs.first(where: { $0.id == sectionID })?.paths?.first {
            items.append(PageToolbar.button("Copy page link", "link") { copyLink(path) })
        }
        for item in items { item.isEnabled = isEnabled && !draft.busy && !submitting && live?.connection != .offline }
        if !sources && !pushed {
            items.append(PageToolbar.button("Close settings", "xmark", key: UIKeyCommand.inputEscape, action: requestClose))
        }
        return items
    }

    private var header: some View {
        HStack(spacing: 0) {
            editActions
            Button("Refresh settings", systemImage: "arrow.clockwise") { Task { await refreshSettings() } }
                .frame(minWidth: 44, minHeight: 44).help("Refresh settings")
            Button("Close settings", systemImage: "xmark", action: requestClose).frame(minWidth: 44, minHeight: 44).help("Close settings")
        }.labelStyle(.iconOnly).disabled(draft.busy || submitting)
    }

    private func run(_ operation: SettingsDraft.Operation) {
        guard live?.connection != .offline else { result = "Reconnect to Forge before changing settings."; return }
        Task {
            await draft.perform(operation)
            if case .save = operation, draft.message == "Settings saved.",
               editorID?.hasPrefix("workflow.") == true, active == nil {
                leave()
            }
        }
    }

    @ViewBuilder private func content(_ tab: Screen.Settings.Tab) -> some View {
        if tab.id == "repair", let catalog = RepairCatalog(draft: draft, state: live?.state) {
            repair(catalog)
        } else if let editorID {
            if let item = tab.groups.first(where: { $0.id == editorID }) {
                if tab.domain == .projects, let pushEditor, let live {
                    projectActivity(item, state: live.state, push: pushEditor)
                }
                group(item, single: true)
                let children = tab.groups.filter { $0.parent == item.id }
                ForEach(children.sorted { $0.id.localizedStandardCompare($1.id) == .orderedAscending }) { group($0) }
            } else {
                ContentUnavailableView("Item no longer available", systemImage: "folder.badge.questionmark")
            }
        } else if tab.groups.isEmpty && tab.domain != .tokens {
            Text("No settings available").foregroundStyle(.secondary)
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
        } else {
            domainContent(tab)
        }
    }

    @ViewBuilder private func domainContent(_ tab: Screen.Settings.Tab) -> some View {
        let records = tab.records
        switch tab.domain {
        case .projects, .models:
            ForEach(records.filter { $0.order == nil }) { record in
                if record.fields.isEmpty, record.actions.contains(where: { $0.target == "addProject" || $0.target == "addModel" }) {
                    actionRows(record.actions)
                } else { group(record) }
            }
            let items = records.filter { $0.order != nil }
            Section {
                ForEach(items) { itemLink($0) }
                    .onMove { source, target in
                        guard source.count == 1, let from = source.first else { return }
                        let to = target > from ? target - 1 : target
                        guard items.indices.contains(to), from != to,
                              items[from].order == items[to].order else { return }
                        run(.stage(items[from].id + ":to:" + items[to].id))
                    }
                    .moveDisabled(!ordering)
            }
        case .limits:
            let core = ["schedule", "concurrency", "timing"]
            Section {
                ForEach(core.compactMap { key in records.first { $0.id == key } }) { limitLink($0) }
            }
            let providers = records.filter { $0.id.hasPrefix("quota.") }
            if !providers.isEmpty {
                Section("Provider allowances") { ForEach(providers) { limitLink($0) } }
            }
            ForEach(records.filter { !core.contains($0.id) && !$0.id.hasPrefix("quota.") }) { group($0) }
        case .delivery:
            ForEach(records) { record in
                if record.id == "cowtail" { notifications(record) } else { group(record) }
            }
        case .sources:
            let editable = records.filter { !$0.fields.isEmpty }
            Section("Automation") { ForEach(editable) { itemLink($0) } }
            ForEach(records.filter { $0.fields.isEmpty }) { group($0) }
        case .discovery:
            if direct || sources {
                Section("Projects") {
                    ForEach(records) { record in
                        let run = record.menu.first { $0.target?.hasPrefix("/runs/") == true }
                        itemLink(record, icon: "magnifyingglass", command: run)
                    }
                }
            } else { ForEach(records) { group($0) } }
        case .watches:
            ForEach(records.filter { !$0.id.hasPrefix("watch.") && !$0.id.hasPrefix("upstream.history") }) { record in
                if record.actions.contains(where: { $0.target == "addWatch" }) {
                    fields(record)
                    actionRows(record.actions.filter { !sources || $0.intent != "section" })
                } else { group(record) }
            }
            Section { ForEach(records.filter { $0.id.hasPrefix("watch.") }) { itemLink($0) } }
            Section("Recent reviews") {
                ForEach(records.filter { $0.id.hasPrefix("upstream.history") }) { record in
                    if let run = record.menu.first(where: { $0.target?.hasPrefix("/runs/") == true }) {
                        itemLink(record, icon: "clock.arrow.circlepath", command: run)
                    } else { group(record) }
                }
            }
        case .sessions, .inbox:
            ForEach(records) { record in
                if (direct || sources), !record.actions.isEmpty {
                    Section {
                        if let detail = record.detail { Text(verbatim: detail).foregroundStyle(.secondary) }
                        ForEach(record.actions) { action in
                            Button { invoke(action) } label: {
                                Label(action.text, systemImage: ScreenView.symbol(action.symbol))
                                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            }.disabled(action.available == false)
                        }
                        ForEach(record.dates ?? []) { stamp in
                            if let date = Date.forgeTimestamp(stamp.value) { ForgeTime(date: date, prefix: stamp.text + " ") }
                        }
                    } header: { Text(verbatim: record.text) }
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
                } else { group(record) }
            }
        case .tokens, .repair, .other:
            ForEach(records) { group($0) }
        }
    }

    private func actionRows(_ actions: [Screen.Command]) -> some View {
        ForEach(actions) { action in
            Button {
                if action.dialog != nil { confirm = action } else { invoke(action) }
            } label: {
                Label(action.text, systemImage: ScreenView.symbol(action.symbol))
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            }
            .disabled(action.available == false || draft.busy)
            .listRowBackground(Color(uiColor: FactoryScene.canvas))
        }
    }

    @ViewBuilder private func limitLink(_ record: Group) -> some View {
        if direct && !record.fields.isEmpty { itemLink(record) } else { group(record) }
    }

    @State private var openExplanations = Set<String>()

    private func disclosure(_ key: String) -> Binding<Bool> {
        let key = "settings:" + key
        return Binding(get: {
            live?.folded(key).map { !$0 } ?? openExplanations.contains(key)
        }, set: { expanded in
            if expanded { openExplanations.insert(key) } else { openExplanations.remove(key) }
            try? live?.rememberFold(key, folded: !expanded)
        })
    }

    private func notifications(_ record: Group) -> some View {
        let fields = record.mobileFields
        let intake = fields.filter { $0.id.hasPrefix("cowtail.intake") }
        return SwiftUI.Group {
            Section {
                ForEach(fields.filter { !$0.id.hasPrefix("cowtail.intake") }) { control($0) }
                actionRows(record.actions)
            } header: { Text("Run notifications") }
            if !intake.isEmpty {
                Section("Intake notifications") { ForEach(intake) { control($0) } }
            }
            if let help = record.detail {
                DisclosureGroup("Delivery timing", isExpanded: disclosure("delivery")) { Text(verbatim: help).font(.footnote).foregroundStyle(.secondary) }
            }
        }
        .listRowBackground(Color(uiColor: FactoryScene.canvas))
    }

    @ViewBuilder private func projectActivity(_ item: Group, state: LiveState, push: @escaping (String, String) -> Void) -> some View {
        let index = item.id.dropFirst("projects.".count)
        let runs = draft.values[item.id + ".tracker"].flatMap { state.projectRuns[$0] } ?? []
        let project = RepairCatalog(draft: draft, state: state)?.projects.first { $0.id == "repair." + index }
        if project != nil || !runs.isEmpty {
            Section {
                if let project {
                    Button { push("/settings/repair", project.id) } label: {
                        HStack {
                            Label("CI repairs", systemImage: "wrench.and.screwdriver")
                            Spacer()
                            if let status = project.status { ScreenView.stateMark(status) }
                            else { Text("Set up").foregroundStyle(.secondary) }
                            Image(systemName: "chevron.forward").font(.footnote).foregroundStyle(.secondary)
                        }.frame(minHeight: 44).contentShape(Rectangle())
                    }
                }
                if !runs.isEmpty {
                    Menu {
                        ForEach(runs) { run in
                            if let path = Screen.Link.runPath(run.id) {
                                Button { open(path) } label: {
                                    Label(run.ticketKey ?? run.label ?? run.title ?? "Run",
                                          systemImage: run.state == "waiting" ? "bell.fill" : "play.circle")
                                    Text(run.state == "waiting" ? "Needs you" : run.state.capitalized)
                                }
                            }
                        }
                    } label: {
                        HStack {
                            Label("Active runs", systemImage: "play.circle")
                            Spacer()
                            Text(String(runs.count)).monospacedDigit()
                            Image(systemName: "chevron.up.chevron.down").font(.footnote)
                        }.frame(minHeight: 44).contentShape(Rectangle())
                    }
                }
            }.listRowBackground(Color(uiColor: FactoryScene.canvas))
        }
    }

    @ViewBuilder private func repair(_ catalog: RepairCatalog) -> some View {
        if let editorID {
            if editorID == catalog.preferences.id {
                Section {
                    ForEach(catalog.preferences.mobileFields.filter { $0.immediate != "repair" }) { field in
                        if ["repair.checkMinutes", "repair.cooldownMinutes"].contains(field.id),
                           field.control == "range", let low = field.min, let high = field.max, let step = field.step {
                            interval(field, range: low...high, step: step)
                        } else { control(field) }
                    }
                }.listRowBackground(Color(uiColor: FactoryScene.canvas))
            } else if let project = catalog.projects.first(where: { $0.id == editorID }) {
                repairProject(project)
            } else if let watch = catalog.projects.lazy.flatMap(\.watches).first(where: { $0.id == editorID }) {
                workflow(watch)
            } else {
                ContentUnavailableView("Workflow no longer available", systemImage: "wrench.and.screwdriver")
            }
        } else {
            let sorted = catalog.projects.sorted { $0.priority < $1.priority }
            let watching = sorted.filter { !$0.watches.isEmpty }
            let other = sorted.filter { $0.watches.isEmpty }
            Section {
                if let enabled = catalog.preferences.fields.first(where: { $0.immediate == "repair" }) {
                    control(enabled)
                }
                itemLink(catalog.preferences, title: "Repair settings", detail: scheduleSummary, icon: "clock")
            }.listRowBackground(Color(uiColor: FactoryScene.canvas))
            Text("Automation changes immediately. Save to apply workflow and schedule edits.")
                .font(.footnote).foregroundStyle(.secondary)
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
            if !watching.isEmpty {
                Section {
                    ForEach(watching) { project in repairLink(project) }
                } header: {
                    Text("Watching · \(catalog.workflowCount) " + (catalog.workflowCount == 1 ? "workflow" : "workflows"))
                }
            }
            if !other.isEmpty {
                Section {
                    ForEach(other) { project in repairLink(project) }
                } header: {
                    Text(watching.isEmpty ? "Choose a project to watch" : "Other projects")
                }
            }
            if !catalog.history.isEmpty {
                Section("Recent repairs") {
                    ForEach(catalog.history) { row in
                        if let command = row.menu.first(where: { $0.target?.hasPrefix("/runs/") == true }) {
                            itemLink(row, detail: row.detail, icon: "clock.arrow.circlepath", command: command)
                        } else { group(row) }
                    }
                }
            }
            ForEach(catalog.remaining) { group($0) }
        }
    }

    private func duration(_ minutes: Int) -> String {
        let hours = minutes / 60, rest = minutes % 60
        return [hours > 0 ? "\(hours)h" : nil, rest != 0 || hours == 0 ? "\(rest)m" : nil]
            .compactMap { $0 }.joined(separator: " ")
    }

    private var scheduleSummary: String {
        let check = draft.values["repair.checkMinutes"].flatMap(Int.init)
        let cool = draft.values["repair.cooldownMinutes"].flatMap(Int.init)
        return [check.map { "Every " + duration($0) }, cool.map { duration($0) + " cooldown" }]
            .compactMap { $0 }.joined(separator: " · ")
    }

    private func interval(_ field: Screen.Form.Field, range: ClosedRange<Int>, step: Int) -> some View {
        let minutes = Binding(get: { Int(draft.values[field.id] ?? field.initial) ?? range.lowerBound },
                              set: { draft.update(draft.values.merging([field.id: String($0)]) { _, new in new }) })
        return Stepper(value: minutes, in: range, step: step) {
            LabeledContent(field.id == "repair.checkMinutes" ? "Check every" : "Cooldown", value: duration(minutes.wrappedValue))
                .monospacedDigit()
        }.disabled(field.available == false)
    }

    private func repairLink(_ project: RepairCatalog.Project) -> some View {
        let subtitle = project.watches.isEmpty ? project.location :
            project.watches.map { watch in
                watch.status == "Failed" ? watch.option.text + " (failed)" : watch.option.text
            }.joined(separator: " · ")
        return itemLink(project.record, detail: subtitle, icon: "folder", status: project.status)
    }

    @State private var choosingWorkflow: String?
    @State private var workflowQuery = ""

    private func repairProject(_ project: RepairCatalog.Project) -> some View {
        SwiftUI.Group {
            if !project.location.isEmpty {
                Label(project.location, systemImage: "arrow.triangle.branch")
                    .font(.subheadline).foregroundStyle(.secondary)
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
            if !project.watches.isEmpty {
                Section("Workflows") {
                    ForEach(project.watches) { watch in
                        itemLink(watch.record, detail: watch.summary, icon: "doc.badge.gearshape", status: watch.status)
                    }
                }
            }
            Section {
                if let field = project.record.fields.first(where: { $0.id.hasSuffix(".add") }) {
                    let files = project.record.workflowFiles ?? []
                    if !files.isEmpty {
                        Button("Choose workflow", systemImage: "doc.text.magnifyingglass") {
                            workflowQuery = ""
                            choosingWorkflow = project.id
                        }
                        .sheet(isPresented: Binding(get: { choosingWorkflow == project.id },
                                                    set: { if !$0 { choosingWorkflow = nil } })) {
                            NavigationStack {
                                let matches = files.filter { workflowQuery.isEmpty || $0.localizedCaseInsensitiveContains(workflowQuery) }
                                List(matches, id: \.self) { file in
                                    Button {
                                        draft.update(draft.values.merging([field.id: file]) { _, new in new })
                                        choosingWorkflow = nil
                                        run(.refresh)
                                    } label: { Label(file, systemImage: "doc.badge.gearshape") }
                                    .disabled(draft.busy)
                                }
                                .searchable(text: $workflowQuery, prompt: "Find a workflow")
                                .overlay { if matches.isEmpty { ContentUnavailableView.search(text: workflowQuery) } }
                                .navigationTitle("Choose workflow")
                                .navigationBarTitleDisplayMode(.inline)
                                .toolbar {
                                    Button("Cancel", systemImage: "xmark") { choosingWorkflow = nil }
                                }
                            }
                        }
                    }
                }
                ForEach(project.record.fields) { field in
                    if field.control != "chips" || project.watches.count != field.options?.count { control(field) }
                }
            } footer: {
                Text("Save to watch the selected file. You can also enter a filename from .github/workflows.")
            }.listRowBackground(Color(uiColor: FactoryScene.canvas))
        }
    }

    private func workflow(_ watch: RepairCatalog.Watch) -> some View {
        let record = watch.record
        let workflow = watch.workflow
        return SwiftUI.Group {
            Section {
                Toggle("Watch workflow", isOn: Binding(get: { watch.enabled }, set: { enabled in
                    guard enabled != watch.enabled else { return }
                    FilterSheet.toggle(watch.option.value, in: watch.field, draft: Binding(get: { draft.values }, set: { draft.update($0) }))
                }))
                .disabled(watch.field.available == false || watch.option.available == false)
                if let workflow {
                    HStack {
                        Text(verbatim: workflow.projectName).font(.headline)
                        Spacer()
                        ScreenView.stateMark(watch.status)
                    }
                    Label(workflow.branch, systemImage: "arrow.triangle.branch").foregroundStyle(.secondary)
                    if let error = workflow.error { ScreenView.notice(error, symbol: "exclamationmark.triangle.fill") }
                    if let hold = workflow.hold { Text(verbatim: hold).foregroundStyle(.secondary) }
                    if let cooldown = workflow.cooldown {
                        ForgeTime(date: cooldown, countdown: true, prefix: "Cooldown ends ")
                    }
                    if let checked = workflow.checked { ForgeTime(date: checked, prefix: "Checked ").foregroundStyle(.secondary) }
                } else if let detail = record.detail {
                    Text(verbatim: detail).font(.subheadline).foregroundStyle(.secondary)
                }
            }.listRowBackground(Color(uiColor: FactoryScene.canvas))
            if let workflow, !workflow.failedJobs.isEmpty {
                Section("Failed jobs") {
                    ForEach(Array(workflow.failedJobs.enumerated()), id: \.offset) { _, job in
                        Label { Text(job) } icon: { Image(systemName: "xmark.circle.fill").foregroundStyle(.red) }
                    }
                }.listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
            if let workflow, !workflow.unresolved.isEmpty {
                Section("Unresolved after last repair") {
                    ForEach(Array(workflow.unresolved.enumerated()), id: \.offset) { _, job in
                        Text(verbatim: job)
                    }
                    if let last = workflow.lastEnd { ForgeTime(date: last).foregroundStyle(.secondary) }
                }.listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
            Section {
                ForEach(record.menu) { command in
                    Button { invoke(command) } label: {
                        Label(command.text, systemImage: ScreenView.symbol(command.symbol, fallback: "arrow.up.right"))
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                    }.disabled(command.available == false)
                }
            }.listRowBackground(Color(uiColor: FactoryScene.canvas))
        }
    }

    // Leave status and immediate switches on the parent. Editing one record
    // always has its own destination, even in a one-item catalog.
    private func drillsInto(_ row: Group, in tab: String) -> Bool {
        if tab == "upstream" && row.id.hasPrefix("watch.") { return !row.fields.isEmpty }
        guard direct else { return false }
        switch tab {
        case "limits": return !row.fields.isEmpty
        case "repair": return row.id.hasPrefix("repair.") && !row.fields.isEmpty
        case "sources": return !row.fields.isEmpty
        default: return false
        }
    }

    private func itemLink(_ row: Group, title: String? = nil, detail: String? = nil,
                          icon: String? = nil, status: String? = nil, command: Screen.Command? = nil) -> some View {
        let kind = String(row.id.prefix { $0 != "." })
        let name = title ?? draft.values[row.id + ".name"].flatMap { $0.isEmpty ? nil : $0 } ?? row.text
        let detail = detail ?? itemSummary(row)
        return HStack(spacing: 8) {
            Button {
                if let command { invoke(command) }
                else { editItem(row.id) }
            } label: {
                HStack(spacing: 12) {
                    if let project = projectID(row) {
                        ProjectIcon(id: project, store: live, size: 32, symbol: "folder")
                    } else if let image = providerIcon(row) {
                        FilterSheet.mark(image, size: 21)
                    } else {
                        Image(systemName: icon ?? Self.groupIcons[kind] ?? "slider.horizontal.3")
                            .foregroundStyle(.tint).frame(width: 22)
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 8) {
                                Text(verbatim: name).font(.body.weight(.medium)).fixedSize()
                                if let status { ScreenView.stateMark(status).fixedSize() }
                            }
                            VStack(alignment: .leading, spacing: 4) {
                                Text(verbatim: name).font(.body.weight(.medium))
                                if let status { ScreenView.stateMark(status) }
                            }
                        }.foregroundStyle(.primary)
                        if !detail.isEmpty {
                            Text(verbatim: detail).font(.subheadline).foregroundStyle(.secondary)
                                .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                        }
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
                .frame(minHeight: 48).contentShape(Rectangle())
            }
            .buttonStyle(.plain).accessibilityLabel(name).accessibilityValue([status, detail].compactMap { $0 }.joined(separator: ", "))
        }
        .screenMenu(row.menu) { menu, _ in commands(menu) }
        .accessibilityAddTraits(inspected.contains(row.id) ? .isSelected : [])
        .background(inspected.contains(row.id) ? Color.accentColor.opacity(0.12) : .clear, in: RoundedRectangle(cornerRadius: 10))
        .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
        .listRowBackground(Color(uiColor: FactoryScene.canvas))
    }

    private func itemSummary(_ row: Group) -> String {
        func value(_ key: String) -> String? { draft.values[row.id + "." + key] }
        if row.order == "projects" {
            return [value("githubRepo"), value("enabled").map { $0 == "true" ? "Automatic" : "Manual" }]
                .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        }
        if row.order == "models" {
            return [value("automatic").map { $0 == "true" ? "Automatic" : "Manual" },
                    value("difficulty").map { "Up to " + $0 }, value("model")]
                .compactMap { $0 }.joined(separator: " · ")
        }
        if let detail = row.detail { return summary(row, detail) }
        return row.fields.prefix(3).map(\.text).joined(separator: " · ")
    }

    private static let groupIcons = [
        "projects": "folder", "setup": "wrench.and.screwdriver", "presets": "list.number",
        "models": "cpu", "schedule": "calendar.badge.clock", "concurrency": "square.stack.3d.up",
        "timing": "timer", "quota": "gauge.with.dots.needle.67percent", "cowtail": "bell",
        "milestones": "flag", "triage": "tray", "reports": "tray", "discovery": "magnifyingglass",
        "session": "bubble.left.and.bubble.right", "upstream": "shippingbox", "unconfigured": "shippingbox",
        "repair": "wrench", "access": "key", "watch": "shippingbox"
    ]

    private func projectID(_ group: Group) -> String? {
        if group.id.hasPrefix("discovery.") { return live?.state.projectID(named: group.text) }
        guard group.order == "projects", let id = draft.values[group.id + ".tracker"], !id.isEmpty else { return nil }
        return id
    }

    private func providerIcon(_ group: Group) -> UIImage? {
        if group.id.hasPrefix("quota.") {
            return FilterSheet.providerImage(group.text.components(separatedBy: " · ").first)
        }
        guard let field = group.fields.first(where: { $0.id.hasSuffix(".provider") }) else { return nil }
        let id = draft.values[field.id] ?? field.initial
        let option = field.choices(draft.values).first { $0.id == id }
        return FilterSheet.optionImage(field.id, value: id, text: option?.text)
    }

    // Only quota readings and discovery dates are machine-formatted in v1.
    private func summary(_ group: Group, _ text: String) -> String {
        if group.id.hasPrefix("models.") { return FilterSheet.providerName(text) }
        if group.id.hasPrefix("quota.") {
            return text.replacing(#/(\d+\.\d+)%/#) { match in
                guard let number = Double(match.1), number.isFinite else { return String(match.0) }
                return number.formatted(.number.precision(.fractionLength(0))) + "%"
            }
        }
        return text
    }

    @ViewBuilder private func group(_ group: Group, single: Bool = false) -> some View {
        let menu = (group.head ?? group.menu).filter { !single || !["choose", "edit"].contains($0.intent) }
        let extras = menu.filter { entry in !group.actions.contains { $0.id == entry.id } }
        let kind = String(group.id.prefix { $0 != "." })
        Section {
            if let detail = group.order == "models" ? itemSummary(group) : group.detail {
                SwiftUI.Group {
                    if group.id.hasPrefix("projects."), let stamp = detail.components(separatedBy: " · ").last,
                       let date = Date.forgeTimestamp(stamp) {
                        ForgeTime(date: date, prefix: String(detail.dropLast(stamp.count)))
                    } else { Text(verbatim: summary(group, detail)) }
                }.font(.subheadline).foregroundStyle(Color.primary.opacity(0.79))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .screenMenu(group.menu) { menu, _ in commands(menu) }
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
            ForEach(group.dates ?? [], id: \.text) { stamp in
                if let date = Date.forgeTimestamp(stamp.value) {
                    let future = ["Next check", "Cooldown ends", "Weekly reset", "Resets"].contains(stamp.text)
                    LabeledContent(stamp.text) { ForgeTime(date: date, countdown: future) }
                        .font(.subheadline)
                        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                        .listRowBackground(Color(uiColor: FactoryScene.canvas))
                }
            }
            fields(group)
            if group.actions.count > 1 {
                HStack {
                    Spacer()
                    commands(group.actions, inline: true)
                }
                .buttonStyle(.borderless)
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
        } header: {
            if !single || !extras.isEmpty || !group.actions.isEmpty {
                HStack(spacing: 8) {
                    if let project = projectID(group) {
                        ProjectIcon(id: project, store: live, size: 22, symbol: "folder")
                    } else if let image = providerIcon(group) {
                        FilterSheet.mark(image)
                    } else if let icon = Self.groupIcons[kind] {
                        Image(systemName: icon).foregroundStyle(.tint).accessibilityHidden(true)
                    }
                    Text(verbatim: single ? (kind == "projects" ? "Project" : kind == "models" ? "Preset" : "Settings") : group.text)
                        .font(.headline)
                        .foregroundStyle(Color.primary)
                    Spacer(minLength: 0)
                    if group.actions.count == 1 { commands(group.actions, inline: true) }
                    if !extras.isEmpty {
                        Menu { commands(extras) } label: {
                            Image(systemName: "ellipsis.circle")
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel("Actions for " + group.text)
                        .help("Actions for " + group.text)
                    }
                    if group.parent != nil && group.order != nil { handle(group) }
                }
                .frame(minHeight: 36)
                .buttonStyle(.borderless)
                .screenMenu(menu) { menu, _ in commands(menu) }
                .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 2, trailing: 6))
            }
        }
    }

    private func fields(_ group: Group) -> some View {
        let visible = group.mobileFields.filter { $0.visible(draft.values) }
        let custom = visible.filter { $0.id.hasSuffix(".customRank") || $0.id.hasSuffix(".customLimit") }
        return SwiftUI.Group {
            ForEach(visible.filter { field in !custom.contains { $0.id == field.id } }) { field in
                if group.order == "projects" && field.id.hasSuffix(".githubRepo") {
                    fieldHeading("Repository", "chevron.left.forwardslash.chevron.right")
                }
                if group.order == "projects" && field.id.hasSuffix(".workspace") {
                    fieldHeading("Tracker", "checklist")
                }
                control(field)
                    .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
            if !custom.isEmpty {
                DisclosureGroup("Custom labels", isExpanded: disclosure("labels." + (draft.values[group.id + ".tracker"] ?? group.id))) {
                    ForEach(custom) { control($0) }
                }
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
        }
    }

    private func fieldHeading(_ text: String, _ symbol: String) -> some View {
        Label(text, systemImage: symbol)
            .font(.headline).accessibilityAddTraits(.isHeader)
            .listRowInsets(EdgeInsets(top: 16, leading: 16, bottom: 4, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(Color(uiColor: FactoryScene.canvas))
    }

    private func handle(_ row: Group) -> some View {
        Image(systemName: "line.3.horizontal").frame(width: 44, height: 44)
            .contentShape(Rectangle()).accessibilityLabel("Move " + row.text)
            .draggable(dragID + row.id)
            .dropDestination(for: String.self) { values, _ in
                guard let item = values.first, item.hasPrefix(dragID),
                      let source = draft.page?.tabs.flatMap(\.groups).first(where: { dragID + $0.id == item }),
                      source.order == row.order, source.id != row.id else { return false }
                run(.stage(source.id + ":to:" + row.id))
                return true
            }
    }

    @ViewBuilder private func control(_ field: Screen.Form.Field) -> some View {
        let values = Binding(get: { draft.values }, set: { next in
            guard live?.connection != .offline else { return }
            if let key = field.immediate { run(.toggle(key, next[field.id] == "true")) }
            else {
                draft.update(next)
                if field.refresh == true { run(.refresh) }
            }
        })
        let adding = field.control == "text" && [".customRank", ".customLimit", ".add"].contains { field.id.hasSuffix($0) }
        let canAdd = adding && !draft.invalid(field) && draft.values[field.id]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                FilterSheet.editor(field, draft: values, largeText: typeSize.isAccessibilitySize)
                    .autocorrectionDisabled().textInputAutocapitalization(.never)
                    .focused($typing, equals: field.id)
                    .onSubmit { if canAdd { run(.refresh) } }
                if adding {
                    Button { run(.refresh) } label: {
                        Image(systemName: "plus.circle.fill").frame(width: 44, height: 44)
                    }
                    .buttonStyle(.borderless).accessibilityLabel(field.text).help(field.text).disabled(!canAdd)
                }
            }
            if draft.invalid(field) { Text("Check " + field.text).foregroundStyle(.red).font(.footnote) }
        }
    }

    private func commands(_ menu: [Screen.Command], inline: Bool = false) -> some View {
        ForEach(menu) { command in
            let label = command.denial ?? command.text
            let symbol = ScreenView.symbol(command.symbol)
            let role: ButtonRole? = command.destructive == true ? .destructive : nil
            if inline {
                Button(role: role) {
                    if command.dialog != nil { confirm = command } else { invoke(command) }
                } label: {
                    Image(systemName: symbol)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(label)
                .disabled(command.available == false || draft.busy)
                .help(command.text)
            } else {
                Button(label, systemImage: symbol, role: role) {
                    if command.dialog != nil { confirm = command } else { invoke(command) }
                }.disabled(command.available == false || draft.busy).help(command.text)
            }
        }
    }

    private func submit(_ offer: LiveStore.ActionConfirmation) {
        guard let live, !submitting else { return }
        submitting = true
        Task {
            defer { submitting = false }
            do {
                try await live.confirmAction(offer)
                receipt = live.receipt(offer.id).sink { operation in
                    if operation.needsAttention {
                        result = "Check review · " + (operation.reason ?? "Outcome unknown")
                    } else if operation.state == .done {
                        result = "Review started. Check Runs for progress."
                        run(.status)
                    } else { result = "Requesting review…" }
                }
            } catch LiveError.rejected {
                result = "This release changed. Refresh and review it again."
            } catch { result = "Couldn’t confirm the review. Check Runs before retrying." }
        }
    }

    private func invoke(_ command: Screen.Command) {
        guard let key = command.target, command.available != false else { return }
        if live?.connection == .offline && !["openNew", "external", "choose", "section", "copyLink"].contains(command.intent) {
            result = "Reconnect to Forge before changing settings."
            return
        }
        switch command.intent {
        case "choose": editItem(key)
        case "testNotification": run(.testNotification)
        case "external": open(key)
        case "openNew": browser(key)
        case "copyLink": copyLink(key)
        case "section":
            if let path = draft.page?.tabs.first(where: { $0.id == key })?.paths?.first, sources != path.hasPrefix("/sources") {
                open(path)
            } else {
                selectTab(key)
            }
        case "edit": if editorID != key { editItem(key) }
        case "reviewRelease":
            guard let live, !submitting else { return }
            submitting = true
            receipt = nil
            result = nil
            Task {
                defer { submitting = false }
                do { review = try await live.reviewAction(command, route: "/settings") }
                catch { result = "Review unavailable. Refresh the watched releases." }
            }
        case "apply":
            let tab = sectionID
            let existing = Set(currentTab?.groups.map(\.id) ?? [])
            Task {
                await draft.perform(.stage(key))
                guard draft.message == nil else { return }
                if key == editorID.map({ $0 + ":remove" }) { leave(); return }
                if let added = draft.page?.tabs.first(where: { $0.id == tab })?.groups
                    .last(where: { $0.parent == nil && ($0.order != nil || drillsInto($0, in: tab)) && !existing.contains($0.id) }) {
                    editItem(added.id)
                }
            }
        default: break
        }
    }
}

private struct TokenPanel<Details: View>: View {
    @ObservedObject var access: TokenAccess
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var typeSize
    @ViewBuilder let details: () -> Details
    @State private var editor = false
    @State private var selected: TokenAccess.Item?
    @State private var pending: Screen.Command?
    @State private var values = [String: String]()

    var body: some View {
        // Present once from the stable list, never from a reusable row or header.
        List {
            tokenSection
            details()
        }
        .disabled(access.busy)
        .task { await access.perform(.list) }
        .alert(pending?.dialog?.title ?? "", isPresented: Binding(get: { pending != nil },
            set: { if !$0 { pending = nil } }), presenting: pending) { command in
            Button(command.dialog?.confirm ?? command.text, role: .destructive) {
                guard let action = TokenAccess.Action(rawValue: command.intent) else { return }
                Task { await access.perform(action, item: selected) }
            }
            Button("Cancel", role: .cancel) { cancel() }
        } message: { command in Text(verbatim: command.dialog?.message ?? "") }
        .sheet(isPresented: Binding(get: { editor || access.disclosure != nil }, set: { shown in
            if !shown { cancel(); access.clearDisclosure() }
        })) {
            if access.disclosure != nil {
                TokenDisclosure(access: access).interactiveDismissDisabled()
            } else if let catalog = access.catalog, editor {
                tokenEditor(catalog)
            }
        }
        .onDisappear { if access.disclosure == nil { access.clearDisclosure() } }
    }

    private var tokenSection: some View {
        Section {
            if let message = access.message {
                ScreenView.notice(message)
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
            if access.busy {
                ProgressView("Updating tokens")
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
            if let catalog = access.catalog {
                Button { edit(nil) } label: {
                    HStack(spacing: 8) {
                        Image(systemName: ScreenView.symbol(catalog.create.symbol))
                            .accessibilityHidden(true)
                        Text(verbatim: catalog.create.text)
                    }
                    .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .accessibilityLabel(catalog.create.text)
                .disabled(catalog.create.available == false)
                .help(catalog.create.text)
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
                if catalog.tokens.isEmpty {
                    ScreenView.notice("No tokens", symbol: "key").foregroundStyle(.secondary)
                        .listRowBackground(Color(uiColor: FactoryScene.canvas))
                }
                ForEach(catalog.tokens) { token in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(verbatim: token.name)
                            let labels = token.permissions.map { id in catalog.permissions.first { $0.id == id }?.label ?? id }
                            Text(labels.isEmpty ? "No permissions" : labels.joined(separator: ", "))
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Menu {
                            commands(token.menu, token)
                        } label: {
                            Image(systemName: "ellipsis.circle")
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel("Actions for " + token.name)
                        .help("Actions for " + token.name)
                    }
                    .screenMenu(token.menu) { menu, _ in commands(menu, token) }
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
                }
            }
        } header: {
            HStack {
                Image(systemName: "key").foregroundStyle(.tint).accessibilityHidden(true)
                Text("MCP clients").font(.headline).foregroundStyle(Color.primary)
                Spacer()

            }
            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 2, trailing: 6))
        }
    }

    private func tokenEditor(_ catalog: TokenAccess.Catalog) -> some View {
        NavigationStack {
            Form {
                if let message = access.message { ScreenView.notice(message) }
                ForEach(catalog.fields) { field in
                    if field.id == "permissions", field.control == "chips", field.visible(values) {
                        let enabled = Set((values[field.id] ?? "").split(separator: ",").map(String.init))
                        Text(verbatim: field.text).font(.subheadline.weight(.semibold))
                            .accessibilityAddTraits(.isHeader)
                            .listRowBackground(Color(uiColor: FactoryScene.canvas))
                        ForEach(field.choices(values)) { option in
                            let tools = catalog.permissions.first { $0.id == option.id }?.tools
                            FilterSheet.choice(option.text, selected: enabled.contains(option.id),
                                               image: FilterSheet.optionImage(field.id, value: option.id),
                                               detail: tools?.joined(separator: ", ")) {
                                FilterSheet.toggle(option.id, in: field, draft: $values)
                            }
                            .buttonStyle(.borderless)
                            .disabled(field.available == false)
                            .listRowBackground(Color(uiColor: FactoryScene.canvas))
                        }
                    } else {
                        FilterSheet.editor(field, draft: $values, largeText: typeSize.isAccessibilitySize)
                            .autocorrectionDisabled().textInputAutocapitalization(.never)
                            .listRowBackground(Color(uiColor: FactoryScene.canvas))
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(selected == nil ? "New token" : "Edit token")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", systemImage: "xmark", role: .cancel, action: cancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(selected == nil ? "Create token" : "Save token", systemImage: "checkmark") {
                        Task {
                            if await access.perform(selected == nil ? .create : .edit, item: selected, values: values) { cancel() }
                        }
                    }.disabled(!catalog.fields.allSatisfy { $0.accepts(values[$0.id] ?? "", draft: values) })
                }
            }
            .disabled(access.busy)
        }
        .interactiveDismissDisabled(access.busy)
    }

    private func edit(_ item: TokenAccess.Item?) {
        selected = item
        values = ["name": item?.name ?? "", "permissions": item?.permissions.joined(separator: ",") ?? ""]
        editor = true
    }

    private func cancel() {
        editor = false
        selected = nil
        values = [:]
    }

    private func commands(_ commands: [Screen.Command], _ item: TokenAccess.Item) -> some View {
        ForEach(commands) { command in
            Button(command.text, systemImage: ScreenView.symbol(command.symbol),
                   role: command.destructive == true ? .destructive : nil) {
                if command.intent == "edit" { edit(item) }
                else if ["regenerate", "revoke"].contains(command.intent), command.dialog != nil {
                    selected = item
                    pending = command
                }
            }.disabled(command.available == false)
        }
    }
}

private struct TokenDisclosure: View {
    @ObservedObject var access: TokenAccess
    @Environment(\.scenePhase) private var phase
    @State private var copied = false
    @State private var confirmClose = false

    var body: some View {
        NavigationStack {
            Form {
                if phase == .active, let secret = access.disclosure {
                    ScreenView.notice("Copy the token now. It won’t be shown again.", symbol: "key.fill")
                        .font(.subheadline.weight(.medium))
                    Text(verbatim: secret).font(.body.monospaced()).privacySensitive().accessibilityHidden(true)
                    Button(copied ? "Copied" : "Copy token", systemImage: copied ? "checkmark" : "doc.on.doc") {
                        guard let value = access.disclosure else { return }
                        UIPasteboard.general.setItems([["public.utf8-plain-text": value]],
                            options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
                        copied = true
                    }.help("Copy token")
                    ShareLink(item: secret) { Label("Share token", systemImage: "square.and.arrow.up") }
                        .privacySensitive()
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
            .navigationTitle("New token")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                Button("Done", systemImage: "checkmark") {
                    if copied { access.clearDisclosure() } else { confirmClose = true }
                }.help("Done")
            }
        }
        .privacySensitive()
        .opacity(phase == .active ? 1 : 0)
        .confirmationDialog("Close without copying? You won’t see this token again.", isPresented: $confirmClose,
                            titleVisibility: .visible) {
            Button("Close token", role: .destructive) { access.clearDisclosure() }
            Button("Keep open", role: .cancel) {}
        }
        .onDisappear { access.clearDisclosure() }
    }
}
