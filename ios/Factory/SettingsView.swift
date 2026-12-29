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
    let open: (String) -> Void
    let browser: (String) -> Void
    let copy: (String) -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    @State private var requested = false
    private var sidebar: Bool { selection != nil }

    var body: some View {
        Group {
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
        let columns = sidebar || typeSize.isAccessibilitySize ? 1 : typeSize >= .xxLarge ? 2 : 3
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: columns), spacing: 4) {
            ForEach(tabs) { tab in
                if let path = tab.controlPath {
                    link(tab.text, symbol: tab.controlSymbol, path: path, selected: selection == tab.id)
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

    private func link(_ text: String, symbol: String, path: String, selected: Bool = false) -> some View {
        let horizontal = sidebar || typeSize.isAccessibilitySize
        let layout = horizontal ? AnyLayout(HStackLayout(spacing: 12)) : AnyLayout(VStackLayout(spacing: 5))
        return Button { if !selected { open(path) } } label: {
            layout {
                Image(systemName: symbol)
                    .font(.title3.weight(.medium)).foregroundStyle(.tint)
                    .frame(width: 26, height: 26).accessibilityHidden(true)
                Text(verbatim: text)
                    .font(horizontal ? .subheadline.weight(.medium) : .footnote.weight(.semibold))
                    .multilineTextAlignment(horizontal ? .leading : .center)
                    .fixedSize(horizontal: false, vertical: true)
                if horizontal { Spacer(minLength: 0) }
            }
            .padding(.horizontal, horizontal ? 10 : 2)
            .frame(maxWidth: .infinity, minHeight: horizontal ? 46 : 66)
            .background(selected ? Color.accentColor.opacity(0.18) : .clear, in: RoundedRectangle(cornerRadius: 12))
            .contentShape(Rectangle())
        }
        .accessibilityLabel(text)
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
    var close: (() -> Void)?
    var onTabChange: ((String) -> Void)?
    var browser: (String) -> Void = { _ in }
    var copyLink: (String) -> Void = { _ in }
    let open: (String) -> Void
    @State private var expanded: Set<String> = []
    @State private var review: LiveStore.ActionConfirmation?
    @State private var receipt: AnyCancellable?
    @State private var submitting = false
    @State private var result: String?
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var selected: [String: String] = [:]
    @State private var confirm: Screen.Command?
    @State private var leaving = false
    @State private var discarding = false
    @State private var dragID = UUID().uuidString

    @State private var selectedPath: String?
    @State private var tokenEditing = false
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
            let current = direct ? nil : sections.first { $0.id == sectionID }
            ScreenHeader(heading: title, actions: header, scene: sources ? "/sources" : "/settings", commands: close == nil ? nil : toolbarItems,
                         title: name + (current.map { " · " + $0.text } ?? ""), section: current?.text)
            HStack(spacing: 0) {
                if direct && wide && sections.count > 1 && !tokenEditing {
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
            }
            .onGeometryChange(for: Bool.self) { $0.size.width >= 600 && !typeSize.isAccessibilitySize } action: { wide = $0 }
            .confirmationDialog("Leave with unsaved settings?", isPresented: $leaving, titleVisibility: .visible) {
                Button("Keep draft and close") { leave() }
                Button("Keep editing", role: .cancel) {}
            }
            .confirmationDialog("Discard unsaved changes?", isPresented: $discarding, titleVisibility: .visible) {
                Button("Discard changes", role: .destructive) { selected = [:]; run(.discard) }
            }
            .alert(confirm?.dialog?.title ?? "", isPresented: Binding(get: { confirm != nil },
                set: { if !$0 { confirm = nil } }), presenting: confirm) { command in
                Button(command.dialog?.confirm ?? command.text, role: .destructive) { invoke(command) }
                Button("Cancel", role: .cancel) {}
            } message: { command in Text(verbatim: command.dialog?.message ?? "") }
        }
        .background(Color(uiColor: FactoryScene.canvas))
        .interactiveDismissDisabled(draft.busy || draft.changes > 0)
        .task { await draft.open(selectedPath ?? address) }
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

    private var editor: some View {
        ScrollViewReader { proxy in
            List {
                if let result {
                    let ok = result.hasPrefix("Review started")
                    ScreenView.notice(result, symbol: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                        .foregroundStyle(ok ? ScreenView.runningColor : .orange)
                        .accessibilityAddTraits(.updatesFrequently)
                        .listRowBackground(Color(uiColor: FactoryScene.canvas))
                }
                if let message = draft.message {
                    let ok = message == "Settings saved." || message == "Test notification sent."
                    ScreenView.notice(message, symbol: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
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
            .forgeList()
            .onChange(of: selected[sectionID]) { _, id in
                guard let id else { return }
                proxy.scrollTo("editor-" + id, anchor: .top)
            }
            .id(sectionID)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if !direct && !tokenEditing {
                    ForgeSections(items: sections, selected: sectionID, title: { $0.text }, choose: pick)
                }
            }
            .refreshable { await draft.perform(.refresh) }
            .disabled(draft.busy || submitting)
            .scrollDismissesKeyboard(.interactively)
        }
    }

    private func pick(_ tab: Screen.Settings.Tab) {
        if sources, tab.id == "triage" { open("/sources") }
        else { selectTab(tab.id) }
    }

    private var name: String {
        let heading = direct ? sections.first(where: { $0.id == sectionID })?.text ?? "Settings" : sources ? "Sources" : "Settings"
        return draft.changes == 0 ? heading : heading + " · \(draft.changes)"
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
            Button("Save changes", systemImage: "checkmark") { run(.save) }
                .frame(minWidth: 44, minHeight: 44).help("Save changes").keyboardShortcut("s")
        }
    }

    private func requestClose() {
        if draft.changes > 0 { leaving = true } else { leave() }
    }

    private var toolbarItems: [UIBarButtonItem] {
        var items = [UIBarButtonItem]()
        if draft.changes > 0 {
            items.append(PageToolbar.button("Discard changes", "arrow.uturn.backward") { discarding = true })
            items.append(PageToolbar.button("Save changes", "checkmark", key: "s") { run(.save) })
        }
        items.append(PageToolbar.button("Refresh settings", "arrow.clockwise", key: "r") { run(.refresh) })
        if sources, draft.page?.tabs.contains(where: { $0.id == "sources" }) == true {
            items.append(PageToolbar.button("Source settings", "gearshape") { open("/settings/sources") })
        }
        if sources, let path = draft.page?.tabs.first(where: { $0.id == sectionID })?.paths?.first {
            items.append(PageToolbar.button("Copy page link", "link") { copyLink(path) })
        }
        for item in items { item.isEnabled = isEnabled && !draft.busy && !submitting }
        if !sources && !pushed {
            items.append(PageToolbar.button("Close settings", "xmark", key: UIKeyCommand.inputEscape, action: requestClose))
        }
        return items
    }

    private var header: some View {
        HStack(spacing: 0) {
            editActions
            Button("Refresh settings", systemImage: "arrow.clockwise") { run(.refresh) }
                .frame(minWidth: 44, minHeight: 44).help("Refresh settings")
            Button("Close settings", systemImage: "xmark", action: requestClose).frame(minWidth: 44, minHeight: 44).help("Close settings")
        }.labelStyle(.iconOnly).disabled(draft.busy || submitting)
    }

    private func run(_ operation: SettingsDraft.Operation) {
        Task { await draft.perform(operation) }
    }

    @ViewBuilder private func content(_ tab: Screen.Settings.Tab) -> some View {
        let rows = tab.groups.filter { $0.parent == nil && $0.order != nil }
        let active = rows.first { $0.id == selected[tab.id] } ?? rows.first
        if tab.id == "tokens", let tokens { TokenPanel(access: tokens, editor: $tokenEditing) }
        if tab.groups.isEmpty {
            Text("No settings available").foregroundStyle(.secondary)
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
        }
        ForEach(tab.groups.filter { $0.parent == nil && $0.order == nil }) { group($0) }
        if rows.count > 1 {
            Section {
                ForEach(rows) { row in
                    HStack {
                        FilterSheet.choice(row.text, selected: row.id == active?.id, image: providerIcon(row)) { selected[tab.id] = row.id }
                        if !row.menu.isEmpty {
                            Menu { commands(row.menu) } label: {
                                Image(systemName: "ellipsis.circle")
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .accessibilityLabel("Actions for " + row.text)
                            .help("Actions for " + row.text)
                        }
                        handle(row)
                    }
                    .screenMenu(row.menu) { menu, _ in commands(menu) }
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
                }
            }
        }
        if let active {
            group(active, single: rows.count == 1).id("editor-" + active.id)
            ForEach(tab.groups.filter { $0.parent == active.id }) { group($0) }
        }
    }

    private static let groupIcons = [
        "projects": "folder", "setup": "wrench.and.screwdriver", "presets": "list.number",
        "models": "cpu", "schedule": "calendar.badge.clock", "concurrency": "square.stack.3d.up",
        "timing": "timer", "quota": "gauge.with.dots.needle.67percent", "cowtail": "bell",
        "milestones": "flag", "triage": "tray", "reports": "tray", "discovery": "magnifyingglass",
        "session": "bubble.left.and.bubble.right", "upstream": "shippingbox", "unconfigured": "shippingbox",
        "repair": "wrench", "access": "key"
    ]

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
        let menu = single ? group.menu.filter { $0.intent != "choose" } : group.head ?? group.menu
        let extras = menu.filter { entry in !group.actions.contains { $0.id == entry.id } }
        let kind = String(group.id.prefix { $0 != "." })
        Section {
            if let detail = group.detail {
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
            if let editor = group.editor {
                DisclosureGroup(editor, isExpanded: Binding(get: { expanded.contains(group.id) },
                    set: { if $0 { expanded.insert(group.id) } else { expanded.remove(group.id) } })) {
                    fields(group)
                }
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
            } else { fields(group) }
            if group.actions.count > 1 {
                HStack {
                    Spacer()
                    commands(group.actions, inline: true)
                }
                .buttonStyle(.borderless)
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
        } header: {
            HStack(spacing: 8) {
                if let image = providerIcon(group) {
                    FilterSheet.mark(image)
                } else if let icon = Self.groupIcons[kind] {
                    Image(systemName: icon).foregroundStyle(.tint).accessibilityHidden(true)
                }
                Text(verbatim: group.text)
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

    private func fields(_ group: Group) -> some View {
        ForEach(group.fields.filter { $0.visible(draft.values) }) { field in
            control(field)
                .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
        }
    }

    private func handle(_ row: Group) -> some View {
        Image(systemName: "line.3.horizontal").frame(width: 44, height: 44)
            .contentShape(Rectangle()).accessibilityLabel("Move " + row.text)
            .draggable(dragID + row.id)
            .dropDestination(for: String.self) { values, _ in
                guard let item = values.first, item.hasPrefix(dragID),
                      let source = draft.page?.tabs.flatMap(\.groups).first(where: { dragID + $0.id == item }),
                      source.order == row.order, source.id != row.id else { return false }
                selected[sectionID] = row.parent ?? row.id
                run(.stage(source.id + ":to:" + row.id))
                return true
            }
    }

    @ViewBuilder private func control(_ field: Screen.Form.Field) -> some View {
        let values = Binding(get: { draft.values }, set: { next in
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
        switch command.intent {
        case "choose": selected[sectionID] = key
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
        case "edit": expanded.insert(key)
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
            let rows = draft.page?.tabs.first { $0.id == tab }?.groups.filter { $0.parent == nil && $0.order != nil } ?? []
            Task {
                await draft.perform(.stage(key))
                guard draft.message == nil else { return }
                if let i = rows.firstIndex(where: { key.hasPrefix($0.id + ":") }) {
                    let next = i + (key.hasSuffix(":up") ? -1 : key.hasSuffix(":down") ? 1 : 0)
                    if rows.indices.contains(next) { selected[tab] = rows[next].id }
                } else if let added = draft.page?.tabs.first(where: { $0.id == tab })?.groups
                    .last(where: { $0.parent == nil && $0.order != nil && !rows.map(\.id).contains($0.id) }) {
                    selected[tab] = added.id
                }
            }
        default: break
        }
    }
}

private struct TokenPanel: View {
    @ObservedObject var access: TokenAccess
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var typeSize
    @Binding var editor: Bool
    @State private var selected: TokenAccess.Item?
    @State private var pending: Screen.Command?
    @State private var values = [String: String]()

    var body: some View {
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
                if editor {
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
                    HStack {
                        Button { cancel() } label: {
                            Image(systemName: "xmark")
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel("Cancel")
                        .buttonStyle(.bordered)
                        .buttonBorderShape(.circle)
                        .keyboardShortcut(.cancelAction)
                        .help("Cancel")
                        Spacer()
                        Button {
                            Task {
                                if await access.perform(selected == nil ? .create : .edit, item: selected, values: values) { cancel() }
                            }
                        } label: {
                            Image(systemName: "checkmark")
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel(selected == nil ? "Create token" : "Save token")
                        .buttonStyle(.borderedProminent)
                        .buttonBorderShape(.circle)
                        .keyboardShortcut(.defaultAction)
                        .help("Save token")
                        .disabled(!catalog.fields.allSatisfy { $0.accepts(values[$0.id] ?? "", draft: values) })
                    }
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
                } else {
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
            }
        } header: {
            HStack {
                Image(systemName: "key").foregroundStyle(.tint).accessibilityHidden(true)
                Text("MCP clients").font(.headline).foregroundStyle(Color.primary)
                Spacer()
                Button {
                    Task { await access.perform(.list) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Refresh tokens")
                .help("Refresh tokens")
                .disabled(editor)
            }
            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 2, trailing: 6))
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
        .fullScreenCover(isPresented: Binding(get: { access.disclosure != nil },
            set: { if !$0 { access.clearDisclosure() } })) { TokenDisclosure(access: access) }
        .onChange(of: phase) { _, next in if next != .active { access.clearDisclosure() } }
        .onDisappear { if access.disclosure == nil { access.clearDisclosure() } }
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
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
            .navigationTitle("New token")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                Button("Done", systemImage: "checkmark") { access.clearDisclosure() }.help("Done")
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            access.clearDisclosure()
        }
        .onDisappear { access.clearDisclosure() }
    }
}
