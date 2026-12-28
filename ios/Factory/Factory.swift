import AuthenticationServices
import FactoryCore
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
        let controller = FactoryController(defaults: .standard, dataStore: .default(), network: NWPathMonitor())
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
        (window?.rootViewController as? FactoryController)?.resume()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        (window?.rootViewController as? FactoryController)?.suspend()
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        (window?.rootViewController as? FactoryController)?.disconnect()
        window = nil
    }
}

// The legacy UITabBar follows the physical screen. A native pane can be
// narrower or wider as the scene folds, so reserve space in its own layout.
private struct DashboardRail<Content: View>: View {
    let tabs: [Screen.Entry]
    let selected: String
    let more: [Screen.Entry]
    @ObservedObject var live: LiveStore
    let badgeEntry: Screen.Entry?
    @State private var badgeFields: [String]?
    @State private var lastBadgeInputs: [LiveValue?] = []
    let navigate: (String) -> Void
    let link: (String, Bool) -> Void
    let content: Content
    @AppStorage("factorySidebarCompact") private var compact = true

    var body: some View {
        GeometryReader { area in
            let side = area.size.width >= 620 && area.size.height >= 410
            let canExpand = side && area.size.width >= 800
            let labels = canExpand && !compact
            HStack(spacing: 0) {
                if side {
                    VStack(alignment: .leading, spacing: 6) {
                        if canExpand {
                            let label = compact ? "Expand sidebar" : "Collapse sidebar"
                            Button(label, systemImage: "sidebar.left") { compact.toggle() }
                                .labelStyle(.iconOnly).frame(width: 44, height: 44).help(label)
                        }
                        destinations(tabs, labels: labels)
                        Spacer(minLength: 0)
                    }
                    .padding(6)
                    .frame(width: labels ? 166 : 60, alignment: .leading)
                    Divider()
                }
                content.safeAreaInset(edge: .bottom, spacing: 0) {
                    if !side {
                        HStack(spacing: 0) { destinations(tabs, labels: false) }
                            .padding(4).background(.bar)
                    }
                }
            }
            .background(Color(uiColor: .systemGroupedBackground))
        }
        .task(id: badgeInputs) {
            guard let badgeEntry, !badgeInputs.isEmpty, badgeInputs != lastBadgeInputs else { return }
            let snapshot = live.state, input = live.requestInput(overview: true)
            do {
                let page = try await live.screen(badgeEntry, input: input)
                guard let counts = page.badges else { return }
                badgeFields = page.invalidateOn
                lastBadgeInputs = snapshot.values(for: page.invalidateOn, input: input)
                live.updateCounts(counts)
            } catch LiveError.revoked {
                if !Task.isCancelled { live.logout() }
            } catch { /* Keep the last counts until the next live change. */ }
        }
    }

    // Now and Controls already return counts with their rows. Elsewhere the
    // rail reads the same projection when its live inputs change.
    private var badgeInputs: [LiveValue?] {
        guard badgeEntry != nil, live.canWrite else { return [] }
        let input = live.requestInput(overview: true)
        return live.state.values(for: badgeFields, input: input)
    }

