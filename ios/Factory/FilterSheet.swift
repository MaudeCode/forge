import SwiftUI
import FactoryCore

struct FilterSheet: View {
    private static let detailColor = Color(uiColor: .label).opacity(0.8)
    @Environment(\.dismiss) private var dismiss
    @State private var form: FilterForm
    @State private var text: String
    @State private var optionQuery = ""
    @State private var path = NavigationPath()
    @State private var busy = false
    @State private var failed = false
    private let update: (FilterForm, [String: [String]], String, Bool) async throws -> FilterForm

    init(form: FilterForm, update: @escaping (FilterForm, [String: [String]], String, Bool) async throws -> FilterForm) {
        _form = State(initialValue: form)
        _text = State(initialValue: form.text)
        self.update = update
    }

    var body: some View {
        NavigationStack(path: $path) {
            Form {
                if !form.searchLabel.isEmpty {
                    Section {
                        Self.search(form.searchLabel, text: $text) {
                            if text.utf16.count <= (form.maxLength ?? 4096) { submit(form.values, apply: true) }
                        }
                    }
                }
                Section {
                    ForEach(form.fields) { field in
                        NavigationLink(value: field.key) {
                            LabeledContent(field.label) {
                                Text(summary(field)).foregroundStyle(field.active.isEmpty ? Self.detailColor : Color.accentColor)
                                    .lineLimit(2).multilineTextAlignment(.trailing)
                            }.font(.subheadline).frame(minHeight: 34)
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
                                Self.choice(option.title, selected: selected) {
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
        .interactiveDismissDisabled(busy)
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
        busy = true
        Task { @MainActor in
            defer { busy = false }
            do {
                form = try await update(form, values, text, apply)
                if apply { dismiss() }
                else if pop && !path.isEmpty { path.removeLast() }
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

    static func choice(_ title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(verbatim: title).foregroundStyle(Color(uiColor: .label))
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

    static func providerName(_ raw: String) -> String {
        let fields = raw.components(separatedBy: " · ")
        guard let driver = fields.first, let name = ["claudeAgent": "Claude", "codex": "Codex", "antigravity": "Antigravity"][driver] else { return raw }
        return ([name] + fields.dropFirst().filter { $0 != driver }).joined(separator: " · ")
    }

    // Keep labels in place as a draft changes, including the first keystroke.
    static func editor(_ field: Screen.Form.Field, draft: Binding<[String: String]>,
                       largeText: Bool, showSegmentTitle: Bool = true) -> some View {
        let showTitle = field.control == "text" ||
            (field.control == "segment" && showSegmentTitle && !largeText && field.choices(draft.wrappedValue).count <= 3)
        return VStack(alignment: .leading, spacing: 6) {
            if showTitle {
                Text(verbatim: field.text).font(.footnote.weight(.medium))
                    .foregroundStyle(Color.primary.opacity(0.76)).accessibilityHidden(true)
            }
            control(field, draft: draft, largeText: largeText)
                .disabled(field.available == false)
        }
        .font(.subheadline)
        .padding(.vertical, showTitle ? 4 : 1)
        .frame(minHeight: 36)
    }

    @ViewBuilder
    static func control(_ field: Screen.Form.Field, draft: Binding<[String: String]>, largeText: Bool) -> some View {
        let value = Binding(get: { draft.wrappedValue[field.id] ?? field.initial },
                            set: { draft.wrappedValue[field.id] = $0 })
        let choices = field.choices(draft.wrappedValue)
        switch field.control {
        case "search": search(field.text, text: value)
        case "text":
            let hint = field.id == "tickets" ? (field.required == true ? "Ticket key" : "Next eligible ticket") :
                field.text.hasPrefix("Add ") ? field.text : "Enter " + field.text.lowercased()
            TextField(field.text, text: value, prompt: Text(verbatim: hint).foregroundStyle(Color.primary.opacity(0.62)))
                .font(.body)
                .padding(.horizontal, 12).frame(minHeight: 44)
                .background(Color.primary.opacity(0.065), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityLabel(field.text)
        case "toggle", "switch":
            Toggle(field.text, isOn: Binding(get: { value.wrappedValue == "true" },
                                             set: { value.wrappedValue = String($0) }))
        case "segment", "picker":
            let picker = Picker(field.text, selection: value) {
                if !choices.contains(where: { $0.id == value.wrappedValue }) {
                    Text(value.wrappedValue.isEmpty ? "Select" : value.wrappedValue).tag(value.wrappedValue)
                }
                ForEach(choices) { option in
                    Text(verbatim: field.id.hasSuffix(".provider") ? providerName(option.text) : option.text).tag(option.value)
                }
            }
            if field.control == "segment", choices.count <= 3, !largeText {
                picker.pickerStyle(.segmented)
            } else { picker.pickerStyle(.menu) }
        case "chips":
            let selected = value.wrappedValue.split(separator: ",").map(String.init)
            let names = choices.filter { selected.contains($0.id) }.map(\.text)
            Menu {
                ForEach(choices) { option in
                    Toggle(option.text, isOn: Binding(get: {
                        (draft.wrappedValue[field.id] ?? field.initial).split(separator: ",").contains(Substring(option.id))
                    }, set: { enabled in
                        let current = (draft.wrappedValue[field.id] ?? field.initial).split(separator: ",")
                        if current.contains(Substring(option.id)) != enabled { toggle(option.id, in: field, draft: draft) }
                    }))
                }
            } label: {
                HStack {
                    Text(verbatim: field.text).foregroundStyle(Color.primary)
                    Spacer()
                    let all = field.id == "limits" && !names.isEmpty && names.count == choices.count
                    Text(verbatim: names.isEmpty ? "None" : all ? "All \(names.count)" : names.joined(separator: ", "))
                        .multilineTextAlignment(.trailing)
                    Image(systemName: "chevron.up.chevron.down").font(.caption.weight(.semibold))
                }.frame(minHeight: 44).contentShape(Rectangle())
            }
            .menuActionDismissBehavior(.disabled)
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
                                Text(verbatim: field.text)
                                Spacer()
                                if field.control == "slots" {
                                    Menu {
                                        ForEach(choices) { option in
                                            Button { value.wrappedValue = option.id } label: {
                                                if option.id == value.wrappedValue { Label(option.text, systemImage: "checkmark") }
                                                else { Text(verbatim: option.text) }
                                            }
                                        }
                                    } label: {
                                        HStack(spacing: 4) {
                                            Text(String(number.wrappedValue)).fontWeight(.semibold).monospacedDigit()
                                            Image(systemName: "chevron.down").font(.caption2)
                                        }.frame(minWidth: 44, minHeight: 44)
                                    }
                                    .accessibilityLabel(field.text + " presets").help(field.text + " presets")
                                } else { Text(String(number.wrappedValue)).fontWeight(.semibold).monospacedDigit() }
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
