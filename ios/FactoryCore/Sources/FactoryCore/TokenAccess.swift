import Combine
import Foundation

/// Immediate owner requests. Neither this catalog nor a disclosure participates
/// in settings replay, operation recovery, restoration or the live cache.
@MainActor
public final class TokenAccess: ObservableObject {
    public enum Action: String, Sendable { case list, create, edit, regenerate, revoke }
    public struct Item: Decodable, Identifiable, Sendable {
        public let id, name, revision: String
        public let permissions: [String]
        public let menu: [Screen.Command]
    }
    public struct Catalog: Decodable, Sendable {
        public struct Permission: Decodable, Identifiable, Sendable {
            public let id, label: String
            public let tools: [String]
        }
        public let tokens: [Item]
        public let create: Screen.Command
        public let fields: [Screen.Form.Field]
        public let permissions: [Permission]
    }

    private let transport: any LiveTransport
    var sessionExpired: (() -> Void)?
    private var signedOut = false
    private var generation = 0
    @Published public private(set) var catalog: Catalog?
    @Published public private(set) var busy = false
    @Published public private(set) var message: String?
    @Published public private(set) var disclosure: String?

    init(transport: any LiveTransport) { self.transport = transport }

    public func clearDisclosure() {
        generation += 1
        disclosure = nil
    }

    func logout() {
        signedOut = true
        clearDisclosure()
        catalog = nil
        message = nil
    }

    private func load() async throws {
        let data = try await transport.send(.tokens(.list, nil, nil, nil))
        guard !signedOut, data.count <= Screen.byteLimit else { throw LiveError.invalid }
        let next = try JSONDecoder().decode(Catalog.self, from: data)
        guard Screen.unique(next.tokens), Screen.unique(next.fields), Screen.unique(next.permissions),
              next.fields.allSatisfy(\.supported) else { throw LiveError.invalid }
        catalog = next
    }

    @discardableResult
    public func perform(_ action: Action, item: Item? = nil, values: [String: String] = [:]) async -> Bool {
        guard !signedOut, !busy, disclosure == nil else { return false }
        let current = generation
        busy = true
        message = nil
        defer { busy = false }
        do {
            if action == .list { try await load(); return true }
            guard let catalog else { throw LiveError.invalid }
            if action == .create {
                guard item == nil, catalog.create.intent == action.rawValue else { throw LiveError.invalid }
            } else {
                guard let item, catalog.tokens.contains(where: { $0.id == item.id && $0.revision == item.revision }),
                      item.menu.contains(where: { $0.intent == action.rawValue && $0.available != false }) else { throw LiveError.invalid }
            }
            var body: Data?
            if action == .create || action == .edit {
                guard catalog.fields.allSatisfy({ $0.accepts(values[$0.id] ?? "", draft: values) }) else {
                    throw LiveError.rejected("Check the name and permissions.")
                }
                let permissions = (values["permissions"] ?? "").split(separator: ",").map(String.init)
                body = try JSONSerialization.data(withJSONObject: ["name": values["name"] ?? "", "permissions": permissions] as [String: Any])
            } else if action == .regenerate { body = Data("{}".utf8) }
            let data = try await transport.send(.tokens(action, item?.id, item?.revision, body))
            guard !signedOut else { return false }
            self.catalog = nil
            if action == .create || action == .regenerate {
                struct Issued: Decodable { let secret: String }
                guard generation == current, !Task.isCancelled,
                      let issued = try? JSONDecoder().decode(Issued.self, from: data), !issued.secret.isEmpty else {
                    message = "Secret unavailable. Refresh and regenerate if needed."
                    return true
                }
                disclosure = issued.secret
            } else { message = action == .revoke ? "Token revoked." : "Token saved." }
            do { try await load() } catch LiveError.revoked { sessionExpired?() } catch { if !signedOut { message = "Token changed. Refresh the list." } }
            return true
        } catch {
            guard !signedOut else { return false }
            switch error as? LiveError {
            case .rejected(let text): message = text
            case .revoked: catalog = nil; message = "Session expired. Sign in again."; sessionExpired?()
            default: message = "Couldn’t confirm the result. Refresh tokens before trying again."
            }
            return false
        }
    }
}
