import SwiftUI
import FactoryCore

struct FilterSheet: View {
    static func needsFullHeight(_ form: FilterForm, accessibilitySize: Bool) -> Bool {
        form.fields.count > 4 || accessibilitySize
    }

    private static let detailColor = Color(uiColor: .label).opacity(0.8)
    @Environment(\.dismiss) private var dismiss
    @State private var form: FilterForm
    @State private var text: String
    @State private var optionQuery = ""
    @State private var path = NavigationPath()
    @State private var busy = false
    @State private var failed = false
    @State private var catalogRevision = 0
    @State private var staleCatalog = false
    private let update: (FilterForm, [String: [String]], String, Bool) async throws -> FilterForm

    init(form: FilterForm, update: @escaping (FilterForm, [String: [String]], String, Bool) async throws -> FilterForm) {
        _form = State(initialValue: form)
        _text = State(initialValue: form.text)
        self.update = update
    }

    var body: some View {
        NavigationStack(path: $path) {
            Form {
                if staleCatalog {
                    Button("Retry updating choices", systemImage: "arrow.clockwise") { catalogRevision += 1 }
                        .disabled(busy)
                }
                if !form.searchLabel.isEmpty {
                    Section {
                        Self.search(form.searchLabel, text: $text) {
                            if text.utf16.count <= (form.maxLength ?? 4096) { submit(form.values, apply: true) }
                        }
                    }
                    if let limit = form.maxLength, text.utf16.count > limit {
                        Text("Search is limited to \(limit) characters.").font(.footnote).foregroundStyle(.red)
                    }
                }
                Section {
                    ForEach(form.fields) { field in
                        if !field.multiple && (2...3).contains(field.options.count) && field.selected.count == 1 &&
                            field.options.allSatisfy({ $0.title.count <= 14 }) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(field.label).font(.subheadline)
                                Picker(field.label, selection: Binding(get: { field.selected.first ?? "" }, set: { choice in
                                    submit(form.values.merging([field.key: [choice]]) { _, new in new })
                                })) {
                                    ForEach(field.options) { option in Text(option.title).tag(option.id) }
                                }.pickerStyle(.segmented).disabled(busy)
                            }
                        } else {
                            NavigationLink(value: field.key) {
                                LabeledContent {
                                    HStack(spacing: 6) {
                                        if field.selected.count == 1, let value = field.selected.first,
                                           let image = Self.optionImage(field.key, value: value) {
                                            Self.mark(image, size: 16)
                                        }
                                        Text(summary(field)).foregroundStyle(field.active.isEmpty ? Self.detailColor : Color.primary)
                                            .fontWeight(field.active.isEmpty ? .regular : .semibold)
                                            .lineLimit(2).multilineTextAlignment(.trailing)
                                    }
                                } label: {
                                    HStack(spacing: 10) {
                                        if let image = Self.filterSymbol(field.key) { Self.mark(image) }
                                        Text(verbatim: field.label)
                                    }
                                }.font(.subheadline).frame(minHeight: 34)
                            }
                            .accessibilityLabel(Text(verbatim: field.label + ", " + summary(field)))
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
            .navigationTitle(form.title ?? "Filters")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", systemImage: "xmark") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(form.title == nil ? "Clear filters" : "Reset options", systemImage: "arrow.counterclockwise") {
                        text = ""
                        submit(Dictionary(uniqueKeysWithValues: form.fields.map { ($0.key, $0.reset) }))
                    }.disabled(busy || (text.isEmpty && !form.fields.contains { $0.selected != $0.reset }))
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(form.title == nil ? "Apply filters" : "Apply options", systemImage: "checkmark") { submit(form.values, apply: true) }
                        .disabled(busy || text.utf16.count > (form.maxLength ?? 4096))
                        .keyboardShortcut(.defaultAction)
                }
            }
            .navigationDestination(for: String.self) { key in
                if let field = form.fields.first(where: { $0.key == key }) {
                    let needle = optionQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                    let shown = needle.isEmpty || field.options.count <= 10 ? field.options
                        : field.options.filter { $0.title.localizedCaseInsensitiveContains(needle) }
                    List {
                        if field.options.count > 10 {
                            Section {
                                Self.search("Find " + field.label.lowercased(), text: $optionQuery)
                            }
                        }
                        Section {
                            ForEach(shown) { option in
                                let selected = field.selected.contains(option.id)
                                Self.choice(option.title, selected: selected, image: Self.optionImage(key, value: option.id)) {
                                    var values = form.values
                                    if field.multiple {
                                        values[key] = selected ? field.selected.filter { $0 != option.id } : field.selected + [option.id]
                                    } else {
                                        values[key] = [option.id]
                                    }
                                    submit(values, pop: !field.multiple)
                                }
                            }
                        }
                    }
                    .scrollContentBackground(.hidden)
                    .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
                    .disabled(busy)
                    .navigationTitle(field.label)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button(form.title == nil ? "Apply filters" : "Apply options", systemImage: "checkmark") {
                                submit(form.values, apply: true)
                            }.disabled(busy || text.utf16.count > (form.maxLength ?? 4096))
                        }
                        if field.multiple {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button("Clear " + field.label.lowercased(), systemImage: "arrow.counterclockwise") {
                                    var values = form.values
                                    values[key] = field.reset
                                    submit(values)
                                }
                                .disabled(busy || field.selected == field.reset)
                            }
                        }
                    }
                    .onDisappear { optionQuery = "" }
                    .overlay {
                        if field.options.isEmpty { ContentUnavailableView("No choices available", systemImage: "line.3.horizontal.decrease") }
                        else if shown.isEmpty {
                            ContentUnavailableView("No matching " + field.label.lowercased(), systemImage: "magnifyingglass")
                                .allowsHitTesting(false)
                        }
                    }
                }
            }
            .alert("Couldn’t apply changes", isPresented: $failed) {
                Button("OK") {}
            } message: {
                Text("Return to the list and try again.")
            }
        }
        // Keep the medium sheet's translucent material out from behind the form and its pickers.
        .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
        .overlay { if busy { ProgressView("Applying filters").padding().background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16)) } }
        .interactiveDismissDisabled(busy)
        .task(id: catalogRevision) {
            guard catalogRevision > 0, !busy else { return }
            // A changed project can offer a new tag catalog. Coalesce rapid
            // choices without disabling the list or applying the draft.
            let values = form.values, query = text
            do {
                try await Task.sleep(for: .milliseconds(180))
                let refreshed = try await update(form, values, query, false)
                guard !Task.isCancelled, !busy, form.values == values else { return }
                form = refreshed
                staleCatalog = false
            } catch {
                if !Task.isCancelled && !busy { staleCatalog = true }
            }
        }
    }

    private func summary(_ field: FilterForm.Field) -> String {
        if field.selected.count == 1, let id = field.selected.first {
            return field.options.first { $0.id == id }?.title ?? id
        }
        if field.selected.isEmpty { return field.emptyLabel ?? (form.title == nil ? "Any" : "None") }
        return "\(field.selected.count) selected"
    }

    private func submit(_ values: [String: [String]], apply: Bool = false, pop: Bool = false) {
        guard !busy else { return }
        if !apply {
            form.select(values)
            catalogRevision += 1
            if pop && !path.isEmpty { path.removeLast() }
            return
        }
        busy = true
        catalogRevision += 1
        Task { @MainActor in
            defer { busy = false }
            do {
                form = try await update(form, values, text, apply)
                dismiss()
            } catch {
                failed = true
            }
        }
    }
}

