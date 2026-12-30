import Foundation

extension Screen {
    public struct Form: Decodable, Sendable {
        public struct Option: Decodable, Sendable, Identifiable {
            public let text, value: String
            public let available: Bool?
            public let when: Condition?
            public var id: String { value }
        }

        public struct Field: Decodable, Sendable, Identifiable {
            public let id, text: String
            private let type, legacy: String?
            private enum CodingKeys: String, CodingKey {
                case id, text, type, value, required, available, unlimited, refresh, immediate, options, when
                case min, max, step, minLength, maxLength
                case legacy = "control"
            }
            public var control: String {
                switch type ?? legacy {
                case "boolean", "toggle", "switch": return "toggle"
                case "choice", "picker", "segment":
                    if type == nil { return legacy ?? "" }
                    if ["state","kind","appearance","tab"].contains(id) ||
                        [".mode", ".difficulty", ".automatic"].contains(where: { id.hasSuffix($0) }) { return "segment" }
                    return "picker"
                case "integer": return unlimited == true ? "stepper" : "range"
                case "capacity": return "slots"
                case "set": return "chips"
                case "query": return "search"
                case "string": return "text"
                case "instant": return "datetime"
                default: return legacy ?? "unsupported"
                }
            }
            public let value: String?
            public let required, available, unlimited, refresh: Bool?
            public let immediate: String?
            public private(set) var options: [Option]?
            public let when: Condition?
            public let min, max, step, minLength, maxLength: Int?
            public var initial: String { value ?? "" }

            public var supported: Bool {
                guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
                switch control {
                case "search", "text":
                    return (0...4096).contains(maxLength ?? 4096) && (0...(maxLength ?? 4096)).contains(minLength ?? 0)
                case "toggle", "switch": return ["true", "false"].contains(initial)
                case "datetime": return Date.forgeTimestamp(initial) != nil
                case "segment", "picker", "chips", "slots":
                    guard let options, !options.isEmpty, Screen.unique(options), options.allSatisfy({
                        !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !$0.value.contains(",")
                    }) else { return false }
                    return control != "slots" || validBounds
                case "stepper", "range": return validBounds
                default: return false
                }
            }

            private var validBounds: Bool {
                guard let min, let max, min >= -1_000_000, max <= 1_000_000, min < max,
                      (1...(max - min)).contains(step ?? 1) else { return false }
                return (max - min).isMultiple(of: step ?? 1)
            }

            public func visible(_ draft: [String: String]) -> Bool {
                supported && (when?.matches(draft) ?? true)
            }

            // Narrow the offered options for display only. The original
            // descriptor still validates the request and its conditions.
            public func forProvider(_ provider: String, drivers: [String: String]) -> Self {
                guard id == "model", !provider.isEmpty, provider != "auto" else { return self }
                let selected = Set(provider.split(separator: ",").map(String.init))
                var field = self
                field.options = options?.filter { $0.id == "auto" || drivers[$0.id].map(selected.contains) == true }
                return field
            }

            public func choices(_ draft: [String: String]) -> [Option] {
                (options ?? []).filter { $0.available != false && ($0.when?.matches(draft) ?? true) }
            }

            public func accepts(_ input: String, draft: [String: String]) -> Bool {
                guard supported, available != false else { return false }
                if input.isEmpty { return required != true && ["text","search","chips","picker"].contains(control) }
                switch control {
                case "search", "text":
                    return ((minLength ?? 0)...(maxLength ?? 4096)).contains(input.utf16.count)
                        && (required != true || !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                case "toggle", "switch": return ["true","false"].contains(input)
                case "datetime": return Date.forgeTimestamp(input) != nil
                case "stepper", "range", "slots":
                    if control == "slots", options?.contains(where: { $0.value == input }) == true,
                       !choices(draft).contains(where: { $0.value == input }) { return false }
                    if unlimited == true && input == "unlimited" { return true }
                    guard let n = Int(input), String(n) == input, let min, let max, (min...max).contains(n)
                        else { return false }
                    return (n - min).isMultiple(of: step ?? 1)
                case "chips":
                    let ids = input.components(separatedBy: ",")
                    return Set(ids).count == ids.count && Set(ids).isSubset(of: choices(draft).map(\.value))
                default: return choices(draft).contains { $0.value == input }
                }
            }
        }

        private enum Keys: CodingKey { case id, trigger, parameters, actions, fields, buttons }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            id = try c.decode(String.self, forKey: .id)
            if c.contains(.parameters) {
                trigger = "submit"
                fields = try c.decode([Field].self, forKey: .parameters)
                buttons = try c.decode([Command].self, forKey: .actions)
            } else {
                trigger = try c.decode(String.self, forKey: .trigger)
                fields = try c.decode([Field].self, forKey: .fields)
                buttons = try c.decode([Command].self, forKey: .buttons)
            }
        }
        public let id, trigger: String
        public let fields: [Field]
        public let buttons: [Command]
        public var initial: [String: String] {
            Dictionary(uniqueKeysWithValues: fields.filter(\.supported).map { ($0.id, $0.initial) })
        }

        // One comparison against an unconditional field. No chains, expressions or cycles.
        func accepts(_ condition: Condition) -> Bool {
            fields.contains { $0.id == condition.field && $0.when == nil && $0.available != false && $0.supported }
        }

        func validate() throws {
            guard trigger == "submit", fields.count <= 32, Screen.unique(fields) else { throw LiveError.invalid }
            for field in fields {
                guard field.supported || field.required != true else { throw LiveError.invalid }
                let conditions = [field.when].compactMap { $0 } + (field.options ?? []).compactMap(\.when)
                guard conditions.allSatisfy({ $0.field != field.id && accepts($0) }) else { throw LiveError.invalid }
            }
        }

        // Rebuild from the rendered controls. Never forward the draft wholesale.
        public func submission(_ draft: [String: String]) -> [String: String]? {
            guard buttons.contains(where: { $0.intent == "apply" && $0.supported && $0.available != false }) else { return nil }
            var result = [String: String]()
            for field in fields where field.visible(draft) {
                if field.available == false {
                    if field.required == true { return nil }
                    continue
                }
                guard let value = draft[field.id], field.accepts(value, draft: draft) else { return nil }
                result[field.id] = value
            }
            return result
        }
    }
}
