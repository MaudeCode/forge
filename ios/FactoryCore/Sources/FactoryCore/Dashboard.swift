import Foundation

public struct Dashboard: Sendable {
    let origin: URL

    private let linkScheme: String

    public init(origin: URL, linkScheme: String = "factory") {
        self.linkScheme = linkScheme
        self.origin = origin
    }

    public func isFactory(_ url: URL?) -> Bool {
        guard let url else { return false }
        let defaultPort = origin.scheme == "https" ? 443 : 80
        return url.scheme?.lowercased() == origin.scheme && url.host?.lowercased() == origin.host?.lowercased()
            && (url.port ?? defaultPort) == (origin.port ?? defaultPort)
    }

    // Only dashboard pages can be opened through a link: the ones `match` in web/lib/router.js resolves and the old
    // addresses its `moved` redirects. A test compares the two. Auth, API and static files have other owners.
    public static func isPagePath(_ path: String) -> Bool {
        path.wholeMatch(of: #//(?:runs(?:/[A-Za-z0-9_-]+)?|settings(?:/(?:projects|models|limits|notifications|sources|repair|tokens))?|start(?:/new)?|queue|sources|activity|cleanup|controls|session-tickets|triage|upstream|projects|models|capacity)?/#) != nil
    }

    private func page(_ url: URL) -> URLComponents? {
        guard let link = URLComponents(url: url, resolvingAgainstBaseURL: false),
              link.user == nil, link.password == nil, (link.fragment ?? "").isEmpty,
              !(link.queryItems ?? []).contains(where: {
                  ["pair", "code", "verifier", "native_challenge", "token", "access_token", "id_token",
                   "refresh_token", "factory_session", "__host-factory_session"].contains($0.name.lowercased())
              }) else { return nil }
        return link
    }

    public func destination(_ url: URL) -> URL? {
        guard let link = page(url),
              var target = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
        var path = link.percentEncodedPath
        if link.scheme?.lowercased() == linkScheme, link.port == nil {
            if let page = link.percentEncodedHost, !page.isEmpty { path = "/" + page + path }
        } else if link.scheme?.lowercased() != "https" || !isFactory(url) { return nil }
        if path.isEmpty { path = "/" }
        guard Self.isPagePath(path) else { return nil }
        target.percentEncodedPath = path
        target.percentEncodedQuery = link.percentEncodedQuery
        return target.url
    }

    public func localPage(_ route: String) -> URL? {
        guard route.hasPrefix("/"), !route.hasPrefix("//"), !route.contains("\\"),
              let url = URL(string: route, relativeTo: origin)?.absoluteURL, returnPath(url) == route else { return nil }
        return url
    }

    public func returnPath(_ url: URL) -> String? {
        guard isFactory(url), let link = page(url) else { return nil }
        let path = link.percentEncodedPath.isEmpty ? "/" : link.percentEncodedPath
        guard Self.isPagePath(path) else { return nil }
        return path + (link.percentEncodedQuery.map { "?" + $0 } ?? "")
    }

    // Scene URLs have already passed destination(). Use the same local-page
    // policy for restoration, sign-in returns and failed document retries.
    public func resolve(_ requested: URL?, restoring saved: URL? = nil) -> URL {
        if let requested, let path = returnPath(requested), let target = localPage(path) { return target }
        if let saved, keepsPage(saved) { return saved }
        return origin
    }

    // Match the browser's moved addresses before resolving a ticket panel or
    // start link. Preserve repeated filters and encoded values on the return.
    public func canonicalPath(_ path: String) -> String {
        guard var parts = URLComponents(string: path) else { return path }
        var items = parts.queryItems ?? []
        switch parts.path {
        case "/session-tickets":
            parts.path = "/queue"
            items.insert(.init(name: "origin", value: "sessions"), at: 0)
        case "/runs":
            let state = items.first { $0.name == "state" }?.value
            guard state == "next" || state == "epics" else { return path }
            parts.path = "/queue"
            items.removeAll { $0.name == "state" }
            if state == "epics" { items.insert(.init(name: "view", value: "epics"), at: 0) }
        case "/triage": parts.path = "/sources"
        case "/upstream":
            parts.path = "/sources"
            items.insert(.init(name: "view", value: "upstream"), at: 0)
        case "/projects", "/models": parts.path = "/settings" + parts.path
        case "/capacity": parts.path = "/settings/limits"
        default: return path
        }
        parts.queryItems = items.isEmpty ? nil : items
        return parts.string ?? path
    }

    // A cold launch reopens the page last shown, filters and open panel included. A link opens as supplied.
    // The composer holds a draft, so its parent page is kept instead.
    public func keepsPage(_ url: URL) -> Bool {
        returnPath(url) != nil && !url.path.hasPrefix("/start")
    }
}
