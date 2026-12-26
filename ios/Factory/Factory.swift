import AuthenticationServices
import CryptoKit
import Network
import SwiftUI
import UIKit
import WebKit

@main
final class FactoryApp: UIResponder, UIApplicationDelegate {}

final class FactoryScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    static let appearanceKey = "factoryWebAppearance"
    static let lastPageKey = "factoryLastPage"
    static let canvas = UIColor(named: "LaunchBackground") ?? .systemBackground

    static func style(for appearance: String?) -> UIUserInterfaceStyle {
        switch appearance {
        case "system": .unspecified
        case "light": .light
        default: .dark
        }
    }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.overrideUserInterfaceStyle = Self.style(for: UserDefaults.standard.string(forKey: Self.appearanceKey))
        window.backgroundColor = Self.canvas
        let controller = FactoryController()
        if let link = options.userActivities.compactMap(Self.webLink).first ?? options.urlContexts.first?.url {
            controller.openLink(link)
        }
        window.rootViewController = controller
        self.window = window
        window.makeKeyAndVisible()
    }

    private static func webLink(_ activity: NSUserActivity) -> URL? {
        activity.activityType == NSUserActivityTypeBrowsingWeb ? activity.webpageURL : nil
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        if let url = Self.webLink(userActivity) {
            (window?.rootViewController as? FactoryController)?.openLink(url)
        }
    }

    func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
        if let url = contexts.first?.url {
            (window?.rootViewController as? FactoryController)?.openLink(url)
        }
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        (window?.rootViewController as? FactoryController)?.retryUnavailable()
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        (window?.rootViewController as? FactoryController)?.disconnect()
        window = nil
    }
}

private struct Destination: Decodable, Equatable {
    let path: String
    let name: String
    let symbol: String?
    let badge: Int?
    let disabled: Bool?
    let nativeFilters: Bool?
    let value: String?

    // An older server names no symbols for its tabs.
    var icon: String { symbol ?? "ellipsis.circle" }

    // The same tab, whatever it counts now.
    func isSameTab(as other: Destination) -> Bool {
        path == other.path && name == other.name && symbol == other.symbol
    }
}

private struct RailState: Decodable, Equatable {
    let signedIn: Bool
    let tabs: [Destination]
    let actions: [Destination]?
    let more: [Destination]
    let tab: String
    let title: String
    let appearance: String
    let back: Bool
}

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}

// The page runs under the floating toolbar and tab bar. Telling WebKit they cover its bottom edge keeps fixed toasts
// and the save bar above them.
private final class FactoryWebView: WKWebView {
    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        obscuredContentInsets = UIEdgeInsets(top: 0, left: 0, bottom: safeAreaInsets.bottom, right: 0)
    }
}

final class FactoryController: UITabBarController, UITabBarControllerDelegate, WKNavigationDelegate, WKScriptMessageHandler, ASWebAuthenticationPresentationContextProviding {
    private let host = Bundle.main.object(forInfoDictionaryKey: "FactoryHost") as! String
    private var signInTask: Task<Void, Never>?
    private var authentication: ASWebAuthenticationSession?
    private var origin: URL {
        #if DEBUG
        if URL(string: "http://" + host)?.host == "localhost" { return URL(string: "http://" + host)! }
        #endif
        return URL(string: "https://" + host)!
    }

    private func isFactory(_ url: URL?) -> Bool {
        guard let url else { return false }
        let defaultPort = origin.scheme == "https" ? 443 : 80
        return url.scheme?.lowercased() == origin.scheme && url.host?.lowercased() == origin.host?.lowercased()
            && (url.port ?? defaultPort) == (origin.port ?? defaultPort)
    }
    private var web: WKWebView!
    private var themeObservation: NSKeyValueObservation?
    private var pageObservation: NSKeyValueObservation?
    private var rail: RailState?
    private weak var filterSheet: UIViewController?
    private var filterPath: String?
    private var unavailableView: UIContentUnavailableView?
    private var retryURL: URL?
    private let network = NWPathMonitor()
    private var route: NWPath?

