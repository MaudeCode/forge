import Foundation

public struct Dashboard {
    let origin: URL

    public init(origin: URL) {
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

    public func destination(_ url: URL) -> URL? {
        guard let link = URLComponents(url: url, resolvingAgainstBaseURL: false),
              link.user == nil, link.password == nil, (link.fragment ?? "").isEmpty,
              var target = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
        var path = link.percentEncodedPath
        if link.scheme?.lowercased() == "factory", link.port == nil {
            if let page = link.percentEncodedHost, !page.isEmpty { path = "/" + page + path }
        } else if link.scheme?.lowercased() != "https" || !isFactory(url) { return nil }
        if path.isEmpty { path = "/" }
        guard Self.isPagePath(path) else { return nil }
        target.percentEncodedPath = path
        target.percentEncodedQuery = link.percentEncodedQuery
        return target.url
    }

    // A cold launch reopens the page last shown, filters and open panel included. A link opens as supplied.
    // The composer holds a draft, so its parent page is kept instead.
    public func keepsPage(_ url: URL) -> Bool {
        isFactory(url) && Self.isPagePath(url.path) && !url.path.hasPrefix("/start")
    }
}