    private func destinations(_ items: [Screen.Entry], labels: Bool) -> some View {
        ForEach(Array(items.enumerated()), id: \.element.route) { index, item in
            let active = item.route == selected
            let shortcut = KeyEquivalent(Character(String(index + 1)))
            let count = live.tabCounts[item.route] ?? 0
            Button { navigate(item.route) } label: {
                HStack {
                    Image(systemName: ScreenView.symbol(item.symbol))
                        .frame(width: 28)
                        .overlay(alignment: .topTrailing) {
                            if count > 0 {
                                Text(String(count)).font(.caption2.bold()).foregroundStyle(.white)
                                    .padding(.horizontal, 4).background(.red, in: Capsule()).offset(x: 8, y: -7)
                            }
                        }
                    if labels { Text(verbatim: item.text).lineLimit(1).minimumScaleFactor(0.8); Spacer(minLength: 0) }
                }
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(active ? Color.accentColor.opacity(0.13) : Color.clear, in: RoundedRectangle(cornerRadius: 14))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(active ? Color.accentColor : Color.primary)
            .help(item.text)
            .keyboardShortcut(shortcut, modifiers: .command)
            .accessibilityLabel(item.text)
            .accessibilityValue(count > 0 ? String(count) : "")
            .accessibilityAddTraits(active ? .isSelected : [])
            .contextMenu {
                Button("Open " + item.text, systemImage: "arrow.right") { navigate(item.route) }
                Button("Open in browser", systemImage: "safari") { link(item.route, false) }
                    .keyboardShortcut(shortcut, modifiers: [.command, .shift])
                Button("Copy link", systemImage: "link") { link(item.route, true) }
                if item.route == "/controls" {
                    ForEach(more, id: \.route) { extra in
                        Button(extra.text, systemImage: ScreenView.symbol(extra.symbol)) { navigate(extra.route) }
                    }
                }
            }
        }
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
    struct Detail: Decodable, Equatable {
        let id: String
        let ticket: Bool?
        let width: CGFloat
        let hidden: Bool
        let revision: Int
    }
    let detail: Detail?
    let start, prefill: String?
    let listRevision, settingsRevision: Int?
    let storage: Bool?
    let cleanupStates: [String]?
    let connected: Bool?
    let signedIn: Bool
    let signedOut: Bool?
    let tabs: [Destination]
    let actions: [Destination]?
    let more: [Destination]
    let tab: String
    let title: String
    let palette: String?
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
    private lazy var transport = SessionTransport(dashboard: dashboard)
    private var live: LiveStore?
    private var starts = [Screen.Entry]()
    private weak var startSheet: UIViewController?
    private var accents = [String: [String: String]]()
    private var nativeTabs = [Screen.Entry]()
    private var history = [String]()
    private var nativePath: String?
    private var currentTab = "/"
    private var dashboardEntries = [Screen.Entry]()
    private var nativeBadges: [String: Int]?
    private var screenEntry, detailEntry, ticketEntry, listEntry, queueEntry, storageEntry, controlsEntry, settingsEntry: Screen.Entry?
    private var savedViews = [String: Screen.ListState]()
    private var detailHost: UIHostingController<ScreenView>?
    private var detailWidth: NSLayoutConstraint?
    private var fullRun: String?
    private var commandsAbove = false
    private weak var screenSheet: UIViewController?
    private let liveDirectory: URL
    private var checking = true
    private var nativeMode: String?
    private var loginScreen: UIHostingController<SignIn>?
    private var manualKey: String { "factoryManualSignIn." + host }
    private var signInTask: Task<Void, Never>?
    private var authentication: ASWebAuthenticationSession?
    private var origin: URL {
        #if DEBUG
        if URL(string: "http://" + host)?.host == "localhost" { return URL(string: "http://" + host)! }
        #endif
        return URL(string: "https://" + host)!
    }

    private var web: WKWebView!
    private var themeObservation: NSKeyValueObservation?
    private var pageObservation: NSKeyValueObservation?
    private var rail: RailState?
    private weak var filterSheet: UIViewController?
    private var filterPath: String?
    private var unavailableView: UIContentUnavailableView?
    private var retryURL: URL?
    private let defaults: UserDefaults
    private let dataStore: WKWebsiteDataStore
    private let network: NWPathMonitor?

    init(defaults: UserDefaults, dataStore: WKWebsiteDataStore, network: NWPathMonitor?,
         liveDirectory: URL = URL.applicationSupportDirectory.appending(path: "Live")) {
        self.defaults = defaults
        self.dataStore = dataStore
        self.network = network
        self.liveDirectory = liveDirectory
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private var route: NWPath?

    private var launchURL: URL?

    private var dashboard: Dashboard { Dashboard(origin: origin) }

    private func isFactory(_ url: URL?) -> Bool { dashboard.isFactory(url) }

    func openLink(_ url: URL) {
        guard let destination = dashboard.destination(url) else { return }
        if checking || loginScreen != nil {
            launchURL = destination
            if checking && unavailableView != nil { retryUnavailable() }
        } else {
            signInTask?.cancel()
            authentication?.cancel()
            filterSheet?.dismiss(animated: false)
            screenSheet?.dismiss(animated: false)
            startSheet?.dismiss(animated: false)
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
        setTabBarHidden(true, animated: false)
        checkSession()
        network?.pathUpdateHandler = { [weak self] path in self?.routeChanged(path) }
        network?.start(queue: .main)
    }

    private func prepareWeb() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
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
    }

    private func checkSession() {
        signInTask?.cancel()
        signInTask = Task { @MainActor in
            defer { if !Task.isCancelled { signInTask = nil } }
            do {
                // WebKit can crash resolving cookies(for:) on cold launch. Filter the installed jar by exact host instead.
                let cookies = await dataStore.httpCookieStore.allCookies()
                try Task.checkCancellation()
                let installed = cookies.filter(dashboard.isSession)
                if installed.count == 1 {
                    live = try? LiveStore(dashboard: dashboard, cookie: installed[0], directory: liveDirectory)
                } else { live = nil }
                let status = try await transport.status(cookies)
                try Task.checkCancellation()
                checking = false
                if let signedIn = status.signedIn,
                   status.mode == "pairing" || (status.mode == "oidc" && status.nativeHandoff == true) {
                    nativeMode = status.mode
                    nativeTabs = status.tabs
                    if !nativeTabs.isEmpty {
                        accents = status.accents
                        applyAccent()
                    }
                    dashboardEntries = status.dashboard.filter {
                        $0.valid && (["/", "/activity", "/sources", "/controls"].contains($0.route) || Screen.Entry.extensionRoute($0.route))
                    }
                    screenEntry = status.screen
                    listEntry = status.list
                    settingsEntry = status.settings
                    queueEntry = status.queue
                    controlsEntry = dashboardEntries.first { $0.route == "/controls" } ?? status.controls
                    detailEntry = status.detail
                    ticketEntry = status.ticket
                    storageEntry = status.storage
                    starts = status.starts.filter { $0.valid && ["/start", "/start/new"].contains($0.route) }
                    if !signedIn {
                        let expired = cookies.contains(where: dashboard.isSession)
                        await endSession(automatic: !expired && !defaults.bool(forKey: manualKey))
                        return
                    }
                }
                loadPage(dashboard.resolve(launchURL, restoring: lastPage))
                launchURL = nil
            } catch {
                guard !Task.isCancelled else { return }
                if case SessionError.rejected = error { clearLiveState() }
                unavailable(dashboard.resolve(launchURL, restoring: lastPage))
            }
        }
    }

    private func clearLiveState() {
        nativeBadges = nil
        savedViews.removeAll()
        removeDetail()
        screenSheet?.dismiss(animated: false)
        startSheet?.dismiss(animated: false)
        live?.logout()
        live = nil
    }

    private func endSession(automatic: Bool = false) async {
        // A settled 401 or completed logout ends this document. Its history, pending work and
        // local storage must not become the next account's starting state.
        clearLiveState()
        filterSheet?.dismiss(animated: false)
        nativePath = nil
        history = []
        if let web, web.url != nil || web.isLoading {
            web.navigationDelegate = nil
            web.stopLoading()
            web.configuration.userContentController.removeScriptMessageHandler(forName: "factoryRail")
            web.removeFromSuperview()
            self.web = nil
        }
        rail = nil
        defaults.removeObject(forKey: FactoryScene.lastPageKey)
        defaults.set(true, forKey: manualKey)
        unavailableView?.removeFromSuperview()
        unavailableView = nil
        retryURL = nil
        showSignIn(busy: true)
        for cookie in await dataStore.httpCookieStore.allCookies() where dashboard.isSession(cookie) {
            await dataStore.httpCookieStore.deleteCookie(cookie)
        }
        let privateData = WKWebsiteDataStore.allWebsiteDataTypes().subtracting([WKWebsiteDataTypeCookies])
        await dataStore.removeData(ofTypes: privateData, modifiedSince: .distantPast)
        guard !Task.isCancelled else { return }
        if automatic && nativeMode == "oidc" {
            await authenticate("")
        } else {
            showSignIn()
        }
    }

    private func showSignIn(busy: Bool = false, message: String? = nil) {
        let login = SignIn(host: host, pairing: nativeMode == "pairing", busy: busy, message: message) { [weak self] input in
            self?.startSignIn(input)
        }
        if let loginScreen {
            loginScreen.rootView = login
        } else {
            let screen = UIHostingController(rootView: login)
            loginScreen = screen
            setViewControllers([screen], animated: false)
            setTabBarHidden(true, animated: false)
            if nativeTabs.isEmpty {
                if web == nil { prepareWeb() }
                web.accessibilityElementsHidden = true
                mountWeb(in: view)
            }
        }
    }

    // A new route (Wi-Fi, cellular, a VPN coming up) can reach Forge now, so recover at once instead of waiting
    // for a missed heartbeat or the next backoff step. The page owns its recovery once its scripts run.
    private func routeChanged(_ path: NWPath) {
        defer { route = path }
        guard let route, route != path, path.status == .satisfied, UIApplication.shared.applicationState != .background else { return }
        if nativePath != nil { live?.foreground() } else if unavailableView != nil { retryUnavailable() } else if loginScreen == nil { command("reconnect") }
    }

    private var lastPage: URL? {
        defaults.string(forKey: FactoryScene.lastPageKey).flatMap(URL.init(string:))
    }

    private func rememberPage(_ url: URL?) {
        guard loginScreen == nil, let url, dashboard.keepsPage(url) else { return }
        if nativePath != nil { live?.rememberList(url, dashboard: dashboard) }
        defaults.set(url.absoluteString, forKey: FactoryScene.lastPageKey)
    }

    func resume() {
        if unavailableView != nil { retryUnavailable() }
        else if nativePath != nil { live?.foreground() }
        else if rail?.signedIn == true {
            live?.dashboardConnection(rail?.connected == true)
            live?.reconcile()
        }
    }

    func suspend() { live?.suspend() }

    func disconnect() {
        removeDetail()
        suspend()
        signInTask?.cancel()
        authentication?.cancel()
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "factoryRail")
        network?.cancel()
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
        if web == nil { prepareWeb() }
        web.accessibilityElementsHidden = false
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

    private func mountWeb(in container: UIView) {
        web.removeFromSuperview()
        container.insertSubview(web, at: 0)
        let area = container.safeAreaLayoutGuide
        NSLayoutConstraint.activate([web.leadingAnchor.constraint(equalTo: area.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: area.trailingAnchor), web.topAnchor.constraint(equalTo: area.topAnchor),
            // Run under the toolbar and tab bar so they float over the page.
            web.bottomAnchor.constraint(equalTo: container.bottomAnchor)])
    }

    private func attach(_ next: RailState?) {
        guard let nav = selectedViewController as? UINavigationController, let content = nav.topViewController else { return }
        // Each tab owns its bars. Only reuse state applied to this same page.
        let previous = web.superview === content.view ? rail : nil
        rail = next
        if web.superview !== content.view {
            updateCanvas()
            mountWeb(in: content.view)
        }
        if let next, next.tabs.indices.contains(selectedIndex), next.tabs[selectedIndex].path == next.tab {
            updateDetail(next.detail, previous: previous?.detail, in: content)
        } else { removeDetail() }
        guard let rail else { return }
        let hasControls = rail.tabs.contains { $0.path == "/controls" }
        if previous?.title != rail.title { content.navigationItem.title = rail.title }
        if previous?.back != rail.back {
            content.navigationItem.leftBarButtonItem = rail.back ? UIBarButtonItem(
                image: UIImage(systemName: "chevron.backward"), primaryAction: UIAction(title: "Back") { [weak self] _ in
                    self?.command("back")
                }) : nil
            content.navigationItem.leftBarButtonItem?.accessibilityLabel = "Back"
        }
        if previous == nil || previous?.storage != rail.storage || previous?.actions != rail.actions || previous?.tab != rail.tab || previous?.back != rail.back {
            updateToolbar(rail, in: nav)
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

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        // The Duo moves its tabs from the side to the bottom during rotation.
        // In that posture UIKit puts the navigation toolbar behind the tabs.
        guard let rail, !isTabBarHidden, let nav = selectedViewController as? UINavigationController else { return }
        let frame = tabBar.convert(tabBar.bounds, to: view)
        let bottom = !frame.isEmpty && frame.width > frame.height && frame.midY > view.bounds.midY && frame.intersects(view.bounds)
        if commandsAbove != bottom {
            commandsAbove = bottom
            updateToolbar(rail, in: nav)
        }
    }

    private func updateToolbar(_ rail: RailState, in nav: UINavigationController) {
        var items = (rail.actions ?? []).map(toolbarItem)
        let query = web.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?.queryItems
        let source = query?.first { $0.name == "view" }?.value ?? "triage"
        if let entry = dashboardEntries.first(where: { $0.route == web.url?.path }), rail.detail == nil, live != nil,
           entry.route != "/controls", entry.route != "/sources" || source == "triage" {
            items.append(iconItem(entry.text, symbol: entry.symbol) { [weak self] in self?.openScreen(entry) })
        }
        if rail.tab == "/runs", !items.isEmpty, live != nil {
            for entry in [screenEntry, rail.detail == nil ? listEntry : nil].compactMap({ $0 }) where entry.valid {
                items.append(iconItem(entry.text, symbol: entry.symbol) { [weak self] in self?.openScreen(entry) })
            }
        }
        if rail.storage == true, let entry = storageEntry, entry.route == "/cleanup", entry.valid, live != nil {
            items.append(iconItem(entry.text, symbol: entry.symbol) { [weak self] in self?.openScreen(entry) })
        }
        if rail.tab == "/queue", let entry = queueEntry, entry.valid, entry.route == "/queue", live != nil {
            items.append(iconItem(entry.text, symbol: entry.symbol) { [weak self] in self?.openScreen(entry) })
        }
        if rail.tab == "/controls", !rail.back, let entry = controlsEntry, entry.valid, live != nil {
            items.append(iconItem(entry.text, symbol: entry.symbol) { [weak self] in self?.openScreen(entry) })
        }
        if ["/controls", "/sources"].contains(rail.tab), let entry = settingsEntry, entry.valid, entry.route == "/settings", let live {
            items.append(iconItem(entry.text, symbol: entry.symbol) { [weak self] in
                guard let self, self.live === live else { return }
                let view = self.settingsView(live, address: self.web.url.flatMap(self.dashboard.returnPath))
                let sheet = UIHostingController(rootView: view)
                sheet.modalPresentationStyle = .fullScreen
                self.screenSheet = sheet
                self.present(sheet, animated: true)
            })
        }
        guard let content = nav.topViewController else { return }
        let hasControls = rail.tabs.contains { $0.path == "/controls" }
        let above = hasControls && commandsAbove && !items.isEmpty
        content.setToolbarItems(above ? nil : items, animated: false)
        if hasControls { content.navigationItem.rightBarButtonItems = above ? Array(items.reversed()) : nil }
        nav.setToolbarHidden(above || items.isEmpty, animated: false)
        nav.setNavigationBarHidden(hasControls && !rail.back && !above, animated: false)
    }

    private func removeDetail() {
        guard let host = detailHost else { return }
        host.willMove(toParent: nil)
        host.view.removeFromSuperview()
        host.removeFromParent()
        detailHost = nil
        detailWidth = nil
        command("coverDetail")
    }

    private func updateDetail(_ detail: RailState.Detail?, previous: RailState.Detail?, in content: UIViewController) {
        if detail?.id != previous?.id { fullRun = nil }
        let ticket = detail?.ticket == true
        let address = web.url.flatMap(dashboard.returnPath)
        let key = web.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?.queryItems?.first { $0.name == "ticket" }?.value
        guard let detail, let entry = ticket ? ticketEntry : detailEntry,
              entry.route == (ticket ? "/ticket" : "/runs/:id"), entry.valid,
              let live, detail.id != fullRun, (0.1...1).contains(detail.width),
              let path = ticket ? address : Screen.Link.runPath(detail.id),
              ticket ? key?.uppercased() == detail.id : web.url?.path == path else {
            removeDetail()
            return
        }
        if previous?.id != detail.id || previous?.ticket != detail.ticket || detailHost?.parent !== content {
            removeDetail()
        } else if previous?.revision != detail.revision {
            detailHost?.rootView.revision = detail.revision
        }
        if detailHost == nil {
            guard !detail.hidden else { return }
            var screen = screenView(entry, live: live, run: detail.id, address: path)
            screen.revision = detail.revision
            let host = UIHostingController(rootView: screen)
            detailHost = host
            content.addChild(host)
            host.view.translatesAutoresizingMaskIntoConstraints = false
            content.view.addSubview(host.view)
            NSLayoutConstraint.activate([
                host.view.topAnchor.constraint(equalTo: web.topAnchor),
                host.view.bottomAnchor.constraint(equalTo: web.bottomAnchor),
                host.view.trailingAnchor.constraint(equalTo: web.trailingAnchor)
            ])
            host.didMove(toParent: content)
        }
        guard let host = detailHost else { return }
        if detailWidth?.multiplier != detail.width {
            detailWidth?.isActive = false
            detailWidth = host.view.widthAnchor.constraint(equalTo: web.widthAnchor, multiplier: detail.width)
            detailWidth?.isActive = true
        }
        host.view.isHidden = detail.hidden
        command("coverDetail", path: detail.hidden ? "" : detail.id)
    }

    private func settingsView(_ live: LiveStore, address: String?) -> SettingsView {
        return SettingsView(draft: live.settings, tokens: live.tokens, live: live,
                    address: address, close: nativePath == nil ? nil : { [weak self] in self?.back() }, browser: { [weak self] path in
                        guard let self, self.live === live, let url = self.dashboard.localPage(path) else { return }
                        UIApplication.shared.open(url)
                    }, copyLink: { [weak self] path in
                        guard let self, self.live === live else { return }
                        self.follow(path, copy: true)
                    }) { [weak self] path in
                        guard let self, self.live === live else { return }
                        if let url = Screen.webURL(path) { UIApplication.shared.open(url) }
                        else { self.follow(path, copy: false) }
                    }
    }

    // Keep the legacy rail as an independent rollback destination. No browser
    // history, script messages or page loads participate in a native visit.
    private func showNative(_ path: String, initial: [String: String] = [:], replacing: Bool = false) {
        guard !nativeTabs.isEmpty, let live else { return }
        let path = dashboard.canonicalPath(path)
        let parts = URLComponents(string: path)
        let query = parts?.queryItems ?? []
        func value(_ name: String) -> String? { query.first { $0.name == name }?.value }
        let base = parts?.path ?? "/"
        let ticket = value("ticket")?.uppercased()
        let entry: Screen.Entry?
        var subject: String?
        var tab = base
        if base == "/start" || base == "/start/new" {
            entry = starts.first { $0.route == base }
            tab = currentTab
        } else if let ticket, Screen.Link.ticketPath(ticket) != nil {
            entry = ticketEntry
            subject = ticket
        } else if base.hasPrefix("/runs/") {
            entry = detailEntry
            subject = String(base.dropFirst(6))
            tab = "/runs"
        } else if base == "/settings" || base.hasPrefix("/settings/") ||
                    (base == "/sources" && !["triage", ""].contains(value("view") ?? "")) {
            entry = settingsEntry
        } else if base == "/queue" { entry = queueEntry }
        else if base == "/runs" { entry = listEntry }
        else if base == "/cleanup" { entry = storageEntry }
        else if base == "/run-summary" { entry = screenEntry }
        else { entry = dashboardEntries.first { $0.route == base } }
        guard let entry, entry.valid else { rollback(path); return }
        let index = nativeTabs.firstIndex { $0.route == tab } ?? nativeTabs.firstIndex { $0.route == "/controls" } ?? 0
        if nativePath == nil {
            setViewControllers([page()], animated: false)
            setTabBarHidden(true, animated: false)
        }
        if let current = nativePath, current != path, !replacing {
            history.append(current)
            if history.count > 64 { history.removeFirst() }
        }
        nativePath = path
        currentTab = nativeTabs[index].route
        guard let nav = selectedViewController as? UINavigationController else { return }
        func mounted<Content: View>(_ view: Content) -> UIViewController {
            let more = [dashboardEntries.first { $0.route == "/activity" }, storageEntry, settingsEntry].compactMap { $0 }
            let badges = ["/", "/controls"].contains(entry.route) ? nil : dashboardEntries.first { $0.route == "/controls" }
            let rail = DashboardRail(tabs: nativeTabs, selected: currentTab, more: more, live: live,
                                     badgeEntry: badges, navigate: { [weak self] route in
                guard let self, self.live === live else { return }
                let destination = live.tabAddress(route, dashboard: self.dashboard)
                if self.nativePath == destination {
                    // Retapping a tab leaves its query in place and resets only
                    // the reading position, including a paged list's offset.
                    self.savedViews[route]?.anchor = nil
                    self.savedViews[route]?.offset = 0
                }
                self.history.removeAll()
                self.showNative(destination, replacing: true)
            }, link: { [weak self] route, copy in
                guard let self, self.live === live, let url = self.dashboard.localPage(route) else { return }
                if copy { UIPasteboard.general.url = url } else { UIApplication.shared.open(url) }
            }, content: view)
            return UIHostingController(rootView: rail)
        }
        let root: UIViewController
        if entry.route == "/settings" {
            root = mounted(settingsView(live, address: path).onReceive(live.settings.requiresDashboard) { [weak self] in
                guard let self, self.live === live, self.nativePath == path else { return }
                self.rollback(path)
            })
        } else {
            let list = ["/queue", "/runs", "/cleanup", "/sources"].contains(entry.route)
            var screen = screenView(entry, live: live, run: subject, address: list || subject != nil ? path : nil)
            screen.initialStart = initial
            screen.standalone = true
            screen.back = !history.isEmpty || path != nativeTabs[index].route
            if base == "/start" || base == "/start/new" {
                screen.start = live
                screen.link = base == "/start" ? (query.filter { $0.name == "ticket" }.count == 1 ? ticket ?? "" : "") : nil
                screen.investigate = initial["investigate"] != nil
            }
            if base == "/runs" {
                screen.compose = { [weak self] in self?.showNative("/start/new") }
            }
            if base == "/runs", let summary = screenEntry, summary.valid {
                screen.summary = { [weak self] in self?.showNative(summary.route) }
            }
            if dashboardEntries.contains(where: { $0.route == entry.route }) {
                configureDashboard(&screen, entry: entry, live: live)
            }
            var host = StartScreen(live: live, screen: screen, queue: entry.route == "/queue")
            if subject != nil, let parent = entry.route == "/ticket" ? queueEntry : listEntry {
                var parentAddress = URLComponents()
                parentAddress.path = parent.route
                let filters = query.filter { $0.name != "ticket" }
                if !filters.isEmpty { parentAddress.queryItems = filters }
                var companion = screenView(parent, live: live, address: parentAddress.string)
                companion.standalone = true
                companion.queue = parent.route == "/queue"
                host.companion = companion
            }
            root = mounted(host)
        }
        nav.setViewControllers([root], animated: false)
        if let url = dashboard.localPage(path) { rememberPage(url) }
        live.select(.init(sections: [.upNext, .epics, .sessionTickets]))
    }

    private func back() {
        showNative(history.popLast() ?? live?.tabAddress(currentTab, dashboard: dashboard) ?? currentTab, replacing: true)
    }

    private func rollback(_ path: String) {
        let url = dashboard.localPage(path) ?? dashboard.resolve(nil, restoring: lastPage)
        nativeTabs = []
        history = []
        nativePath = nil
        live?.suspend()
        showLogin()
        loadPage(url)
    }

    private func follow(_ path: String, copy: Bool) {
        if nativePath != nil, !copy {
            if dashboard.localPage(path) != nil || Screen.Entry.extensionRoute(path) {
                let replace = nativePath == "/sources" && path.hasPrefix("/sources?view=")
                showNative(path, replacing: replace)
            }
            return
        }
        guard let url = dashboard.localPage(path) ?? (copy ? Screen.webURL(path) : nil) else { return }
        if copy { UIPasteboard.general.url = url }
        else if let sheet = screenSheet, let live {
            sheet.dismiss(animated: true) { [weak self] in
                guard let self, self.live === live else { return }
                self.command("openPage", path: path)
            }
        } else { command("openPage", path: path) }
    }

    private func screenView(_ entry: Screen.Entry, live: LiveStore, run: String? = nil, address: String? = nil) -> ScreenView {
        if nativePath == nil { live.dashboardConnection(rail?.connected == true) }
        let close: () -> Void = { [weak self] in
            guard let self, self.live === live else { return }
            if self.nativePath != nil {
                if live.connection == .signedOut { Task { await self.endSession() } }
                else { self.back() }
            } else if let run {
                guard self.rail?.detail?.id == run else { return }
                self.fullRun = run
                self.removeDetail()
            } else { self.screenSheet?.dismiss(animated: true) }
        }
        return ScreenView(title: entry.text, load: { [weak self] input in
            do {
                var values = run.map { ["id": $0] } ?? input
                if entry.route == "/controls", self?.dashboardEntries.contains(where: { $0.route == entry.route }) == true {
                    values["appearance"] = self?.rail?.appearance ?? self?.defaults.string(forKey: FactoryScene.appearanceKey)
                    values["palette"] = self?.rail?.palette ?? self?.defaults.string(forKey: "factoryPalette")
                }
                if entry.route == "/cleanup" {
                    let states = self?.nativePath == nil ? self?.rail?.cleanupStates :
                        Array(repeating: "queued", count: live.queuedCleanup) + live.cleanups.map { $0.state.rawValue }
                    values["operations"] = states?.suffix(100).joined(separator: ",")
                }
                let page = try await live.screen(entry, input: values)
                if let run, page.layout != "detail" || (page.state != "error" && page.head?.id != run) { throw LiveError.missing }
                return page
            } catch LiveError.revoked {
                if let self, self.live === live, !Task.isCancelled { await self.endSession() }
                throw LiveError.revoked
            } catch {
                guard !Task.isCancelled else { throw CancellationError() }
                guard let failure = error as? LiveError, failure == .missing || failure == .invalid else { throw error }
                if let self, self.live === live, let path = self.nativePath {
                    self.rollback(path)
                    throw CancellationError()
                }
                if run == nil, let self, self.live === live, let rail = self.rail,
                   let nav = self.selectedViewController as? UINavigationController {
                    if entry.route == "/runs" { self.listEntry = nil }
                    else if entry.route == "/cleanup" { self.storageEntry = nil }
                    else if entry.route == "/queue" { self.queueEntry = nil }
                    else if entry.route == "/controls" { self.controlsEntry = nil }
                    else if self.dashboardEntries.contains(where: { $0.route == entry.route }) {
                        self.dashboardEntries.removeAll { $0.route == entry.route }
                    } else { self.screenEntry = nil }
                    self.updateToolbar(rail, in: nav)
                }
                throw LiveError.missing
            }
        }, follow: { [weak self] path, copy in
            guard let self, self.live === live else { return }
            self.follow(path, copy: copy)
        }, close: close, inline: run != nil, address: address, live: live, saved: savedViews[entry.route] ?? Screen.ListState(), save: { [weak self] state, apply in
            guard let self, self.live === live, let query = state.address else { return }
            self.savedViews[entry.route] = state
            if self.nativePath != nil || entry.route != "/queue" { self.savedViews[entry.route]?.finish() }
            if self.nativePath != nil {
                if apply, self.nativePath?.split(separator: "?").first.map(String.init) == entry.route, self.nativePath?.contains("ticket=") != true {
                    let path = entry.route + (query.isEmpty ? "" : "?" + query)
                    self.nativePath = path
                    self.rememberPage(self.dashboard.localPage(path))
                }
                return
            }
            if apply, entry.route != "/runs" || (self.web.url?.path == "/runs" && (self.web.url?.query ?? "") != query) {
                self.command("applyList", path: query)
            }
        }, browser: { [weak self] path in
            guard let self, self.live === live, let url = self.dashboard.localPage(path) ?? Screen.webURL(path) else { return }
            UIApplication.shared.open(url)
        }, session: { [weak self] id in
            guard let self, self.live === live else { return }
            self.openThread(id, job: true, live: live)
        }, cleanupAction: { [weak self] review in
            guard let self, self.live === live, live.canWrite, entry.route == "/cleanup" else { throw LiveError.readOnly }
            if self.nativePath != nil { return try await live.submitCleanup(review) }
            guard self.rail?.storage == true, self.isFactory(self.web.url) else { throw LiveError.readOnly }
            let items = try JSONSerialization.jsonObject(with: JSONEncoder().encode(review.targets))
            let accepted = try await self.web.callAsyncJavaScript("return window.factoryRail.submitCleanup(items)",
                arguments: ["items": items], in: nil, contentWorld: .page)
            guard accepted as? Bool == true else { throw LiveError.unavailable }
        }, storageCommand: { [weak self] intent in
            guard let self, self.live === live, entry.route == "/cleanup" else { return }
            if self.nativePath != nil {
                if intent == "stopQueue" { live.stopCleanup() }
                if intent == "dismissCleanup" { try? live.dismissCleanups() }
            } else { self.command("storageCommand", path: intent) }
        }, thread: { [weak self] id in
            guard let self, self.live === live else { return }
            self.openThread(id, job: false, live: live)
        }, ticketAction: { [weak self] action in
            guard let self, self.live === live, let run, self.nativePath != nil || self.rail?.detail?.id == run,
                  let subject = action.subjectId else { return }
            if ["composeTicket", "investigateTicket"].contains(action.intent) {
                guard subject == run, let start = self.starts.first(where: { $0.route == "/start" }),
                      self.presentedViewController == nil else { return }
                if self.nativePath != nil {
                    self.showNative("/start?ticket=" + run, initial: action.intent == "investigateTicket" ? ["investigate": run] : [:])
                } else { self.openStart(start, live: live, prefill: run, panelAction: action.intent) }
            } else if let path = self.nativePath {
                self.perform(live) {
                    try await live.ticketAction(action)
                    if self.nativePath == path { self.showNative(path, replacing: true) }
                }
            } else {
                let payload = ["key": run, "intent": action.intent, "subject": subject, "plans": action.values?["plans"] ?? ""]
                self.web.callAsyncJavaScript("return await window.factoryRail.ticketAction(payload)", arguments: ["payload": payload],
                                             in: nil, in: .page, completionHandler: nil)
            }
        }, copyLinks: { [weak self] paths in
            guard let self, self.live === live else { return }
            UIPasteboard.general.urls = paths.compactMap(self.dashboard.localPage)
        })
    }

    private func perform(_ live: LiveStore, action: @escaping @MainActor () async throws -> Void) {
        Task { [weak self] in
            guard let self, self.live === live else { return }
            do { try await action() }
            catch {
                guard self.live === live else { return }
                if error as? LiveError == .revoked { await self.endSession(); return }
                let alert = UIAlertController(title: "Action unavailable", message: "Refresh and check the current state.", preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "OK", style: .default))
                self.present(alert, animated: true)
            }
        }
    }

    private func openThread(_ id: String, job: Bool, live: LiveStore) {
        guard nativePath != nil else { command(job ? "openSession" : "openThread", path: id); return }
        perform(live) {
            let url = try await live.sessionLink(id, job: job)
            if self.live === live { _ = await UIApplication.shared.open(url) }
        }
    }

    private func applyAccent() {
        func color(_ hex: String?) -> UIColor? {
            guard let hex, hex.first == "#", hex.count == 7, let rgb = UInt32(hex.dropFirst(), radix: 16) else { return nil }
            return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255, alpha: 1)
        }
        let palette = accents[defaults.string(forKey: "factoryPalette") ?? "factory"]
        guard let light = color(palette?["light"]), let dark = color(palette?["dark"]) else {
            view.tintColor = nil
            return
        }
        view.tintColor = UIColor { $0.userInterfaceStyle == .dark ? dark : light }
    }

    private func configureDashboard(_ screen: inout ScreenView, entry: Screen.Entry, live: LiveStore) {
        screen.dashboardRoute = entry.route
        screen.reviewStart = { [weak self] values in
            guard let self, self.live === live else { return }
            if self.nativePath != nil {
                self.showNative(values["plan"] == nil ? "/start/new" : "/queue", initial: values)
                return
            }
            self.screenSheet?.dismiss(animated: true) { [weak self] in
                guard let self, self.live === live else { return }
                if values["plan"] != nil, let queue = self.queueEntry {
                    self.openScreen(queue, initial: values)
                } else if let start = self.starts.first(where: { $0.route == "/start/new" }) {
                    self.openStart(start, live: live, prefill: nil, panelAction: "review", initial: values)
                } else { self.command("openPage", path: "/start/new") }
            }
        }
        screen.badges = { [weak self] counts in
            guard let self, self.live === live else { return }
            if self.nativePath != nil {
                if let counts { live.updateCounts(counts) }
                return
            }
            guard let rail = self.rail else { return }
            self.nativeBadges = counts
            self.updateBadges(rail)
        }
        screen.account = { [weak self] key, value in
            guard let self, self.live === live, entry.route == "/controls" else { return }
            if self.nativePath != nil {
                if key == "appearance" {
                    self.defaults.set(value, forKey: FactoryScene.appearanceKey)
                    self.view.window?.overrideUserInterfaceStyle = FactoryScene.style(for: value)
                } else if key == "palette" {
                    self.defaults.set(value, forKey: "factoryPalette")
                    self.applyAccent()
                }
                else if key == "signOut" {
                    self.perform(live) {
                        try await live.signOut()
                        if self.live === live { await self.endSession() }
                    }
                }
                return
            }
            guard self.isFactory(self.web.url) else { return }
            self.web.callAsyncJavaScript("return await window.factoryRail.account(key, value)",
                arguments: ["key": key, "value": value], in: nil, in: .page, completionHandler: nil)
        }
    }

    private func openScreen(_ entry: Screen.Entry, initial: [String: String] = [:]) {
        guard presentedViewController == nil, unavailableView == nil, rail?.signedIn == true,
              isFactory(web.url), let live else { return }
        let address = ["/runs", "/cleanup", "/queue", "/sources"].contains(entry.route) ? web.url.flatMap(dashboard.returnPath) : nil
        var screen = screenView(entry, live: live, address: address)
        screen.initialStart = initial
        if dashboardEntries.contains(where: { $0.route == entry.route }) {
            configureDashboard(&screen, entry: entry, live: live)
        }
        let sheet: UIViewController = entry.route == "/queue" || screen.dashboardRoute != nil
            ? UIHostingController(rootView: StartScreen(live: live, screen: screen, queue: entry.route == "/queue"))
            : UIHostingController(rootView: screen)
        screenSheet = sheet
        present(sheet, animated: true)
    }

    private func iconItem(_ name: String, symbol: String?, invoke: @escaping () -> Void) -> UIBarButtonItem {
        let item = UIBarButtonItem(image: UIImage(systemName: ScreenView.symbol(symbol)),
                                   primaryAction: UIAction(title: name) { _ in invoke() })
        item.accessibilityLabel = name
        return item
    }

    private func toolbarItem(_ action: Destination) -> UIBarButtonItem {
        let item = iconItem(action.name, symbol: action.symbol) { [weak self] in
            if action.nativeFilters == true {
                self?.openFilters(action.path)
            } else {
                self?.command("openAction", path: action.path)
            }
        }
        if let value = action.value {
            item.image = nil
            item.title = value
        }
        item.isEnabled = action.disabled != true
        if let count = action.badge, count > 0 { item.badge = .count(count) }
        return item
    }

    private func readFilters(_ path: String, draft: [String: Any]) async throws -> FilterForm {
        guard isFactory(web?.url), unavailableView == nil,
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
            let sheet = UIHostingController(rootView: FilterSheet(form: form) { [weak self] _, values, text, apply in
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
        guard isFactory(web?.url) else { return }
        web.callAsyncJavaScript("window.factoryRail[action](path)", arguments: ["action": name, "path": path], in: nil, in: .page, completionHandler: nil)
    }

    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        guard let rail, rail.tabs.indices.contains(selectedIndex) else { return }
        attach(rail)
        command("navigate", path: rail.tabs[selectedIndex].path)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let source = message.frameInfo.securityOrigin
        guard message.webView === web, loginScreen == nil, message.frameInfo.isMainFrame, source.protocol == origin.scheme, source.host == origin.host,
              source.port == (origin.port ?? 0) || (origin.port == nil && source.port == 443),
              let data = try? JSONSerialization.data(withJSONObject: message.body),
              let next = try? JSONDecoder().decode(RailState.self, from: data) else { return }
        if defaults.string(forKey: FactoryScene.appearanceKey) != next.appearance {
            defaults.set(next.appearance, forKey: FactoryScene.appearanceKey)
        }
        view.window?.overrideUserInterfaceStyle = FactoryScene.style(for: next.appearance)
        if let filterSheet, !next.signedIn || next.actions?.contains(where: { $0.path == filterPath && $0.nativeFilters == true }) != true {
            filterSheet.dismiss(animated: true)
        }
        if !next.signedIn || rail?.detail?.id != next.detail?.id || rail?.start != next.start || rail?.prefill != next.prefill { startSheet?.dismiss(animated: false) }
        if !next.signedIn || next.tab != rail?.tab || next.storage != rail?.storage { screenSheet?.dismiss(animated: false) }
        if next.signedOut == true { clearLiveState() }
        if next.signedOut == true, nativeMode != nil {
            guard signInTask == nil else { return }
            signInTask = Task { @MainActor in
                defer { signInTask = nil }
                await endSession()
            }
            return
        }
        guard next.signedIn, !next.tabs.isEmpty else {
            if rail != nil || (selectedViewController as? UINavigationController)?.isNavigationBarHidden == false { showLogin() }
            return
        }
        guard rail != next else { return }
        live?.dashboardConnection(next.connected == true)
        if rail?.connected != next.connected { detailHost?.rootView.revision += 1 }
        if rail?.listRevision != next.listRevision || rail?.connected != next.connected,
           let host = screenSheet as? UIHostingController<ScreenView>,
           host.rootView.address != nil {
            host.rootView.revision += 1
        }
        if let live, screenSheet is UIHostingController<SettingsView>,
           rail?.settingsRevision != next.settingsRevision || rail?.connected != next.connected {
            Task { await live.settings.perform(.status) }
        }
        if rail == nil { live?.reconcile() }
        if live != nil, starts.contains(where: { $0.route == "/start/new" }) {
            command("enableStart", path: "/start/new")
        }
        if let count = next.tabs.first(where: { $0.path == "/runs" })?.badge {
            live?.rememberWaiting(count)
        }
        if rail?.tabs != next.tabs {
            // A changed count updates its tab in place. Rebuilding the tabs would move the web view.
            if rail?.tabs.elementsEqual(next.tabs, by: { $0.isSameTab(as: $1) }) != true {
                setViewControllers(next.tabs.map { page($0) }, animated: false)
                setTabBarHidden(false, animated: false)
            }
            updateBadges(next)
        }
        let index = next.tabs.firstIndex { $0.path == next.tab } ?? 0
        if selectedIndex != index { selectedIndex = index }
        attach(next)
        if let entry = starts.first(where: { $0.route == next.start }), startSheet == nil,
           presentedViewController == nil, let live, isFactory(web.url), web.url?.path == entry.route {
            openStart(entry, live: live, prefill: next.prefill)
        }
    }

    private func updateBadges(_ state: RailState) {
        for (tab, controller) in zip(state.tabs, viewControllers ?? []) {
            let count = nativeBadges?[tab.path] ?? tab.badge ?? 0
            let badge = count > 0 ? String(count) : nil
            if controller.tabBarItem.badgeValue != badge { controller.tabBarItem.badgeValue = badge }
        }
    }

    private func openStart(_ entry: Screen.Entry, live: LiveStore, prefill: String?, panelAction: String? = nil,
                           initial: [String: String] = [:]) {
        let screen = ScreenView(title: entry.text, load: { [weak self] input in
            do { return try await live.screen(entry, input: input) }
            catch LiveError.revoked {
                if let self, self.live === live, !Task.isCancelled { await self.endSession() }
                throw LiveError.revoked
            } catch LiveError.missing {
                // Keep the dashboard at this exact address on server rollback.
                if let self, self.live === live, !Task.isCancelled {
                    self.starts.removeAll { $0.route == entry.route }
                    if entry.route == "/start/new" { self.command("enableStart") }
                    self.startSheet?.dismiss(animated: true)
                }
                throw CancellationError()
            }
        }, follow: { _, _ in }, close: { [weak self] in
            if panelAction == nil { self?.command("back") }
            else { self?.startSheet?.dismiss(animated: true) }
        }, start: live, initialStart: initial, link: entry.route == "/start" ? prefill ?? "" : nil, investigate: panelAction == "investigateTicket")
        let sheet = UIHostingController(rootView: StartScreen(live: live, screen: screen))
        sheet.isModalInPresentation = true
        startSheet = sheet
        present(sheet, animated: true)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if action.targetFrame?.isMainFrame == false { decisionHandler(.allow); return }
        if isFactory(url), url.path == "/auth/login", action.targetFrame?.isMainFrame == true {
            decisionHandler(.cancel)
            if nativeMode == nil { startSignIn("") }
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

    private func startSignIn(_ input: String) {
        guard signInTask == nil, view.window != nil else { return }
        signInTask = Task { @MainActor in
            defer { signInTask = nil }
            await authenticate(input)
        }
    }

    private func authenticate(_ input: String) async {
        let pairing = nativeMode == "pairing"
        if loginScreen != nil { showSignIn(busy: true) }
        do {
            let destination = dashboard.resolve(launchURL ?? (nativeMode == nil ? web?.url : nil))
            let cookie: HTTPCookie
            if pairing {
                cookie = try await transport.pair(input)
            } else {
                if nativeMode == nil {
                    guard try await transport.status([]).nativeHandoff == true else { throw SessionError.updateRequired }
                }
                let login = try Handoff(dashboard: dashboard, returnTo: dashboard.returnPath(destination) ?? "/")
                let callback = try await systemSignIn(login.start)
                try Task.checkCancellation()
                cookie = try await transport.redeem(login, callback: callback)
            }
            try Task.checkCancellation()
            await dataStore.httpCookieStore.setCookie(cookie)
            try Task.checkCancellation()
            live = try? LiveStore(dashboard: dashboard, cookie: cookie, directory: liveDirectory)
            defaults.removeObject(forKey: manualKey)
            if loginScreen != nil {
                loginScreen = nil
            }
            loadPage(dashboard.resolve(launchURL ?? destination))
            launchURL = nil
        } catch {
            guard !Task.isCancelled else { return }
            let cancelled = (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
            let message: String
            switch error {
            case SessionError.updateRequired: message = "This Forge server needs an update to support iPhone sign-in."
            case SessionError.rejected, SignInError.denied:
                message = pairing ? "Invalid or expired code. Create another on your Mac." : "Access denied or expired. Sign in again."
            case SignInError.presentation: message = "iOS couldn’t open the sign-in sheet. Try again."
            default: message = "Couldn’t reach Forge. Check your connection and try again."
            }
            if loginScreen != nil {
                showSignIn(message: cancelled ? nil : message)
            } else if !cancelled {
                let alert = UIAlertController(title: "Couldn’t sign in", message: message, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "OK", style: .default))
                present(alert, animated: true)
            }
        }
    }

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
            let session = ASWebAuthenticationSession(url: url, callback: .customScheme(Handoff.scheme)) { result, error in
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

    private enum SignInError: Error { case denied, presentation }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        // Even a reload at the same address installs a new bridge and a new history.
        if detailHost != nil || fullRun != nil { showLogin() }
        fullRun = nil
    }

    private func loadPage(_ url: URL) {
        if !nativeTabs.isEmpty, live != nil, let path = dashboard.returnPath(url) {
            unavailableView?.removeFromSuperview()
            unavailableView = nil
            retryURL = nil
            showNative(path)
            return
        }
        if web?.superview == nil || rail == nil { showLogin() }
        web.load(URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 15))
    }

    // Replaces any attempt still loading: a load started on a route that has gone can hang until it times out.
    func retryUnavailable() {
        guard let url = retryURL, let unavailableView else { return }
        web?.stopLoading()
        unavailableView.configuration = unavailableScreen(retrying: true)
        if checking { checkSession() } else { loadPage(url) }
    }

    // Retry stays available while retrying, so an attempt that hangs can be replaced.
    private func unavailableScreen(retrying: Bool = false, message: String? = nil) -> UIContentUnavailableConfiguration {
        var config = retrying ? UIContentUnavailableConfiguration.loading() : .empty()
        if !retrying { config.image = UIImage(systemName: "network.slash") }
        config.text = retrying ? "Reconnecting" : "Forge is unreachable"
        config.secondaryText = live?.lastKnownStatus ?? message ?? "Connect to your home network or Tailscale, then retry."
        config.button.title = "Retry connection"
        config.button.image = UIImage(systemName: "arrow.clockwise")
        config.buttonProperties.primaryAction = UIAction(title: "Retry connection") { [weak self] _ in self?.retryUnavailable() }
        return config
    }

    private func unavailable(_ url: URL?, message: String? = nil) {
        filterSheet?.dismiss(animated: true)
        screenSheet?.dismiss(animated: true)
        // Retry only a page GET. Action requests and sign-in callbacks belong to their original attempts.
        retryURL = dashboard.resolve(url)
        let config = unavailableScreen(message: message)
        if let unavailableView { unavailableView.configuration = config; return }
        let screen = UIContentUnavailableView(configuration: config)
        screen.accessibilityViewIsModal = true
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
           (500...599).contains(http.statusCode) || (http.statusCode == 404 && Dashboard.isPagePath(http.url?.path ?? "")) {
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
