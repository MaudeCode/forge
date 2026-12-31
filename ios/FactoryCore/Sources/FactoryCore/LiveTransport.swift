import Foundation

enum LiveRequest: Equatable, Sendable {
    case modelCatalog, snapshot(Set<LiveSection>), events(Set<LiveSection>), history(String?), report(String)
    case tokens(TokenAccess.Action, String?, String?, Data?)
    case saveSettings(Data), toggle(String, Bool), testNotification
    case signOut, thread(String), projectIcon(String), pin(String, Bool), dismissSession(String), dismissPlan(String, String), cleanup(UUID, Data)
    case cancelCheck(UUID), operation(UUID), action(UUID, Data), screen(Data), queue(Data), operate(Data)

    func request(using transport: SessionTransport, cookie: HTTPCookie) throws -> URLRequest {
        var request: URLRequest
        switch self {
        case .snapshot(let sections), .events(let sections):
            let streaming = self == .events(sections)
            var query = [URLQueryItem(name: "with", value: sections.map(\.rawValue).sorted().joined(separator: ","))]
            if streaming && sections.contains(.sessionTickets) { query.append(.init(name: "sessionMeta", value: "1")) }
            request = transport.request(streaming ? "api/events" : "api/state", cookies: [cookie], query: query)
            if streaming { request.timeoutInterval = 60 }
        case .modelCatalog:
            request = transport.request("api/models", cookies: [cookie])
        case .history(let cursor):
            let query = cursor.map { [URLQueryItem(name: "after", value: $0)] } ?? []
            request = transport.request("api/history", cookies: [cookie], query: query)
        case .report(let id):
            guard id.wholeMatch(of: #/[a-zA-Z0-9_-]{1,64}/#) != nil else { throw LiveError.invalid }
            request = transport.request("api/jobs/\(id)/report", cookies: [cookie])
        case .cancelCheck(let id):
            let body = try JSONEncoder().encode(["inspectionId": id.uuidString.lowercased()])
            request = transport.request("api/cleanup/cancel", cookies: [cookie], body: body)
        case .operation(let id):
            request = transport.request("api/operations/\(id.uuidString.lowercased())", cookies: [cookie])
        case let .tokens(action, id, revision, body):
            var path = "api/tokens"
            if action != .list && action != .create {
                guard let id, id.wholeMatch(of: #/[a-zA-Z0-9_-]{1,64}/#) != nil,
                      let revision, revision.wholeMatch(of: #/[a-f0-9]{64}/#) != nil else { throw LiveError.invalid }
                path += "/" + id + (action == .regenerate ? "/regenerate" : "")
            }
            request = transport.request(path, cookies: [cookie], body: body)
            switch action {
            case .list: request.httpMethod = "GET"
            case .create, .regenerate: request.httpMethod = "POST"
            case .edit: request.httpMethod = "PUT"
            case .revoke: request.httpMethod = "DELETE"
            }
            request.setValue(revision, forHTTPHeaderField: "If-Match")
            request.setValue("settings.v1", forHTTPHeaderField: "X-Forge-Native")
            return request
        case .saveSettings(let body):
            request = transport.request("api/config", cookies: [cookie], body: body)
        case .testNotification:
            request = transport.request("api/cowtail/test", cookies: [cookie], body: Data("{}".utf8))
        case .toggle(let key, let enabled):
            guard ["repair", "upstream"].contains(key) else { throw LiveError.invalid }
            request = transport.request("api/\(key)/enabled", cookies: [cookie], body: try JSONEncoder().encode(["enabled": enabled]))
        case .operate(let body):
            request = transport.request("api/native/operate", cookies: [cookie], body: body)
        case .queue(let body):
            request = transport.request("api/native/queue", cookies: [cookie], body: body)
        case .screen(let body):
            request = transport.request("api/native/screen", cookies: [cookie], body: body)
            request.setValue("1", forHTTPHeaderField: "X-Forge-Data")
        case .signOut:
            request = transport.request("api/session", cookies: [cookie])
            request.httpMethod = "DELETE"
        case .thread(let id):
            guard id.wholeMatch(of: #/[a-zA-Z0-9_-]{1,128}/#) != nil else { throw LiveError.invalid }
            request = transport.request("api/threads/\(id)/open", cookies: [cookie])
        case .projectIcon(let id):
            // The tracker chooses these IDs, so one may hold a slash.
            request = transport.request("api/projects", cookies: [cookie])
            request.url = request.url?.appending(component: id).appending(component: "icon")
        case .pin(let id, let pinned):
            request = transport.request("api/epic-pins", cookies: [cookie],
                body: try JSONSerialization.data(withJSONObject: ["id": id, "pinned": pinned]))
        case .dismissSession(let id):
            request = transport.request("api/session-tickets/\(id)/dismiss", cookies: [cookie], body: Data("{}".utf8))
        case .dismissPlan(let plan, let task):
            request = transport.request("api/plans/\(plan)/dismiss", cookies: [cookie],
                body: try JSONEncoder().encode(["taskId": task]))
        case .action(let id, let body), .cleanup(let id, let body):
            let path: String
            if case .cleanup = self { path = "api/cleanup/actions" } else { path = "api/native/action" }
            request = transport.request(path, cookies: [cookie], body: body)
            request.setValue(id.uuidString.lowercased(), forHTTPHeaderField: "Idempotency-Key")
        }
        request.setValue("liveState", forHTTPHeaderField: "X-Forge-Native")
        return request
    }
}

protocol LiveTransport: Sendable {
    func send(_ request: LiveRequest) async throws -> Data
    func events(_ sections: Set<LiveSection>, receive: @MainActor @Sendable (LiveFrame) throws -> Void) async throws
}

// URLSession delivers a task's data callbacks in order on its serial delegate
// queue. Bound the decoded bytes as chunks arrive, including chunked responses.
private final class ScreenReader: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let request: URLRequest
    private let result: AsyncThrowingStream<Data, Error>.Continuation
    private var buffer = Data()

    init(_ request: URLRequest, result: AsyncThrowingStream<Data, Error>.Continuation) {
        self.request = request
        self.result = result
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        do {
            try LiveHTTP.validate(response, for: request)
            guard response.expectedContentLength <= Screen.byteLimit else { throw LiveError.invalid }
            buffer.reserveCapacity(Int(max(0, response.expectedContentLength)))
            completionHandler(.allow)
        } catch {
            result.finish(throwing: error)
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard data.count <= Screen.byteLimit - buffer.count else {
            result.finish(throwing: LiveError.invalid)
            dataTask.cancel()
            return
        }
        buffer.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error { result.finish(throwing: error) }
        else { result.yield(buffer); result.finish() }
    }
}

final class LiveHTTP: LiveTransport {
    let transport: SessionTransport
    let cookie: HTTPCookie
    private let session: URLSession

    init(transport: SessionTransport, cookie: HTTPCookie) {
        self.transport = transport
        self.cookie = cookie
        session = transport.session()
    }

    deinit { session.invalidateAndCancel() }

    static func validate(_ response: URLResponse, for request: URLRequest, data: Data? = nil) throws {
        guard let http = response as? HTTPURLResponse, http.url == request.url else { throw LiveError.invalid }
        if request.value(forHTTPHeaderField: "X-Forge-Native") == "settings.v1" {
            switch http.statusCode {
            case 201 where request.httpMethod == "POST", 204 where request.httpMethod == "DELETE": return
            case 409: throw LiveError.rejected("Token changed. Refresh before trying again.")
            case 400: throw LiveError.rejected("Check the name and permissions. Each token needs a unique name.")
            default: break
            }
        }
        switch http.statusCode {
        case 200, 202: return
        case 401, 403: throw LiveError.revoked
        case 404: throw LiveError.missing
        case 400, 409:
            // Only pre-admission errors release the subject. An idempotency-key collision
            // also returns 409 but requires looking up the original operation.
            if request.httpMethod == "POST", request.url?.path == "/api/native/action", let data,
               let response = try? JSONDecoder().decode(LiveValue.self, from: data) {
                if http.statusCode == 400, response["message"]?.text != nil {
                    throw LiveError.rejected(response["reason"]?.text ?? "invalid-input")
                }
                if response["recovery"]?.text == "refresh", let reason = response["reason"]?.text {
                    throw LiveError.rejected(reason)
                }
            }
            throw LiveError.unavailable
        default: throw LiveError.unavailable
        }
    }

    func send(_ route: LiveRequest) async throws -> Data {
        let request = try route.request(using: transport, cookie: cookie)
        if case .screen = route {
            let (stream, result) = AsyncThrowingStream<Data, Error>.makeStream()
            let task = session.dataTask(with: request)
            task.delegate = ScreenReader(request, result: result)
            defer { task.cancel() }
            task.resume()
            do {
                for try await data in stream { return data }
            } catch LiveError.missing {
                // A gateway 404 is not proof of a legacy server. Confirm that
                // native discovery actually disappeared before dropping tabs.
                try Task.checkCancellation()
                let discovery = try await transport.status([cookie])
                if discovery.signedIn == false { throw LiveError.revoked }
                throw discovery.tabs.isEmpty ? LiveError.missing : LiveError.unavailable
            }
            throw CancellationError()
        }
        let (data, response) = try await session.data(for: request, delegate: transport)
        if case .thread = route, let http = response as? HTTPURLResponse, http.url == request.url,
           http.statusCode == 302, let location = http.value(forHTTPHeaderField: "Location") {
            return Data(location.utf8)
        }
        try Self.validate(response, for: request, data: data)
        return data
    }

    func events(_ sections: Set<LiveSection>, receive: @MainActor @Sendable (LiveFrame) throws -> Void) async throws {
        let request = try LiveRequest.events(sections).request(using: transport, cookie: cookie)
        let session = transport.session()
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(for: request, delegate: transport)
        try Self.validate(response, for: request)
        guard response.mimeType == "text/event-stream" else { throw LiveError.invalid }
        // Pull one frame at a time. Never enqueue an unbounded task or discard an intermediate delta.
        var stream = LiveStream(), buffer = Data()
        for try await byte in bytes {
            if byte == 13 { continue }
            if byte == 10 && buffer.last == 10 {
                try Task.checkCancellation()
                if let frame = try stream.parse(String(decoding: buffer, as: UTF8.self)) { try await receive(frame) }
                buffer.removeAll(keepingCapacity: true)
            } else {
                guard buffer.count < 16 * 1024 * 1024 else { throw LiveError.invalid }
                buffer.append(byte)
            }
        }
        throw LiveError.unavailable
    }
}