extension FilterSheet {
    static func search(_ label: String, text: Binding<String>, onSubmit: (() -> Void)? = nil) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            TextField(label, text: text, prompt: Text(label).foregroundStyle(Self.detailColor))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(onSubmit == nil ? .done : .search)
                .onSubmit { onSubmit?() }
            if !text.wrappedValue.isEmpty {
                Button { text.wrappedValue = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(Self.detailColor)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Clear search")
                .buttonStyle(.borderless)
                .help("Clear search")
            }
        }
    }

    static func choice(_ title: String, selected: Bool, image: UIImage? = nil, detail: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                if let image { mark(image) }
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: title).foregroundStyle(Color(uiColor: .label))
                    if let detail, !detail.isEmpty {
                        Text(verbatim: detail).font(.footnote.monospaced()).foregroundStyle(detailColor)
                            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer()
                if selected { Image(systemName: "checkmark").accessibilityHidden(true) }
            }
            .frame(minHeight: 36)
            .contentShape(Rectangle())
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

// The sheet's search and selection rows also render server-owned drafts.
extension FilterSheet {
    static func toggle(_ id: String, in field: Screen.Form.Field, draft: Binding<[String: String]>) {
        var ids = (draft.wrappedValue[field.id] ?? field.initial).split(separator: ",").map(String.init)
        if ids.contains(id) { ids.removeAll { $0 == id } } else { ids.append(id) }
        draft.wrappedValue[field.id] = ids.joined(separator: ",")
    }

