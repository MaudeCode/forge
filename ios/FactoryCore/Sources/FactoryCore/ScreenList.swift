import Foundation

extension KeyedDecodingContainer {
    func combined<T: Decodable>(_ key: Key, _ pages: Key) throws -> [T] {
        let first = try decode([T].self, forKey: key)
        let rest = try decodeIfPresent([[T]].self, forKey: pages) ?? []
        return first + rest.flatMap { $0 }
    }
}

// The rail bridge and the native projection use the same draft. Keep each
// value separate, including labels containing commas, plus signs and spaces.
public struct FilterForm: Decodable, Sendable {
    public struct Field: Decodable, Identifiable, Sendable {
        public struct Option: Decodable, Identifiable, Sendable {
            public let id, title: String
        }
        public let key, label: String
        public let emptyLabel: String?
        public let multiple: Bool
        public fileprivate(set) var options: [Option]
        public fileprivate(set) var selected: [String]
        public let reset: [String]
        private enum CodingKeys: CodingKey {
            case key, label, emptyLabel, multiple, options, optionPages, selected, selectedPages, reset
        }

        public init(from decoder: Decoder) throws {
            let data = try decoder.container(keyedBy: CodingKeys.self)
            key = try data.decode(String.self, forKey: .key)
            label = try data.decode(String.self, forKey: .label)
            emptyLabel = try data.decodeIfPresent(String.self, forKey: .emptyLabel)
            multiple = try data.decode(Bool.self, forKey: .multiple)
            options = try data.combined(.options, .optionPages)
            selected = try data.combined(.selected, .selectedPages)
            reset = try data.decode([String].self, forKey: .reset)
        }

        public var id: String { key }
        public var active: [String] { selected == reset ? [] : selected }
    }

    public let title: String?
    public let text, searchLabel: String
    public private(set) var fields: [Field]
    public let maxLength: Int?
    public init(title: String?, text: String, searchLabel: String, fields: [Field], maxLength: Int? = nil) {
        self.title = title
        self.text = text
        self.searchLabel = searchLabel
        self.fields = fields
        self.maxLength = maxLength
    }

    public mutating func select(_ values: [String: [String]]) {
        for index in fields.indices {
            if let next = values[fields[index].key] { fields[index].selected = next }
        }
    }

    mutating func prioritizeProjects(_ recent: [String]) {
        guard let i = fields.firstIndex(where: { $0.key == "projects" }) else { return }
        let rank = Dictionary(recent.enumerated().map { ($0.element, $0.offset) },
                              uniquingKeysWith: min)
        fields[i].options.sort { rank[$0.id, default: .max] < rank[$1.id, default: .max] }
    }

    public var values: [String: [String]] { Dictionary(uniqueKeysWithValues: fields.map { ($0.key, $0.selected) }) }

    func validate() throws {
        guard fields.count <= 32, Screen.unique(fields), (0...4096).contains(maxLength ?? 4096),
              fields.allSatisfy({ field in
                  field.key.wholeMatch(of: #/[a-zA-Z][a-zA-Z0-9]{0,63}/#) != nil && field.key != "q"
                      && Screen.unique(field.options) && Set(field.selected).count == field.selected.count
                      && (field.multiple || field.selected.count <= 1)
                      && Set(field.selected + field.reset).isSubset(of: field.options.map(\.id))
              }) else { throw LiveError.invalid }
    }

    public func address(values: [String: [String]], search: String, searchKey: String = "q") throws -> String {
        guard search.utf16.count <= (maxLength ?? 4096) else { throw LiveError.invalid }
        var items = [URLQueryItem]()
        for field in fields {
            let selected = values[field.key] ?? []
            guard (field.multiple || selected.count <= 1),
                  Set(selected).isSubset(of: field.options.map(\.id)) else { throw LiveError.invalid }
            for value in selected { items.append(URLQueryItem(name: field.key, value: value)) }
        }
        if !search.isEmpty { items.append(URLQueryItem(name: searchKey, value: search)) }
        var parts = URLComponents()
        parts.queryItems = items
        let query = (parts.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
        guard query.utf16.count <= 4096 else { throw LiveError.invalid }
        return query
    }
}

extension Screen {
    public struct Selection: Decodable, Sendable {
        public let menu: [Command]
        public let ids: [String]
        public let members: Set<String>

        func appending(_ other: Self) -> Self {
            Self(menu: menu, ids: ids + other.ids.filter { !members.contains($0) })
        }

        private init(menu: [Command], ids: [String]) {
            self.menu = menu
            self.ids = ids
            members = Set(ids)
        }

        private enum CodingKeys: CodingKey { case matches, menu }

        public init(from decoder: Decoder) throws {
            let data = try decoder.container(keyedBy: CodingKeys.self)
            menu = try data.decode([Command].self, forKey: .menu)
            ids = try data.decode([[String]].self, forKey: .matches).flatMap { $0 }
            members = Set(ids)
        }
    }

    public struct Pagination: Decodable, Sendable {
        public let offset, limit, total: Int
        public let next: Int?
    }

    /// Only presentation state can outlive a sheet. A selection belongs to
    /// one mounted view and its exact filter address, across pages.
    public struct ListState: Sendable {
        public private(set) var address: String?
        public private(set) var selected = Set<String>()
        public private(set) var selecting = false
        public var expanded = Set<String>()
        public var folded = Set<String>()
        private var seenSections = Set<String>()
        public private(set) var revealingMatches = false
        public var anchor: String?
        public var offset = 0
        public init() {}

        public mutating func reconcile(_ screen: Screen, address: String, sectionFolds: [String: Bool] = [:]) {
            if self.address != address {
                self = Self()
                self.address = address
            }
            let ids = screen.selection?.ids ?? []
            selected.formIntersection(ids)
            if ids.isEmpty { finish() }
            let idsOnPage = Set(screen.sections.map(\.id))
            folded.formIntersection(idsOnPage)
            let query = URLComponents(string: "/?" + address)?.queryItems ?? []
            revealingMatches = query.contains { part in
                ["q", "query", "open", "projects", "tags", "tagsNot", "difficulties", "priorities", "providers", "states"].contains(part.name) &&
                    part.value?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            }
            // Restore on entry only. A refresh must not undo a deliberate
            // tap or close a section revealed by a deep link.
            if !revealingMatches {
                for section in screen.sections where !seenSections.contains(section.id) {
                    let initial = section.isEpicTail || (screen.route == "/" && section.id == "capacity")
                    if sectionFolds[section.id] ?? initial { folded.insert(section.id) }
                }
            }
            seenSections = idsOnPage
            offset = screen.pagination?.offset ?? 0
            if let anchor, !screen.sections.contains(where: { $0.rows.contains { $0.id == anchor } }) {
                self.anchor = nil
            }
        }

        public mutating func toggleSelectionMode() {
            if selecting { finish() } else { selecting = true }
        }

        public mutating func toggle(_ id: String, in ids: [String]) {
            guard ids.contains(id) else { return }
            selecting = true
            if !selected.insert(id).inserted { selected.remove(id) }
        }

        public mutating func toggleAll(_ ids: [String]) {
            selecting = true
            selected = selected == Set(ids) ? [] : Set(ids)
        }

        public mutating func recover(_ failures: Set<String>, in ids: [String]) {
            selected.formUnion(failures.intersection(ids))
            if !selected.isEmpty { selecting = true }
        }

        public mutating func clear() { selected.removeAll() }

        public mutating func finish() {
            selecting = false
            clear()
        }
    }
}
