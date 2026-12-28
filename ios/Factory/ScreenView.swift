import FactoryCore
import SwiftUI

struct ScreenView: View {
    let title: String
    let load: ([String: String]) async throws -> Screen
    let follow: (String, Bool) -> Void
    let close: () -> Void
    var inline = false
    var address: String?
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase
    @State private var page: Screen?
    @State private var failed = false
    @State private var applied = [String: String]()
    @State private var draft = [String: String]()
    @State private var request = 0
    @State private var pending: Screen.Command?
    @State private var pendingPath: String?

    static func symbol(_ name: String?, fallback: String = "ellipsis.circle") -> String {
        guard let name, name.utf8.count <= 80, UIImage(systemName: name) != nil else { return fallback }
        return name
    }

    var body: some View {
        VStack(spacing: 0) {
            ViewThatFits(in: .horizontal) {
                HStack {
                    heading.fixedSize()
                    Spacer()
                    actions
                }
                VStack(alignment: .leading) {
                    heading
                    actions
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            Group {
                if let page {
                    List {
                        if let head = page.head, head.supported { row(head) }
                        if let form = page.form {
                            Section {
                                ForEach(form.fields.filter { $0.visible(draft) }) { field in
                                    FilterSheet.control(field, draft: $draft, largeText: typeSize.isAccessibilitySize)
                                        .disabled(field.available == false)
                                    if field.available != false, !field.accepts(draft[field.id] ?? "", draft: draft) {
                                        Text("Check \(field.text)").font(.footnote).foregroundStyle(.red)
                                    }
                                }
                            }
                        }
                        if let message = page.message {
                            Label(message, systemImage: page.state == "error" ? "exclamationmark.triangle" : "magnifyingglass")
                                .foregroundStyle(.secondary)
                        }
                        ForEach(page.sections.filter { ($0.when?.matches(draft) ?? true) && $0.rows.contains(where: \.supported) }) { section in
                            Section {
                                ForEach(section.rows.filter(\.supported)) { item in row(item) }
                            } header: {
                                if let heading = section.heading {
                                    HStack {
                                        Text(verbatim: heading.text)
                                        Spacer()
                                        buttons(heading.buttons)
                                    }.contextMenu { buttons(heading.menu, menu: true) }
                                }
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                    .contentMargins(.top, 8, for: .scrollContent)
                    .scrollDismissesKeyboard(.interactively)
                    .refreshable { reload() }
                    .id(request)
                } else if failed {
                    ContentUnavailableView {
                        Label("Couldn’t load this page", systemImage: "wifi.exclamationmark")
                    } actions: {
                        Button("Retry", systemImage: "arrow.clockwise") { reload() }
                            .labelStyle(.iconOnly).help("Retry")
                    }
                } else {
                    ProgressView("Loading \(title)")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .alert(item: $pending) { command in
                let dialog = command.dialog!
                return Alert(title: Text(verbatim: dialog.title), message: Text(verbatim: dialog.message),
                             primaryButton: .default(Text(verbatim: dialog.confirm)) { perform(command, path: pendingPath) },
                             secondaryButton: .cancel())
            }
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .environment(\.openURL, OpenURLAction { _ in .discarded })
        .transaction { if reduceMotion { $0.disablesAnimations = true } }
        .onChange(of: phase) { _, next in if next == .active { reload() } }
        .task(id: request) {
            do {
                let result = try await load(applied)
                try Task.checkCancellation()
                draft = result.form?.initial ?? [:]
                page = result
            } catch {
                guard !Task.isCancelled else { return }
                if case LiveError.missing = error { close() }
                else if case LiveError.revoked = error { close() }
                else { failed = true }
            }
        }
    }

    private var heading: some View {
        Text(verbatim: page?.panel.text ?? title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
    }

    private var actions: some View {
        HStack(spacing: 8) {
            let exit = inline ? "Show full run" : "Close"
            Button(exit, systemImage: inline ? "safari" : "xmark", action: close).help(exit)
            buttons(page?.panel.buttons)
            if let menu = page?.panel.menu, !menu.isEmpty {
                Menu("More", systemImage: "ellipsis.circle") { buttons(menu, menu: true) }.help("More")
            }
            buttons(page?.form?.buttons).buttonStyle(.glassProminent)
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .controlSize(.large)
    }

    private func reload() {
        pending = nil
        page = nil
        failed = false
        request += 1
    }

    private func enabled(_ command: Screen.Command, path: String?) -> Bool {
        guard let page, command.available != false, command.supported else { return false }
        switch command.intent {
        case "refresh": return true
        case "open", "copyLink": return path != nil
        case "apply":
            return page.state != "error" && page.form?.submission(draft) != nil
        default: return false
        }
    }

    private func perform(_ command: Screen.Command, path: String?) {
        guard enabled(command, path: path) else { return }
        switch command.intent {
        case "refresh": reload()
        case "apply":
            guard let values = page?.form?.submission(draft) else { return }
            applied = values
            reload()
        case "open", "copyLink":
            if let path { follow(path, command.intent == "copyLink") }
        default: break
        }
    }

    private func buttons(_ commands: [Screen.Command]?, path: String? = nil, menu: Bool = false) -> some View {
        ForEach(commands ?? []) { command in
            let button = Button(command.text, systemImage: Self.symbol(command.symbol)) {
                if command.dialog != nil { pendingPath = path; pending = command }
                else { perform(command, path: path) }
            }.disabled(!enabled(command, path: path)).help(command.text)
            if menu { button }
            else { button.labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44) }
        }
    }

    private func tint(_ tone: String?) -> Color {
        switch tone {
        case "attention": .orange
        case "ok": .green
        case "on": .accentColor
        default: .secondary
        }
    }

    @ViewBuilder
    private func content(_ item: Screen.Row) -> some View {
        switch item.kind {
        case "count": LabeledContent(item.text, value: String(item.value ?? 0)).monospacedDigit()
        case "meter":
            let value = item.value ?? 0, total = item.total ?? 0
            ProgressView(value: Double(value), total: Double(max(total, 1))) {
                Text(verbatim: item.text)
            } currentValueLabel: { Text("\(value) of \(total)") }
            .accessibilityValue("\(value) of \(total)")
        case "notice":
            Label(item.text, systemImage: Self.symbol(item.symbol, fallback: "info.circle")).foregroundStyle(tint(item.tone))
        case "markdown":
            // Inline emphasis only. Never resolve an image, autolink, HTML tag or Markdown destination.
            if !item.text.contains(where: { "<[]".contains($0) }),
               var text = try? AttributedString(markdown: item.text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
                let _ = text.link = nil
                Text(text)
            } else { Text(verbatim: item.text) }
        default:
            VStack(alignment: .leading, spacing: 5) {
                if let metadata = item.metadata {
                    if item.kind == "timeline", let date = Date.forgeTimestamp(metadata) {
                        Text(date.formatted(date: .abbreviated, time: .shortened)).font(.caption).foregroundStyle(.secondary)
                    } else { Text(verbatim: metadata).font(.caption).foregroundStyle(.secondary) }
                }
                Text(verbatim: item.text).font(.headline)
                if let detail = item.detail { Text(verbatim: detail).foregroundStyle(.secondary) }
                if let status = item.status { Text(verbatim: status.text).font(.subheadline).foregroundStyle(tint(status.tone)) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func row(_ item: Screen.Row) -> some View {
        let path = item.link == nil ? address : item.link?.path
        return HStack {
            if let path = item.link?.path {
                Button { follow(path, false) } label: {
                    HStack {
                        content(item)
                        Image(systemName: "chevron.forward").accessibilityHidden(true)
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityHint("Open in dashboard")
            } else { content(item) }
            buttons(item.buttons, path: path).buttonStyle(.borderless)
        }
        .contextMenu { buttons(item.menu, path: path, menu: true) }
    }
}