    // UIKit rail items and SwiftUI choices share the same provider artwork.
    // A model name alone never identifies the provider of a custom instance.
    static func provider(_ raw: String?) -> (name: String, asset: String)? {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "claudeagent", "claude": ("Claude", "claude")
        case "codex", "openai": ("Codex", "openai")
        case "antigravity": ("Antigravity", "antigravity")
        default: nil
        }
    }

    static func providerName(_ raw: String) -> String {
        let fields = raw.components(separatedBy: " · ")
        guard let driver = fields.first, let info = provider(driver) else { return raw }
        return ([info.name] + fields.dropFirst().filter { $0 != driver }).joined(separator: " · ")
    }

    private static let claudeIcon = UIImage(named: "claude")?.withTintColor(.systemOrange, renderingMode: .alwaysOriginal)

    static func providerImage(_ driver: String?) -> UIImage? {
        if driver == "auto" { return UIImage(systemName: "bolt.fill") }
        guard let info = provider(driver) else { return nil }
        return info.asset == "claude" ? claudeIcon : UIImage(named: info.asset)
    }

    static func filterSymbol(_ key: String) -> UIImage? {
        let symbol = ["providers": "cpu", "projects": "folder", "tags": "tag", "tagsNot": "tag.slash",
                      "tagMode": "square.stack", "difficulties": "chart.bar", "priorities": "flag",
                      "epicTickets": "square.stack.3d.up", "order": "arrow.up.arrow.down", "state": "circle.dotted",
                      "view": "externaldrive", "repository": "folder", "ownership": "person.2", "sort": "arrow.up.arrow.down"][key]
        return symbol.flatMap { UIImage(systemName: $0) }
    }

    static func optionImage(_ key: String, value: String, text: String? = nil,
                            drivers: [String: String] = [:]) -> UIImage? {
        if key.hasSuffix(".provider") {
            return providerImage(text?.components(separatedBy: " · ").first ?? value)
        }
        if key == "provider" || key == "providers" { return providerImage(value) }
        if key == "model" || key.hasSuffix(".model") {
            return providerImage(value == "auto" ? value : drivers[value]) ?? UIImage(systemName: "cpu")
        }
        let symbol: String?
        switch key {
        case "limits": symbol = ["idle": "clock", "reserve": "gauge.with.dots.needle.67percent",
                                 "labels": "tag", "providers": "square.stack.3d.up"][value]
        case "project", "repository": symbol = "folder"
        case "view": symbol = ["present": "tray.full", "ready": "checkmark.circle", "blocked": "hand.raised", "inuse": "lock"][value]
        case "ownership": symbol = ["factory": "play.circle", "t3-only": "bubble.left", "shared": "person.2",
                                     "orphan": "person.slash", "unknown": "questionmark.circle"][value]
        case "sort": symbol = ["action": "checklist", "repository": "folder", "branch": "arrow.triangle.branch",
                                "path": "folder.badge.gearshape", "attempt": "clock", "size": "externaldrive"][value]
        case "permissions": symbol = ["read": "eye", "dispatch": "play.circle", "stop": "stop.circle",
                                       "dismiss": "minus.circle", "plans": "square.stack.3d.up"][value]
        case "afterPlanId": symbol = value == "none" ? "bolt" : "arrow.turn.down.right"
        case "state": symbol = ["open": "play.circle", "running": "waveform", "waiting": "bell", "complete": "checkmark.circle",
                                "dismissed": "minus.circle", "all": "tray.full"][value]
        case "order": symbol = ["newest": "arrow.down", "oldest": "arrow.up", "priority": "flag", "queue": "list.number",
                                "project": "folder", "title": "textformat.abc"][value]
        case "appearance": symbol = ["light": "sun.max", "dark": "moon", "system": "circle.lefthalf.filled"][value]
        case "priorities": symbol = ["urgent": "exclamationmark.triangle.fill", "high": "arrow.up", "medium": "minus",
                                     "low": "arrow.down", "none": "flag.slash"][value]
        case "difficulties": return bars[value]
        case "schedule.on", "schedule.off":
            if let split = value.firstIndex(of: "@") { return providerImage(String(value[..<split])) }
            symbol = ["manual": "hand.tap", "at": "calendar.badge.clock"][value]
        case "kind": symbol = ["all": "list.bullet", "runs": "play.circle", "decision": "checkmark.shield", "cleanup": "trash", "triage": "tray"][value]
        default: return nil
        }
        return symbol.flatMap { UIImage(systemName: $0) }
    }

    // Three rising bars with one to three lit, as on the web dashboard.
    private static let bars = ["low": 1, "med": 2, "high": 3].mapValues { lit in
        UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20)).image { _ in
            for (index, height) in [8.0, 14, 20].enumerated() {
                UIColor.black.withAlphaComponent(index < lit ? 1 : 0.3).setFill()
                UIBezierPath(roundedRect: CGRect(x: Double(index) * 7, y: 20 - height, width: 5.5, height: height), cornerRadius: 1.5).fill()
            }
        }.withRenderingMode(.alwaysTemplate)
    }

    static func mark(_ image: UIImage, size: CGFloat = 18, color: Color = .primary) -> some View {
        // SwiftUI discards the tint of a resized vector UIImage.
        let original = image.renderingMode == .alwaysOriginal && image !== claudeIcon
        return Image(uiImage: image).renderingMode(original ? .original : .template).resizable().scaledToFit()
            .foregroundStyle(image === claudeIcon ? Color.orange : color)
            .frame(width: size, height: size).accessibilityHidden(true)
    }

    @ViewBuilder static func optionLabel(_ title: String, image: UIImage?) -> some View {
        if let image {
            Label { Text(verbatim: title) } icon: { Image(uiImage: image) }
        } else { Text(verbatim: title) }
    }

    // Keep labels in place as a draft changes, including the first keystroke.
    static func editor(_ field: Screen.Form.Field, draft: Binding<[String: String]>,
                       largeText: Bool, showSegmentTitle: Bool = true, choosingTickets: Bool = false,
                       drivers: [String: String] = [:], palette: [String: UIColor] = [:]) -> some View {
        let ticketLabel = choosingTickets ? "Ticket numbers or keys" : nil
        let showTitle = field.control == "text" ||
            (field.control == "segment" && showSegmentTitle && !largeText && field.choices(draft.wrappedValue).count <= 3)
        return VStack(alignment: .leading, spacing: 6) {
            if showTitle {
                Text(verbatim: ticketLabel ?? field.text).font(.footnote.weight(.medium))
                    .foregroundStyle(Color.primary.opacity(0.76)).accessibilityHidden(true)
            }
            control(field, draft: draft, largeText: largeText, drivers: drivers, palette: palette,
                    ticketLabel: ticketLabel)
                .disabled(field.available == false)
        }
        .font(.subheadline)
        .padding(.vertical, showTitle ? 4 : 1)
        .frame(minHeight: 36)
    }

    @ViewBuilder
    static func control(_ field: Screen.Form.Field, draft: Binding<[String: String]>, largeText: Bool, drivers: [String: String] = [:], palette: [String: UIColor] = [:],
                        ticketLabel: String? = nil) -> some View {
        let value = Binding(get: { draft.wrappedValue[field.id] ?? field.initial },
                            set: { draft.wrappedValue[field.id] = $0 })
        let choices = field.choices(draft.wrappedValue)
        switch field.control {
        case "search": search(field.text, text: value)
        case "text":
            let hint = field.id == "tickets" ? (field.required == true ? "Ticket key" : "Next eligible ticket") :
                field.text.hasPrefix("Add ") ? field.text : "Enter " + field.text.lowercased()
            TextField(ticketLabel ?? field.text, text: value, prompt: Text(verbatim: ticketLabel == nil ? hint : "42, 57, APP-81").foregroundStyle(Color.primary.opacity(0.62)))
                .font(.body)
                .padding(.horizontal, 12).frame(minHeight: 44)
                .background(Color.primary.opacity(0.065), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityLabel(ticketLabel ?? field.text)
        case "toggle", "switch":
            Toggle(field.text, isOn: Binding(get: { value.wrappedValue == "true" },
                                             set: { value.wrappedValue = String($0) }))
        case "segment", "picker":
            let segmented = !largeText && (2...3).contains(choices.count) &&
                (field.control == "segment" || field.id.hasPrefix("cowtail.") || field.id.hasPrefix("schedule.")) &&
                choices.allSatisfy { $0.text.count <= 14 }
            let picker = Picker(field.text, selection: value) {
                if !choices.contains(where: { $0.id == value.wrappedValue }) {
                    Text(value.wrappedValue.isEmpty ? "Select" : value.wrappedValue).tag(value.wrappedValue)
                }
                ForEach(choices) { option in
                    let title = field.id.hasSuffix(".provider") ? providerName(option.text) : option.text
                    let swatch = field.id == "palette" ? palette[option.id].flatMap {
                        UIImage(systemName: "circle.fill")?.withTintColor($0, renderingMode: .alwaysOriginal)
                    } : nil
                    let icon = swatch ?? optionImage(field.id, value: option.id, text: option.text, drivers: drivers)
                    optionLabel(title, image: segmented ? nil : icon).tag(option.value)
                }
            }
            if segmented {
                picker.pickerStyle(.segmented)
            } else if let current = choices.first(where: { $0.id == value.wrappedValue }),
                      field.id == "palette" || optionImage(field.id, value: current.id, text: current.text, drivers: drivers) != nil {
                Menu {
                    picker.pickerStyle(.inline)
                } label: {
                    HStack(spacing: 8) {
                        Text(verbatim: field.text)
                        Spacer(minLength: 6)
                        if field.id == "palette", let color = palette[current.id] {
                            Circle().fill(Color(uiColor: color)).frame(width: 14, height: 14)
                        } else if let icon = optionImage(field.id, value: current.id, text: current.text, drivers: drivers) {
                            mark(icon)
                        }
                        Text(verbatim: field.id.hasSuffix(".provider") ? providerName(current.text) : current.text)
                            .fontWeight(.medium).multilineTextAlignment(.trailing)
                        Image(systemName: "chevron.up.chevron.down").font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }.frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(field.text)
            } else { picker.pickerStyle(.menu) }
        case "chips":
            let selected = value.wrappedValue.split(separator: ",").map(String.init)
            let names = choices.filter { selected.contains($0.id) }.map(\.text)
            Menu {
                ForEach(choices) { option in
                    Toggle(isOn: Binding(get: {
                        (draft.wrappedValue[field.id] ?? field.initial).split(separator: ",").contains(Substring(option.id))
                    }, set: { enabled in
                        let current = (draft.wrappedValue[field.id] ?? field.initial).split(separator: ",")
                        if current.contains(Substring(option.id)) != enabled { toggle(option.id, in: field, draft: draft) }
                    })) {
                        optionLabel(option.text, image: optionImage(field.id, value: option.id))
                    }
                }
            } label: {
                HStack {
                    Text(verbatim: field.text).foregroundStyle(Color.primary)
                    Spacer()
                    let all = field.id == "limits" && names.count > 1 && names.count == choices.count
                    if field.id == "limits", names.count == 1, let id = selected.first,
                       let image = optionImage(field.id, value: String(id)) { mark(image) }
                    Text(verbatim: names.isEmpty ? "None" : all ? "All \(names.count)" : names.joined(separator: ", "))
                        .foregroundStyle(Color.primary).fontWeight(.medium).multilineTextAlignment(.trailing)
                    Image(systemName: "chevron.up.chevron.down").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }.frame(minHeight: 44).contentShape(Rectangle())
            }
            .menuActionDismissBehavior(.disabled)
            .accessibilityLabel(field.text)
            .accessibilityValue(names.isEmpty ? "None" : names.joined(separator: ", "))
            .buttonStyle(.borderless)
            .help(field.text)
        case "datetime":
            if let date = Date.forgeTimestamp(field.initial) {
                DatePicker(field.text, selection: Binding(get: { Date.forgeTimestamp(value.wrappedValue) ?? date },
                                                         set: { value.wrappedValue = $0.ISO8601Format() }))
            }
        case "stepper", "range", "slots":
            if let low = field.min, let high = field.max {
                let number = Binding(get: { min(high, max(low, Int(value.wrappedValue) ?? low)) },
                                     set: { value.wrappedValue = String($0) })
                if field.unlimited == true {
                    Toggle("\(field.text) unlimited", isOn: Binding(get: { value.wrappedValue == "unlimited" },
                            set: { value.wrappedValue = $0 ? "unlimited" : String(low) }))
                }
                if value.wrappedValue != "unlimited" {
                    if field.control == "range" {
                        HStack {
                            Text(verbatim: field.text)
                            Spacer()
                            Text(String(number.wrappedValue)).monospacedDigit().fontWeight(.semibold)
                        }
                        Slider(value: Binding(get: { Double(number.wrappedValue) }, set: { number.wrappedValue = Int($0.rounded()) }),
                               in: Double(low)...Double(high), step: Double(field.step ?? 1)) { Text(field.text) }
                    } else {
                        HStack(spacing: 8) {
                            HStack {
                                if field.id.hasPrefix("concurrency."), let image = providerImage(field.text) {
                                    mark(image)
                                }
                                Text(verbatim: field.text)
                                Spacer()
                                Text(String(number.wrappedValue)).fontWeight(.semibold).monospacedDigit()
                            }
                            Stepper(field.text, value: number, in: low...high, step: field.step ?? 1)
                                .labelsHidden().accessibilityLabel(field.text)
                                .accessibilityValue(String(number.wrappedValue))
                        }
                    }
                }
            }
        default: EmptyView()
        }
    }
}
