import CryptoKit
import Foundation

public enum SessionError: Error {
    case rejected, unavailable, updateRequired
}

extension Dashboard {
    // Accept a pasted link as input only. Never open it or forward the fragment.
    public func pairingCode(_ input: String) throws -> String {
        var code = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if let link = URLComponents(string: code), let fragment = link.percentEncodedFragment {
            guard let url = link.url, isFactory(url), link.user == nil, link.password == nil,
                  link.path == "/", link.query == nil, fragment.hasPrefix("pair=") else { throw SessionError.rejected }
            code = String(fragment.dropFirst(5))
        }
        guard code.wholeMatch(of: #/[A-Za-z0-9_-]{32}/#) != nil else { throw SessionError.rejected }
        return code
    }

    public func isSession(_ cookie: HTTPCookie) -> Bool {
        cookie.domain.lowercased() == origin.host?.lowercased() && cookie.path == "/" && cookie.isHTTPOnly
            && (cookie.isSecure || origin.scheme == "http")
            && ["__Host-factory_session", "factory_session"].contains(cookie.name)
    }
}

public struct Handoff {
    public static let scheme = "house.thezoo.t3factory"
    public let start: URL
    let returnTo: String
    private let verifier: String
    private let challenge: String

    public init(dashboard: Dashboard, returnTo: String) throws {
        guard dashboard.localPage(returnTo) != nil,
              var login = URLComponents(url: dashboard.origin, resolvingAgainstBaseURL: false) else {
            throw SessionError.rejected
        }
        self.returnTo = returnTo
        verifier = Self.base64URL(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
        challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        login.path = "/auth/login"
        login.queryItems = [URLQueryItem(name: "returnTo", value: returnTo),
                            URLQueryItem(name: "native_challenge", value: challenge)]
        // The server reads form-encoded query items, where an unescaped plus means a space.
        login.percentEncodedQuery = login.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = login.url else { throw SessionError.rejected }
        start = url
    }

    private static func base64URL(_ bytes: Data) -> String {
        bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    public func exchange(_ callback: URL) throws -> [String: String] {
        guard let fields = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              fields.scheme == Self.scheme, fields.host == "sign-in", fields.path.isEmpty, fields.port == nil,
              fields.user == nil, fields.password == nil, fields.fragment == nil,
              let items = fields.queryItems, items.count == 2,
              items.first(where: { $0.name == "state" })?.value == challenge,
              let code = items.first(where: { $0.name == "code" })?.value,
              code.wholeMatch(of: #/[A-Za-z0-9_-]{43}/#) != nil else { throw SessionError.rejected }
        return ["code": code, "verifier": verifier]
    }
}

// The installed WebKit store remains the only persistent owner. Never use URLSession.shared's
// ambient credentials, retain a second cookie jar or follow a redirect with a proof or cookie.
public final class SessionTransport: NSObject, URLSessionTaskDelegate {
    public struct Status: Decodable, Sendable {
        public let mode: String
        public let nativeHandoff: Bool?
        public let signedIn: Bool?
        public let screen, detail, list, queue, controls, ticket, storage, settings: Screen.Entry?
        public let accents: [String: [String: String]]
        public let starts, dashboard, tabs: [Screen.Entry]

        private enum CodingKeys: CodingKey { case mode, nativeHandoff, signedIn, screen, detail, list, queue, controls, ticket, storage, settings, starts, dashboard, tabs, accents }

        public init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            mode = try fields.decode(String.self, forKey: .mode)
            nativeHandoff = try fields.decodeIfPresent(Bool.self, forKey: .nativeHandoff)
            signedIn = try fields.decodeIfPresent(Bool.self, forKey: .signedIn)
            // Optional discovery must never prevent authentication or dashboard recovery.
            accents = (try? fields.decode([String: [String: String]].self, forKey: .accents)) ?? [:]
            let offered = (try? fields.decode([Screen.Entry].self, forKey: .tabs)) ?? []
            let routes = Set(offered.map(\.route))
            tabs = routes == ["/", "/queue", "/runs", "/sources", "/controls"] &&
                offered.count == routes.count && offered.allSatisfy(\.valid) ? offered : []
            dashboard = (try? fields.decode([Screen.Entry].self, forKey: .dashboard)) ?? []
            starts = (try? fields.decode([Screen.Entry].self, forKey: .starts)) ?? []
            settings = try? fields.decode(Screen.Entry.self, forKey: .settings)
            controls = try? fields.decode(Screen.Entry.self, forKey: .controls)
            queue = try? fields.decode(Screen.Entry.self, forKey: .queue)
            list = try? fields.decode(Screen.Entry.self, forKey: .list)
            storage = try? fields.decode(Screen.Entry.self, forKey: .storage)
            ticket = try? fields.decode(Screen.Entry.self, forKey: .ticket)
            detail = try? fields.decode(Screen.Entry.self, forKey: .detail)
            screen = try? fields.decode(Screen.Entry.self, forKey: .screen)
        }
    }

    private let dashboard: Dashboard
    public init(dashboard: Dashboard) { self.dashboard = dashboard }

    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                           newRequest request: URLRequest) async -> URLRequest? { nil }

    func request(_ path: String, cookies: [HTTPCookie], query: [URLQueryItem] = [], body: Data? = nil) -> URLRequest {
        var url = dashboard.origin.appendingPathComponent(path)
        if !query.isEmpty { url.append(queryItems: query) }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("1", forHTTPHeaderField: "X-Forge-Dashboard")
        request.setValue("session", forHTTPHeaderField: "X-Forge-Native")
        request.setValue(dashboard.origin.absoluteString, forHTTPHeaderField: "Origin")
        for (name, value) in HTTPCookie.requestHeaderFields(with: cookies.filter(dashboard.isSession)) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        return request
    }

    func session() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        return URLSession(configuration: config)
    }

