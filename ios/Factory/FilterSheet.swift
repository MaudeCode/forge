import SwiftUI
import FactoryCore

struct FilterSheet: View {
    private static let detailColor = Color(uiColor: .label).opacity(0.8)
    @Environment(\.dismiss) private var dismiss
    @State private var form: FilterForm
    @State private var text: String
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
                                Text(summary(field)).foregroundStyle(Self.detailColor)
                            }
                        }
                    }
                }
                Button(form.title == nil ? "Clear filters" : "Reset options", systemImage: "xmark.circle") {
                    text = ""
                    submit(Dictionary(uniqueKeysWithValues: form.fields.map { ($0.key, $0.reset) }))
                }
                .tint(.primary)
                .disabled(busy || (text.isEmpty && !form.fields.contains { $0.selected != $0.reset }))
            }
            .scrollContentBackground(.hidden)
            .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
            .navigationTitle(form.title ?? "Filters")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", systemImage: "xmark") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(form.title == nil ? "Apply filters" : "Apply options", systemImage: "checkmark") { submit(form.values, apply: true) }
                        .disabled(busy || text.utf16.count > (form.maxLength ?? 4096))
                        .keyboardShortcut(.defaultAction)
                }
            }
            .navigationDestination(for: String.self) { key in
                if let field = form.fields.first(where: { $0.key == key }) {
                    List(field.options) { option in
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
                    .scrollContentBackground(.hidden)
                    .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
                    .disabled(busy)
                    .navigationTitle(field.label)
                    .navigationBarTitleDisplayMode(.inline)
                    .overlay {
                        if field.options.isEmpty { ContentUnavailableView("No choices available", systemImage: "line.3.horizontal.decrease") }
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

    @ViewBuilder
    static func control(_ field: Screen.Form.Field, draft: Binding<[String: String]>, largeText: Bool) -> some View {
        let value = Binding(get: { draft.wrappedValue[field.id] ?? field.initial },
                            set: { draft.wrappedValue[field.id] = $0 })
        let choices = field.choices(draft.wrappedValue)
        switch field.control {
        case "search": search(field.text, text: value)
        case "text": TextField(field.text, text: value)
        case "toggle", "switch":
            Toggle(field.text, isOn: Binding(get: { value.wrappedValue == "true" },
                                             set: { value.wrappedValue = String($0) }))
        case "segment", "picker":
            let picker = Picker(field.text, selection: value) {
                if !choices.contains(where: { $0.id == value.wrappedValue }) {
                    Text(value.wrappedValue.isEmpty ? "Select" : value.wrappedValue).tag(value.wrappedValue)
                }
                ForEach(choices) { option in Text(verbatim: option.text).tag(option.value) }
            }
            if field.control == "segment", choices.count <= 3, !largeText {
                picker.pickerStyle(.segmented)
            } else { picker.pickerStyle(.menu) }
        case "chips":
            Text(verbatim: field.text).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(choices) { option in
                let ids = value.wrappedValue.split(separator: ",").map(String.init)
                let selected = ids.contains(option.id)
                choice(option.text, selected: selected) {
                    toggle(option.id, in: field, draft: draft)
                }.buttonStyle(.borderless)
            }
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
                    let label = "\(field.text) · \(number.wrappedValue)"
                    if field.control == "range" {
                        Text(label).monospacedDigit()
                        Slider(value: Binding(get: { Double(number.wrappedValue) }, set: { number.wrappedValue = Int($0.rounded()) }),
                               in: Double(low)...Double(high), step: Double(field.step ?? 1)) { Text(field.text) }
                    } else {
                        Stepper(label, value: number, in: low...high, step: field.step ?? 1).monospacedDigit()
                        if field.control == "slots" {
                            Picker(field.text, selection: value) {
                                ForEach(choices) { option in Text(verbatim: option.text).tag(option.value) }
                                if !choices.contains(where: { $0.value == value.wrappedValue }) {
                                    Text("Custom").tag(value.wrappedValue)
                                }
                            }.pickerStyle(.menu).labelsHidden()
                        }
                    }
                }
            }
        default: EmptyView()
        }
    }
}