    private var launchURL: URL?

    // Only dashboard pages can be opened through a link: the ones `match` in web/lib/router.js resolves and the old
    // addresses its `moved` redirects. A test compares the two. Auth, API and static files have other owners.
    private static func isPagePath(_ path: String) -> Bool {
        path.wholeMatch(of: #//(?:runs(?:/[A-Za-z0-9_-]+)?|settings(?:/(?:projects|models|limits|notifications|sources|repair|tokens))?|start(?:/new)?|queue|sources|activity|cleanup|controls|session-tickets|triage|upstream|projects|models|capacity)?/#) != nil
    }

    func openLink(_ url: URL) {
        guard let link = URLComponents(url: url, resolvingAgainstBaseURL: false),
              link.user == nil, link.password == nil, (link.fragment ?? "").isEmpty,
              var target = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return }
        var path = link.percentEncodedPath
        if link.scheme?.lowercased() == "factory", link.port == nil {
            if let page = link.percentEncodedHost, !page.isEmpty { path = "/" + page + path }
        } else if link.scheme?.lowercased() != "https" || !isFactory(url) { return }
        if path.isEmpty { path = "/" }
        guard Self.isPagePath(path) else { return }
        target.percentEncodedPath = path
        target.percentEncodedQuery = link.percentEncodedQuery
        guard let destination = target.url else { return }
        if web == nil {
            launchURL = destination
        } else {
            signInTask?.cancel()
            authentication?.cancel()
            filterSheet?.dismiss(animated: false)
            if unavailableView != nil {
                retryURL = destination
                retryUnavailable()
            } else {
                retryURL = nil
                loadPage(destination)
            }
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = FactoryScene.canvas
        delegate = self
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(WeakScriptMessageHandler(self), name: "factoryRail")
        let script = try! String(contentsOf: Bundle.main.url(forResource: "FactoryRail", withExtension: "js")!, encoding: .utf8)
        let expected = String(decoding: try! JSONEncoder().encode(origin.absoluteString), as: UTF8.self)
        configuration.userContentController.addUserScript(WKUserScript(
            source: "if (location.origin === \(expected)) {\n\(script)\n}", injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        web = FactoryWebView(frame: .zero, configuration: configuration)
        themeObservation = web.observe(\.themeColor) { [weak self] _, _ in self?.updateCanvas() }
        pageObservation = web.observe(\.url) { [weak self] web, _ in self?.rememberPage(web.url) }
        // Let the native canvas show through until the first document paints.
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.underPageBackgroundColor = .clear
        web.navigationDelegate = self
        // Scroll room for the bars the page runs under, so its last row can rise above the floating toolbar and tab bar.
        web.scrollView.contentInsetAdjustmentBehavior = .always
        web.translatesAutoresizingMaskIntoConstraints = false
        showLogin()
        loadPage(launchURL ?? lastPage ?? origin)
        launchURL = nil
        network.pathUpdateHandler = { [weak self] path in self?.routeChanged(path) }
        network.start(queue: .main)
    }

    // A new route (Wi-Fi, cellular, a VPN coming up) can reach Forge now, so recover at once instead of waiting
    // for a missed heartbeat or the next backoff step. The page owns its recovery once its scripts run.
    private func routeChanged(_ path: NWPath) {
        defer { route = path }
        guard let route, route != path, path.status == .satisfied, UIApplication.shared.applicationState != .background else { return }
        if unavailableView != nil { retryUnavailable() } else { command("reconnect") }
    }

    // A cold launch reopens the page last shown, filters and open panel included. A link opens as supplied.
    // The composer holds a draft, so its parent page is kept instead.
    private func keepsPage(_ url: URL) -> Bool {
        isFactory(url) && Self.isPagePath(url.path) && !url.path.hasPrefix("/start")
    }

    private var lastPage: URL? {
        UserDefaults.standard.string(forKey: FactoryScene.lastPageKey).flatMap(URL.init(string:)).flatMap { keepsPage($0) ? $0 : nil }
    }

    private func rememberPage(_ url: URL?) {
        guard let url, keepsPage(url) else { return }
        UserDefaults.standard.set(url.absoluteString, forKey: FactoryScene.lastPageKey)
    }

    func disconnect() {
        signInTask?.cancel()
        authentication?.cancel()
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "factoryRail")
        network.cancel()
    }

    private func page(_ item: Destination? = nil) -> UINavigationController {
        let content = UIViewController()
        let navigation = UINavigationController(rootViewController: content)
        navigation.setNavigationBarHidden(true, animated: false)
        if let item {
            navigation.tabBarItem = UITabBarItem(title: item.name, image: UIImage(systemName: item.icon), tag: 0)
        }
        return navigation
    }

    private func showLogin() {
        setViewControllers([page()], animated: false)
        setTabBarHidden(true, animated: false)
        attach(nil)
    }

    private func updateCanvas() {
        let color = web.themeColor ?? FactoryScene.canvas
        view.backgroundColor = color
        view.window?.backgroundColor = color
        (selectedViewController as? UINavigationController)?.topViewController?.view.backgroundColor = color
    }

    private func attach(_ next: RailState?) {
        guard let nav = selectedViewController as? UINavigationController, let content = nav.topViewController else { return }
        // Each tab owns its bars. Only reuse state applied to this same page.
        let previous = web.superview === content.view ? rail : nil
        rail = next
        if web.superview !== content.view {
            updateCanvas()
            web.removeFromSuperview()
            content.view.addSubview(web)
            let area = content.view.safeAreaLayoutGuide
            NSLayoutConstraint.activate([web.leadingAnchor.constraint(equalTo: area.leadingAnchor),
                web.trailingAnchor.constraint(equalTo: area.trailingAnchor), web.topAnchor.constraint(equalTo: area.topAnchor),
                // Run under the toolbar and tab bar so they float over the page.
                web.bottomAnchor.constraint(equalTo: content.view.bottomAnchor)])
        }
        guard let rail else { return }
        let hasControls = rail.tabs.contains { $0.path == "/controls" }
        if previous?.title != rail.title { content.navigationItem.title = rail.title }
        if previous?.back != rail.back {
            nav.setNavigationBarHidden(hasControls && !rail.back, animated: false)
            content.navigationItem.leftBarButtonItem = rail.back ? UIBarButtonItem(
                image: UIImage(systemName: "chevron.backward"), primaryAction: UIAction(title: "Back") { [weak self] _ in
                    self?.command("back")
                }) : nil
            content.navigationItem.leftBarButtonItem?.accessibilityLabel = "Back"
        }
        if previous == nil || previous?.actions != rail.actions {
            let items = (rail.actions ?? []).map(toolbarItem)
            content.setToolbarItems(items, animated: false)
            nav.setToolbarHidden(items.isEmpty, animated: false)
        }
        if !hasControls, previous?.more != rail.more {
            let actions = rail.more.map { destination in
                UIAction(title: destination.name) { [weak self] _ in self?.command("navigate", path: destination.path) }
            }
            let menu = UIBarButtonItem(image: UIImage(systemName: "ellipsis.circle"), menu: UIMenu(children: actions))
            menu.accessibilityLabel = "More"
            content.navigationItem.rightBarButtonItem = menu
        }
    }

    private func toolbarItem(_ action: Destination) -> UIBarButtonItem {
        let item = UIBarButtonItem(image: UIImage(systemName: action.icon), primaryAction: UIAction(title: action.name) { [weak self] _ in
            if action.nativeFilters == true {
                self?.openFilters(action.path)
            } else {
                self?.command("openAction", path: action.path)
            }
        })
        if let value = action.value {
            item.image = nil
            item.title = value
        }
        item.isEnabled = action.disabled != true
        if let count = action.badge, count > 0 { item.badge = .count(count) }
        item.accessibilityLabel = action.name
        return item
    }

    private func readFilters(_ path: String, draft: [String: Any]) async throws -> FilterForm {
        guard isFactory(web.url), unavailableView == nil,
              rail?.actions?.contains(where: { $0.path == path && $0.nativeFilters == true }) == true else {
            throw CancellationError()
        }
        let result = try await web.callAsyncJavaScript("return window.factoryRail.editFilters(path, draft)",
            arguments: ["path": path, "draft": draft], in: nil, contentWorld: .page)
        guard let result = result as? [String: Any] else { throw CancellationError() }
        return try JSONDecoder().decode(FilterForm.self, from: JSONSerialization.data(withJSONObject: result))
    }

    private func openFilters(_ path: String) {
        Task { @MainActor [self] in
            guard let form = try? await readFilters(path, draft: [:]), presentedViewController == nil,
                  unavailableView == nil, rail?.actions?.contains(where: { $0.path == path }) == true else { return }
            let sheet = UIHostingController(rootView: FilterSheet(form: form) { [weak self] values, text, apply in
                guard let self else { throw CancellationError() }
                return try await self.readFilters(path, draft: ["values": values, "text": text, "apply": apply])
            })
            sheet.modalPresentationStyle = .pageSheet
            sheet.sheetPresentationController?.detents = [.medium(), .large()]
            sheet.sheetPresentationController?.prefersGrabberVisible = true
            filterPath = path
            filterSheet = sheet
            present(sheet, animated: true)
        }
    }

    private func command(_ name: String, path: String = "") {
        guard isFactory(web.url) else { return }
        web.callAsyncJavaScript("window.factoryRail[action](path)", arguments: ["action": name, "path": path], in: nil, in: .page, completionHandler: nil)
    }

    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        guard let rail, rail.tabs.indices.contains(selectedIndex) else { return }
        attach(rail)
        command("navigate", path: rail.tabs[selectedIndex].path)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let source = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, source.protocol == origin.scheme, source.host == origin.host,
              source.port == (origin.port ?? 0) || (origin.port == nil && source.port == 443),
              let data = try? JSONSerialization.data(withJSONObject: message.body),
              let next = try? JSONDecoder().decode(RailState.self, from: data) else { return }
        let defaults = UserDefaults.standard
        if defaults.string(forKey: FactoryScene.appearanceKey) != next.appearance {
            defaults.set(next.appearance, forKey: FactoryScene.appearanceKey)
        }
        view.window?.overrideUserInterfaceStyle = FactoryScene.style(for: next.appearance)
        if let filterSheet, !next.signedIn || next.actions?.contains(where: { $0.path == filterPath && $0.nativeFilters == true }) != true {
            filterSheet.dismiss(animated: true)
        }
        guard next.signedIn, !next.tabs.isEmpty else {
            if rail != nil || (selectedViewController as? UINavigationController)?.isNavigationBarHidden == false { showLogin() }
            return
        }
        guard rail != next else { return }
        if rail?.tabs != next.tabs {
            // A changed count updates its tab in place. Rebuilding the tabs would move the web view.
            if rail?.tabs.elementsEqual(next.tabs, by: { $0.isSameTab(as: $1) }) != true {
                setViewControllers(next.tabs.map { page($0) }, animated: false)
                setTabBarHidden(false, animated: false)
            }
            for (tab, controller) in zip(next.tabs, viewControllers ?? []) {
                let badge = tab.badge.flatMap { $0 > 0 ? String($0) : nil }
                if controller.tabBarItem.badgeValue != badge { controller.tabBarItem.badgeValue = badge }
            }
        }
        let index = next.tabs.firstIndex { $0.path == next.tab } ?? 0
        if selectedIndex != index { selectedIndex = index }
        attach(next)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if action.targetFrame?.isMainFrame == false { decisionHandler(.allow); return }
        if isFactory(url), url.path == "/auth/login", action.targetFrame?.isMainFrame == true {
            decisionHandler(.cancel)
            startSignIn(url)
            return
        }
        if isFactory(url), action.targetFrame != nil { decisionHandler(.allow); return }
        decisionHandler(.cancel)
        // Resolve authenticated thread links in this cookie store before handing the deep link to T3.
        if isFactory(url), url.path.hasPrefix("/api/threads/"), url.path.hasSuffix("/open"),
           action.navigationType == .linkActivated {
            webView.load(action.request)
            return
        }
        if url.scheme == "t3code", url.host == "threads", isFactory(action.sourceFrame.request.url) {
            UIApplication.shared.open(url)
            return
        }
        if action.navigationType == .linkActivated, ["https", "http"].contains(url.scheme) {
            UIApplication.shared.open(url)
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }

    private func startSignIn(_ login: URL) {
        guard signInTask == nil, view.window != nil else { return }
        signInTask = Task { @MainActor in
            defer { signInTask = nil }
            do {
                let status = origin.appendingPathComponent("api/auth")
                let (data, response) = try await URLSession.shared.data(from: status)
                let supported = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["nativeHandoff"] as? Bool
                guard isFactory(response.url), supported == true else {
                    throw SignInError.serverUpdate
                }
                try Task.checkCancellation()
                let verifier = Self.base64URL(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
                let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
                guard var components = URLComponents(url: login, resolvingAgainstBaseURL: false) else {
                    throw SignInError.denied
                }
                // Keep the exact encoding of returnTo while replacing any challenge supplied by the page.
                var items = components.percentEncodedQueryItems ?? []
                items.removeAll { $0.name.removingPercentEncoding == "native_challenge" }
                items.append(URLQueryItem(name: "native_challenge", value: challenge))
                components.percentEncodedQueryItems = items
                guard let start = components.url else { throw SignInError.denied }
                let callback = try await systemSignIn(start)
                try Task.checkCancellation()
                guard let fields = URLComponents(url: callback, resolvingAgainstBaseURL: false),
                      fields.scheme == Self.callbackScheme, fields.host == "sign-in", fields.path.isEmpty,
                      fields.queryItems?.first(where: { $0.name == "state" })?.value == challenge,
                      let code = fields.queryItems?.first(where: { $0.name == "code" })?.value,
                      isFactory(web.url) else { throw SignInError.denied }
                // The POST runs in WebKit's cookie store. Only Forge sets the HttpOnly session cookie.
                _ = try await web.callAsyncJavaScript("""
                    const res = await fetch("/api/auth/native/exchange", {
                      method: "POST", credentials: "same-origin", redirect: "error",
                      headers: {"Content-Type": "application/json"}, body: JSON.stringify({code, verifier})
                    });
                    if (!res.ok) throw new Error("Sign-in expired");
                    const destination = new URL((await res.json()).returnTo, location.origin);
                    if (destination.origin !== location.origin) throw new Error("Invalid destination");
                    location.replace(destination.href);
                    """, arguments: ["code": code, "verifier": verifier], in: nil, contentWorld: .defaultClient)
            } catch {
                if Task.isCancelled || (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin { return }
                let message = (error as? SignInError)?.errorDescription ?? "Return to Forge and try signing in again."
                let alert = UIAlertController(title: "Couldn’t sign in", message: message, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "OK", style: .default))
                present(alert, animated: true)
            }
        }
    }

    private static let callbackScheme = "house.thezoo.t3factory"

    private func systemSignIn(_ url: URL) async throws -> URL {
        // A cold launch can reach the login redirect before the scene can present the sheet.
        guard let scene = view.window?.windowScene else { throw SignInError.presentation }
        if scene.activationState != .foregroundActive {
            for await _ in NotificationCenter.default.notifications(named: UIScene.didActivateNotification, object: scene) {
                if scene.activationState == .foregroundActive { break }
            }
            try Task.checkCancellation()
        }
        defer { authentication = nil }
        return try await withCheckedThrowingContinuation { continuation in
            // A failed start can also call the completion handler. Serialize both paths on the main actor.
            var pending: CheckedContinuation<URL, Error>? = continuation
            let session = ASWebAuthenticationSession(url: url, callback: .customScheme(Self.callbackScheme)) { result, error in
                Task { @MainActor in
                    guard let reply = pending else { return }
                    pending = nil
                    if let result { reply.resume(returning: result) }
                    else { reply.resume(throwing: error ?? SignInError.denied) }
                }
            }
            authentication = session
            session.presentationContextProvider = self
            if !session.start() {
                pending = nil
                continuation.resume(throwing: SignInError.presentation)
            }
        }
    }

    private static func base64URL(_ bytes: Data) -> String {
        bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private enum SignInError: LocalizedError {
        case serverUpdate, denied, presentation
        var errorDescription: String? {
            switch self {
            case .serverUpdate: "This Forge server needs an update to support iPhone sign-in."
            case .denied: "Pocket ID sign-in was denied or expired."
            case .presentation: "iOS couldn’t open the sign-in sheet. Try again."
            }
        }
    }

    private func loadPage(_ url: URL) {
        web.load(URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 15))
    }

    // Replaces any attempt still loading: a load started on a route that has gone can hang until it times out.
    func retryUnavailable() {
        guard let url = retryURL, let unavailableView else { return }
        web.stopLoading()
        unavailableView.configuration = unavailableScreen(retrying: true)
        loadPage(url)
    }

    // Retry stays available while retrying, so an attempt that hangs can be replaced.
    private func unavailableScreen(retrying: Bool = false, message: String? = nil) -> UIContentUnavailableConfiguration {
        var config = retrying ? UIContentUnavailableConfiguration.loading() : .empty()
        if !retrying { config.image = UIImage(systemName: "network.slash") }
        config.text = retrying ? "Reconnecting" : "Forge is unreachable"
        config.secondaryText = message ?? "Connect to your home network or Tailscale, then retry."
        config.button.title = "Retry connection"
        config.button.image = UIImage(systemName: "arrow.clockwise")
        config.buttonProperties.primaryAction = UIAction(title: "Retry connection") { [weak self] _ in self?.retryUnavailable() }
        return config
    }

    private func unavailable(_ url: URL?, message: String? = nil) {
        filterSheet?.dismiss(animated: true)
        // Retry only a page GET. Action requests and sign-in callbacks belong to their original attempts.
        if let url, isFactory(url), !url.path.hasPrefix("/api/"), !url.path.hasPrefix("/auth/") {
            retryURL = url
        } else { retryURL = origin }
        let config = unavailableScreen(message: message)
        if let unavailableView { unavailableView.configuration = config; return }
        let screen = UIContentUnavailableView(configuration: config)
        screen.backgroundColor = .systemBackground
        screen.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(screen)
        NSLayoutConstraint.activate([screen.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            screen.trailingAnchor.constraint(equalTo: view.trailingAnchor), screen.topAnchor.constraint(equalTo: view.topAnchor),
            screen.bottomAnchor.constraint(equalTo: view.bottomAnchor)])
        unavailableView = screen
        UIAccessibility.post(notification: .screenChanged, argument: screen)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame, isFactory(response.response.url),
           let http = response.response as? HTTPURLResponse,
           (500...599).contains(http.statusCode) || (http.statusCode == 404 && Self.isPagePath(http.url?.path ?? "")) {
            // Off the private network, the public association-file host returns 404 for dashboard pages.
            unavailable(http.url)
            decisionHandler(.cancel)
        } else { decisionHandler(.allow) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard isFactory(webView.url) else { return }
        unavailableView?.removeFromSuperview()
        unavailableView = nil
        retryURL = nil
    }

    private func navigationFailed(_ error: Error) {
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled { return }
        // WebKit also reports a policy cancellation when opening the system sign-in sheet or an external link.
        if failure.domain == "WebKitErrorDomain" && failure.code == 102 { return }
        unavailable(failure.userInfo[NSURLErrorFailingURLErrorKey] as? URL,
                    message: failure.domain == NSURLErrorDomain ? nil : failure.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        navigationFailed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        navigationFailed(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
}