    private func send(_ path: String, cookies: [HTTPCookie] = [], body: [String: String]? = nil) async throws -> (Data, HTTPURLResponse) {
        let request = try request(path, cookies: cookies, body: body.map(JSONEncoder().encode))
        let session = session()
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request, delegate: self)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse, http.url == request.url else { throw SessionError.unavailable }
        // A public gateway can answer the session probe with a 404 while the private route
        // is down. Only an actual denial should discard this session's recovery data.
        if path == "api/auth", ![200, 401, 403].contains(http.statusCode) { throw SessionError.unavailable }
        if http.statusCode >= 500 { throw SessionError.unavailable }
        guard http.statusCode == 200 else { throw SessionError.rejected }
        return (data, http)
    }

    public func status(_ cookies: [HTTPCookie]) async throws -> Status {
        let (data, _) = try await send("api/auth", cookies: cookies)
        return try JSONDecoder().decode(Status.self, from: data)
    }

    public func pair(_ input: String) async throws -> HTTPCookie {
        try await establish("api/session", body: ["code": dashboard.pairingCode(input)])
    }

    public func redeem(_ login: Handoff, callback: URL) async throws -> HTTPCookie {
        guard dashboard.isFactory(login.start) else { throw SessionError.rejected }
        return try await establish("api/auth/native/exchange", body: login.exchange(callback), returnTo: login.returnTo)
    }

    private func establish(_ path: String, body: [String: String], returnTo: String? = nil) async throws -> HTTPCookie {
        let (data, response) = try await send(path, body: body)
        struct Receipt: Decodable { let returnTo: String?; let ok: Bool? }
        let receipt = try JSONDecoder().decode(Receipt.self, from: data)
        let name = returnTo != nil && dashboard.origin.scheme == "https" ? "__Host-factory_session" : "factory_session"
        guard returnTo.map({ receipt.returnTo == $0 }) ?? (receipt.ok == true),
              let header = response.value(forHTTPHeaderField: "Set-Cookie"),
              let cookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: dashboard.origin)
                .first(where: { $0.name == name && !$0.value.isEmpty && dashboard.isSession($0) }) else {
            throw SessionError.rejected
        }
        return cookie
    }
}
