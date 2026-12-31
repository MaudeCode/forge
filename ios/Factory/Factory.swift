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
        case nil, "system": .unspecified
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

// With the tabs along the bottom, the navigation bar is the page's only
// header. Section controls stay in their own pane.
@Observable final class ToolbarPosture {
    var above = false
    var ticketRevision = 0
    var settingsPath: String?
    var openingSession: String?
}

extension EnvironmentValues {
    @Entry var toolbarPosture: ToolbarPosture? = nil
}

// Commands belong to the page, including when another tab or a pushed detail
// is in front of it. UIKit owns both bars and the interactive pop gesture.
private final class DashboardHost: UIHostingController<AnyView> {
    var address = ""
    var chrome = ToolbarPosture()
    var localDetail = false
    var inspectorPaths = [String]()

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        // Each tab retains its host. Release focus before UIKit detaches it.
        view.endEditing(true)
    }

    func showHeader(above: Bool) {
        if chrome.above != above { chrome.above = above }
        let heading = above ? primary?.heading : nil
        if navigationItem.title != heading { navigationItem.title = heading }
    }
    // During an animated pop both generations of the inspector can still be
    // children. Removing the outgoing bridge must reveal the previous owner.
    private var primary: PageToolbar.Bridge? {
        children.lazy.compactMap { $0 as? PageToolbar.Bridge }.last { $0.installed && !$0.companion }
    }

    // Publish after the SwiftUI update. Installing observable UIKit items
    // synchronously here can feed layout changes back into the same update.
    private var toolbarPending = false
    func scheduleToolbar() {
        guard !toolbarPending else { return }
        toolbarPending = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            toolbarPending = false
            (tabBarController as? FactoryController)?.updateNativeToolbar(self)
        }
    }

    func scrollToTop() {
        // A hosting controller can have a header before its List. Prefer
        // UIKit's nominated scroll view, then find the visible vertical list.
        func list(in view: UIView) -> UIScrollView? {
            guard !view.isHidden else { return nil }
            if let scroll = view as? UIScrollView, scroll.contentSize.height > scroll.bounds.height { return scroll }
            for child in view.subviews {
                if let scroll = list(in: child) { return scroll }
            }
            return nil
        }
        guard let scroll = contentScrollView(for: .top) ?? list(in: view) else { return }
        scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: -scroll.adjustedContentInset.top),
                                animated: !UIAccessibility.isReduceMotionEnabled)
    }

    var commands: [UIBarButtonItem] {
        primary?.items ?? []
    }
}

// Keep SwiftUI actions in the editor that owns their bindings. Publish them to
// the enclosing navigation controller, never to a global "current" window.
struct PageToolbar: UIViewControllerRepresentable {
    let items: [UIBarButtonItem]
    var companion = false
    var heading: String?

    final class Bridge: UIViewController {
        var items = [UIBarButtonItem]()
        var companion = false
        var heading: String?
        var installed = false
        override func willMove(toParent parent: UIViewController?) {
            if parent == nil { uninstall() }
            super.willMove(toParent: parent)
        }

        override func didMove(toParent parent: UIViewController?) {
            super.didMove(toParent: parent)
            install()
        }

        func install() {
            guard let page = parent as? DashboardHost else { return }
            installed = true
            page.scheduleToolbar()
        }

        func uninstall() {
            installed = false
            (parent as? DashboardHost)?.scheduleToolbar()
        }
    }

    func makeUIViewController(context: Context) -> Bridge { Bridge() }
    func updateUIViewController(_ controller: Bridge, context: Context) {
        controller.companion = companion
        controller.items = items
        controller.heading = heading
        controller.install()
    }
    static func dismantleUIViewController(_ controller: Bridge, coordinator: ()) {
        controller.uninstall()
    }

    // Pack after joining both panes. Keep menu buttons directly accessible
    // and leave the original commands intact for hardware shortcuts.
    static func visibleItems(_ items: [UIBarButtonItem], limit: Int) -> [UIBarButtonItem] {
        guard items.count > limit else { return items }
        let menus = items.filter { $0.menu != nil }
        var actions = items.filter { $0.menu == nil }
        if let filter = actions.firstIndex(where: { ($0 as? Item)?.shortcut?.input == "f" }) {
            actions.insert(actions.remove(at: filter), at: 0)
        }
        let direct = max(0, limit - 1 - menus.count)
        let overflow = actions.dropFirst(direct).compactMap { item -> UIAction? in
            guard let action = item.primaryAction else { return nil }
            if !item.isEnabled { action.attributes.insert(.disabled) }
            return action
        }
        // Stop and remove commands sit in their own group at the end of the
        // same menu, away from the commands beside them.
        let risky = overflow.filter { $0.attributes.contains(.destructive) }
        var children: [UIMenuElement] = overflow.filter { !$0.attributes.contains(.destructive) }
        if !risky.isEmpty { children.append(UIMenu(options: .displayInline, children: risky)) }
        let menu = Item(image: UIImage(systemName: "ellipsis.circle"), menu: UIMenu(children: children))
        menu.symbol = "ellipsis.circle"
        menu.title = "More actions"
        menu.accessibilityLabel = "More actions"
        let visible = actions.prefix(direct)
        return items.filter { $0.menu != nil || visible.contains($0) } + [menu]
    }

    // Keep key equivalents with their live actions when UIKit moves the buttons
    // between bars. Titles come from the server and are not shortcut identifiers.
    final class Item: UIBarButtonItem {
        var shortcut: (input: String, invoke: () -> Void)?
        var symbol: String?
        // The actions write through a binding that outlives a render. Keep
        // the menu on live ticks, but refresh UIKit's visible checks on edits.
        var keepsMenu = false

        // UIKit can host the rail outside the navigation controller's window.
        // Identify the actual presented menu, even when accessibility is off.
        private weak var presentedMenu: UIContextMenuInteraction?
        private var imageUpdate: Task<Void, Never>?

        func updateSymbol(from item: Item, in window: UIWindow?) {
            guard symbol != item.symbol else { return }
            symbol = item.symbol
            imageUpdate?.cancel()
            let next = item.image
            guard let id = menu?.identifier, let scene = window?.windowScene else {
                image = next
                return
            }
            // The action and the menu replacement share an update. Allow
            // UIKit to finish it before checking for the presentation.
            imageUpdate = Task { [weak self, weak scene] in
                await Task.yield()
                while !Task.isCancelled {
                    guard let self, let scene else { return }
                    if !isPresented(id, in: scene) {
                        image = next
                        return
                    }
                    do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
                }
            }
        }

        private func isPresented(_ id: UIMenu.Identifier, in scene: UIWindowScene) -> Bool {
            func contains(_ menu: UIMenu) -> Bool {
                menu.identifier == id || menu.children.contains { child in
                    guard let group = child as? UIMenu else { return false }
                    return contains(group)
                }
            }
            func matches(_ interaction: UIContextMenuInteraction) -> Bool {
                var found = false
                interaction.updateVisibleMenu { menu in
                    if contains(menu) { found = true }
                    return menu
                }
                return found
            }
            if let presentedMenu, matches(presentedMenu) { return true }
            presentedMenu = nil
            func find(in view: UIView) -> UIContextMenuInteraction? {
                for case let interaction as UIContextMenuInteraction in view.interactions where matches(interaction) {
                    return interaction
                }
                for child in view.subviews {
                    if let interaction = find(in: child) { return interaction }
                }
                return nil
            }
            for window in scene.windows where !window.isHidden {
                if let interaction = find(in: window) {
                    presentedMenu = interaction
                    return true
                }
            }
            return false
        }
    }

    // Reuse the installed buttons when a refresh changes only what they do,
    // count or check. Replacing a button closes the menu it has open.
    static func adopt(_ fresh: [UIBarButtonItem], onto shown: [UIBarButtonItem], in window: UIWindow?) -> Bool {
        guard fresh.count == shown.count else { return false }
        let pairs = Array(zip(shown, fresh))
        let same = pairs.allSatisfy { pair in
            guard let old = pair.0 as? Item, let new = pair.1 as? Item else { return pair.0 === pair.1 }
            // Start options stays anchored to the same button as its provider changes.
            return old.accessibilityLabel == new.accessibilityLabel && (old.keepsMenu || old.symbol == new.symbol) && old.title == new.title
                && (old.menu == nil) == (new.menu == nil) && old.keepsMenu == new.keepsMenu
        }
        guard same else { return false }
        for pair in pairs where pair.0 !== pair.1 {
            guard let old = pair.0 as? Item, let new = pair.1 as? Item else { continue }
            old.shortcut = new.shortcut
            old.accessibilityValue = new.accessibilityValue
            if old.isEnabled != new.isEnabled { old.isEnabled = new.isEnabled }
            old.badge = new.badge
            if let menu = new.menu {
                old.updateSymbol(from: new, in: window)
                if !old.keepsMenu || old.menu.map(shape) != shape(menu) { old.menu = menu }
            } else {
                let image = new.image, title = new.title
                old.primaryAction = new.primaryAction
                old.image = image
                old.title = title
            }
        }
        return true
    }

    private static func shape(_ menu: UIMenu) -> [String] {
        var result = [menu.identifier.rawValue, menu.title]
        for child in menu.children {
            if let group = child as? UIMenu { result += ["("] + shape(group) + [")"] }
            else if let action = child as? UIAction {
                result += [action.identifier.rawValue, action.title, String(action.attributes.rawValue), String(action.state.rawValue)]
            }
        }
        return result
    }

    static func button(_ label: String, _ symbol: String?, key: String? = nil, enabled: Bool = true,
                       destructive: Bool = false, action: @escaping () -> Void) -> UIBarButtonItem {
        let command = UIAction(title: label, image: UIImage(systemName: ScreenView.symbol(symbol)),
                               attributes: destructive ? .destructive : []) { _ in action() }
        let item = Item(primaryAction: command)
        item.symbol = symbol
        item.accessibilityLabel = label
        item.isEnabled = enabled
        if let key { item.shortcut = (key, action) }
        return item
    }
}

struct ConnectionToast: View {
    var retrying = false
    let retry: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            if retrying {
                ProgressView().controlSize(.small).accessibilityHidden(true)
            } else {
                Image(systemName: "wifi.slash").foregroundStyle(.orange).accessibilityHidden(true)
            }
            Text(retrying ? "Reconnecting" : "Can’t connect to Forge").font(.subheadline.weight(.medium))
                .accessibilityAddTraits(.updatesFrequently)
            Button { retry() } label: {
                Image(systemName: "arrow.clockwise")
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Retry connection")
            .help("Retry connection")
        }
        .padding(.leading, 16).padding(.trailing, 2)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
        .shadow(color: .black.opacity(0.16), radius: 8, y: 2)
        .padding(12)
    }
}

private struct DashboardContent<Content: View>: View {
    @ObservedObject var live: LiveStore
    let badgeEntry: Screen.Entry?
    let badgeOptions: [String: String]
    let settings: Bool
    let sessionExpired: () -> Void
    let countsChanged: ([String: Int]) -> Void
    let openRun: (String) -> Void
    let content: Content
    @State private var badgeFields: [String]?
    @State private var lastBadgeInputs = LiveStamp()

    var body: some View {
        content
            .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
            .overlay(alignment: .top) {
                if let id = live.submittedStart, let request = live.operations[id] {
                    HStack {
                        if let path = request.jobID.flatMap(Screen.Link.runPath) {
                            Button("Open run", systemImage: "play.circle") { live.submittedStart = nil; openRun(path) }
                        } else {
                            Text(request.reason ?? (request.dismissible ? "Request processed" : "Starting " + request.subjectID))
                                .font(.subheadline.weight(.medium)).lineLimit(3)
                        }
                        Button("Dismiss", systemImage: "xmark") { live.submittedStart = nil }
                            .labelStyle(.iconOnly).frame(width: 44, height: 44)
                    }
                    .padding(.leading, 14).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
                    .padding(8).task(id: request.state) {
                        guard request.dismissible else { return }
                        do { try await Task.sleep(for: .seconds(8)) } catch { return }
                        if live.submittedStart == id { live.submittedStart = nil }
                    }
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if live.connection == .offline {
                    ConnectionToast { live.foreground() }
                }
            }
            .onChange(of: live.connection, initial: true) { _, connection in
                if connection == .signedOut { sessionExpired() }
            }
            .onChange(of: live.tabCounts, initial: true) { _, counts in countsChanged(counts) }
        .task(id: badgeInputs) {
            guard let badgeEntry, !badgeInputs.isEmpty, badgeInputs != lastBadgeInputs else { return }
            let snapshot = live.state, input = live.requestInput(overview: true)
            do {
                let page = try await live.badgeScreen(badgeEntry, input: input.merging(badgeOptions) { _, value in value })
                guard let counts = page.badges else { return }
                badgeFields = page.invalidateOn
                lastBadgeInputs = snapshot.stamp(for: page.invalidateOn, input: input)
                live.updateCounts(counts)
            } catch LiveError.revoked {
                if !Task.isCancelled { live.logout() }
            } catch { /* Keep the last counts until the next live change. */ }
        }
    }

    // Now and Controls already return counts with their rows. Elsewhere the
    // rail reads the same projection when its live inputs change.
    private var badgeInputs: LiveStamp {
        guard badgeEntry != nil, live.canWrite else { return LiveStamp() }
        let input = live.requestInput(overview: true)
        return live.state.stamp(for: badgeFields, input: input)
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

final class FactoryController: UITabBarController, UITabBarControllerDelegate, UINavigationControllerDelegate, UIContextMenuInteractionDelegate, WKNavigationDelegate, WKScriptMessageHandler, ASWebAuthenticationPresentationContextProviding {
    private let host = Bundle.main.object(forInfoDictionaryKey: "FactoryHost") as! String
    private lazy var transport = SessionTransport(dashboard: dashboard)
    private var live: LiveStore?
    private var starts = [Screen.Entry]()
    private weak var startSheet: UIViewController?
    private var accents = [String: [String: String]]()
    private var nativeTabs = [Screen.Entry]()
    private weak var pressedTab: UIView?
    private var nativePath: String?
    private var sourcePages = [String: DashboardHost]()
    private var catalogWarmup: Task<Void, Never>?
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
    private weak var launchIndicator: UIActivityIndicatorView?
    private var checking = true {
        didSet { if !checking { launchIndicator?.removeFromSuperview() } }
    }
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
    private var unavailableView: UIView? {
        didSet { if unavailableView == nil { retry?.cancel(); retryDelay = 1 } }
    }
    private var retryURL: URL?
    private var retry: Task<Void, Never>?
    private var retryDelay = 1
    private var retryingQuietly = false
    private let defaults: UserDefaults
    private let dataStore: WKWebsiteDataStore
    private let network: NWPathMonitor?
    private let wait: @MainActor (Duration) async throws -> Void

    init(defaults: UserDefaults, dataStore: WKWebsiteDataStore, network: NWPathMonitor?,
         liveDirectory: URL = URL.applicationSupportDirectory.appending(path: "Live"),
         wait: @escaping @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.defaults = defaults
        self.dataStore = dataStore
        self.network = network
        self.liveDirectory = liveDirectory
        self.wait = wait
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private var route: NWPath?

    private var launchURL: URL?

    private lazy var dashboard: Dashboard = {
        let types = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]]
        let schemes = types?.first?["CFBundleURLSchemes"] as? [String]
        return Dashboard(origin: origin, linkScheme: schemes?.first ?? "factory")
    }()

    private func isFactory(_ url: URL?) -> Bool { dashboard.isFactory(url) }

    func openLink(_ url: URL) {
        guard let destination = dashboard.destination(url) else { return }
        if checking || loginScreen != nil {
            launchURL = destination
            if checking && unavailableView != nil { retryUnavailable() }
        } else {
            if nativePath != nil, let sheet = presentedViewController {
                sheet.dismiss(animated: false) { [weak self] in self?.openLink(url) }
                return
            }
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
        mode = .tabBar
        tabBarMinimizeBehavior = .never
        // Duo can host the tabs in its floating toolbar, outside UITabBar.
        view.addInteraction(UIContextMenuInteraction(delegate: self))
        setTabBarHidden(true, animated: false)
        let indicator = UIActivityIndicatorView(style: .large)
        indicator.accessibilityLabel = "Connecting to Forge"
        indicator.center = view.center
        indicator.autoresizingMask = [.flexibleTopMargin, .flexibleBottomMargin, .flexibleLeftMargin, .flexibleRightMargin]
        view.addSubview(indicator)
        launchIndicator = indicator
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            if self?.checking == true && self?.unavailableView == nil { indicator.startAnimating() }
        }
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
                    nativeTabs = Screen.Entry.mobileTabs(status.tabs)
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
                // Only a confirmed session can display saved private rows.
                if status.signedIn == true, !nativeTabs.isEmpty {
                    await live?.restoreTabPreviews()
                    try Task.checkCancellation()
                }
                let destination = dashboard.resolve(launchURL, restoring: lastPage)
                if launchURL == nil, !nativeTabs.isEmpty, let path = dashboard.returnPath(destination),
                   let paths = live?.restoredStack(endingAt: path, dashboard: dashboard) {
                    restoreNavigation(paths)
                } else { loadPage(destination) }
                launchURL = nil
            } catch {
                guard !Task.isCancelled else { return }
                if case SessionError.rejected = error { clearLiveState() }
                unavailable(dashboard.resolve(launchURL, restoring: lastPage))
            }
        }
    }

    private func clearLiveState() {
        catalogWarmup?.cancel()
        catalogWarmup = nil
        nativeBadges = nil
        savedViews.removeAll()
        removeDetail()
        screenSheet?.dismiss(animated: false)
        startSheet?.dismiss(animated: false)
        sourcePages.removeAll()
        live?.logout()
        live = nil
    }

    private func endSession(automatic: Bool = false) async {
        // A settled 401 or completed logout ends this document. Its history, pending work and
        // local storage must not become the next account's starting state.
        clearLiveState()
        filterSheet?.dismiss(animated: false)
        nativePath = nil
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
        // Lists opened from Now are temporary drill-downs, not new defaults
        // for another tab.
        if nativePath != nil && (currentTab != "/" || !["/runs", "/queue"].contains(url.path)) {
            live?.rememberList(url, dashboard: dashboard)
        }
        var destination = url
        if nativePath != nil, !restoringNavigation, let nav = selectedViewController as? UINavigationController,
           let top = nav.topViewController as? DashboardHost, !top.localDetail,
           dashboard.returnPath(url) == top.address {
            let paths = nav.viewControllers.compactMap { $0 as? DashboardHost }.filter { !$0.localDetail }
                .flatMap { [$0.address] + $0.inspectorPaths }
            if let last = paths.last.flatMap(dashboard.localPage), dashboard.keepsPage(last) {
                destination = last
                live?.rememberStack(paths, dashboard: dashboard)
            }
        }
        if !restoringNavigation { defaults.set(destination.absoluteString, forKey: FactoryScene.lastPageKey) }
    }

    func resume() {
        if unavailableView != nil { retryUnavailable() }
        else if nativePath != nil, let live, live.connection != .live {
            live.foreground()
            prepareTabs(live)
        }
        else if rail?.signedIn == true {
            live?.dashboardConnection(rail?.connected == true)
            live?.reconcile()
        }
    }

    func suspend() {
        retry?.cancel()
        catalogWarmup?.cancel()
        live?.suspend()
    }

    func disconnect() {
        removeDetail()
        suspend()
        signInTask?.cancel()
        authentication?.cancel()
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "factoryRail")
        network?.cancel()
    }

    private func page(_ name: String? = nil, icon: String? = nil) -> UINavigationController {
        let content = UIViewController()
        content.view.backgroundColor = FactoryScene.canvas
        let navigation = UINavigationController(rootViewController: content)
        navigation.setNavigationBarHidden(true, animated: false)
        if let name {
            navigation.tabBarItem = UITabBarItem(title: name, image: UIImage(systemName: icon ?? "ellipsis.circle"), tag: 0)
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

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        // UIKit rebuilds the floating rail at the end of a display change.
        // Reapply the visible page even if intermediate geometry was identical.
        coordinator.animate(alongsideTransition: nil) { [weak self] _ in
            self?.layoutCommands(force: true)
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        layoutCommands(force: false)
    }

    private var verticalTabs: Bool {
        nativePath != nil && !nativeTabs.isEmpty && traitCollection.verticalBarEdge != .unspecified
    }

    private func layoutCommands(force: Bool) {
        // The Duo moves its tabs from the side to the bottom during rotation.
        // In that posture UIKit puts the navigation toolbar behind the tabs.
        guard !isTabBarHidden, let nav = selectedViewController as? UINavigationController else { return }
        let frame = tabBar.convert(tabBar.bounds, to: view)
        let bottom = !frame.isEmpty && frame.width > frame.height && frame.midY > view.bounds.midY && frame.intersects(view.bounds)
        if force || commandsAbove != bottom {
            commandsAbove = bottom
            if let page = nav.topViewController as? DashboardHost { updateNativeToolbar(page) }
            else if let rail { updateToolbar(rail, in: nav) }
        }
    }

    fileprivate func updateNativeToolbar(_ page: DashboardHost) {
        guard let nav = page.navigationController, nav.topViewController === page else { return }
        let items = page.commands
        let hasBack = (items.first as? PageToolbar.Item)?.symbol == "chevron.backward"
        let lead = hasBack ? 1 : 0
        // Leave room for the title on horizontal bars. In the rail the
        // Queue menu and ticket actions can stay directly accessible.
        let limit: Int
        if verticalTabs && URLComponents(string: page.address)?.path == "/queue" && nav.viewControllers.count == 1 {
            limit = 4
        } else if verticalTabs && items.contains(where: { $0.menu != nil }) { limit = 5 }
        else if verticalTabs && nav.viewControllers.count > 1 { limit = 4 }
        else { limit = 3 }
        let commands = Array(items.prefix(lead)) + PageToolbar.visibleItems(Array(items.dropFirst(lead)), limit: limit)
        place(commands, on: page, in: nav, back: nav.viewControllers.count > 1, adaptive: true)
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
        place(items, on: content, in: nav, back: rail.back, adaptive: hasControls)
    }

    private func place(_ items: [UIBarButtonItem], on content: UIViewController, in nav: UINavigationController,
                       back: Bool, adaptive: Bool) {
        // On Duo keep the page actions reachable. UIKit folds the tabs into
        // one expandable button when space in the vertical bar runs short.
        content.navigationItem.verticalBarCompressionBehavior = .prefersBarItems
        let page = content as? DashboardHost
        // A native page's navigation bar also carries its title, so it shows
        // there even with no commands.
        let above = adaptive && (commandsAbove || (page != nil && verticalTabs)) && (!items.isEmpty || page != nil)
        page?.showHeader(above: commandsAbove)
        // A root page's own Back leads the bar, where a pushed page has UIKit's.
        let first = items.first as? PageToolbar.Item
        let lead = page != nil && above && nav.viewControllers.count == 1 && first?.symbol == "chevron.backward" ? first : nil
        let left = page == nil ? nil : content.navigationItem.leftBarButtonItem
        let right = content.navigationItem.rightBarButtonItems ?? []
        let bottom = content.toolbarItems ?? []
        let settled = above ? bottom.isEmpty && (left != nil) == (lead != nil) : (!adaptive || right.isEmpty) && left == nil
        let installed = above ? [left].compactMap({ $0 }) + right.reversed() : bottom
        if !settled || !PageToolbar.adopt(items, onto: installed, in: nav.viewIfLoaded?.window) {
            for item in items { item.visibilityPriority = .high }
            // A bar item can belong to only one bar. Detach from the old one
            // before installing on the new one, including the return to the side.
            if above {
                content.setToolbarItems(nil, animated: false)
                if page != nil { content.navigationItem.leftBarButtonItem = lead }
                content.navigationItem.setRightBarButtonItems(Array(items.dropFirst(lead == nil ? 0 : 1).reversed()),
                    animated: !verticalTabs && content.viewIfLoaded?.window != nil && nav.transitionCoordinator == nil && !UIAccessibility.isReduceMotionEnabled)
            } else {
                if left != nil { content.navigationItem.leftBarButtonItem = nil }
                if adaptive { content.navigationItem.rightBarButtonItems = nil }
                content.setToolbarItems(items, animated: false)
            }
        }
        // Even setting the same visibility can synchronously lay out the Duo
        // tab bar and re-enter this bridge while a section menu is dismissing.
        let hideToolbar = above || items.isEmpty
        let hideNavigation = adaptive && !back && !above
        if nav.isToolbarHidden != hideToolbar { nav.setToolbarHidden(hideToolbar, animated: false) }
        if nav.isNavigationBarHidden != hideNavigation { nav.setNavigationBarHidden(hideNavigation, animated: false) }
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

    private func settingsView(_ live: LiveStore, address: String?, pushed: Bool = false, editorID: String? = nil) -> SettingsView {
        return SettingsView(draft: live.settings, tokens: live.tokens, live: live,
                    address: address, pushed: pushed, editorID: editorID,
                    pushEditor: nativePath == nil ? nil : { [weak self] path, id in
                        guard let self, self.live === live, self.nativePath != nil else { return }
                        self.showNative(path, drillDown: true, settingsEditor: id)
                    }, close: nativePath == nil ? nil : { [weak self] in self?.back() },
                    onTabChange: nativePath == nil ? nil : { [weak self] path in
                        guard let self, self.live === live, self.nativePath != nil else { return }
                        self.nativePath = path
                        ((self.selectedViewController as? UINavigationController)?.topViewController as? DashboardHost)?.address = path
                        self.rememberPage(self.dashboard.localPage(path))
                    }, browser: { [weak self] path in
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
    private var restoringNavigation = false
    private var restoringPanes = [String]()

    private func restoreNavigation(_ paths: [String]) {
        guard let root = paths.first else { return }
        restoringNavigation = true
        defer {
            restoringNavigation = false
            restoringPanes = []
            if let top = (selectedViewController as? UINavigationController)?.topViewController as? DashboardHost {
                restore(top)
            }
        }
        let descendants = Array(paths.dropFirst())
        if view.bounds.width >= 580 { restoringPanes = descendants }
        showNative(root)
        guard nativePath != nil else { return }
        for path in restoringPanes.isEmpty && view.bounds.width >= 580 ? [] : descendants {
            guard nativePath != nil else { break }
            showNative(path, drillDown: true)
        }
    }

    private func showNative(_ path: String, initial: [String: String] = [:], replacing: Bool = false,
                            fromListPane: Bool = false, drillDown: Bool = false, settingsEditor: String? = nil, prepared: Screen? = nil) {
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
        guard let entry, entry.valid else {
            if prepared == nil { rollback(path) }
            return
        }
        let first = nativePath == nil
        if first {
            setViewControllers(nativeTabs.map {
                let nav = page($0.text, icon: ScreenView.symbol($0.symbol))
                nav.delegate = self
                return nav
            }, animated: false)
            setTabBarHidden(false, animated: false)
        }
        // Drill-downs belong to the tab they came from. A cold link starts
        // on the destination's owning tab, with Back to its list.
        let owner = nativeTabs.firstIndex { $0.route == tab } ?? nativeTabs.firstIndex { $0.route == "/controls" } ?? 0
        let isDetail = subject != nil || (base == "/queue" && value("epic") != nil)
        let opensTab = !drillDown && !isDetail && nativeTabs[owner].route == base
        let index = first || opensTab ? owner : selectedIndex
        guard let nav = viewControllers?[index] as? UINavigationController else { return }
        if let prepared {
            // Pre-mount only an untouched root. Never change the active tab,
            // history, or a stack the user visited while its read was pending.
            guard opensTab, !first, entry.route == prepared.route, selectedIndex != index,
                  !(nav.topViewController is DashboardHost) else { return }
        } else if selectedIndex != index { selectedIndex = index }
        let previous = nav.topViewController as? DashboardHost
        let sibling = fromListPane && subject != nil && previous != nil
        // A link back to an open destination should unwind to the existing
        // page, keeping its draft, filters and scroll position intact.
        if !first && !replacing && !sibling && initial.isEmpty && settingsEditor == nil,
           let existing = nav.viewControllers.last(where: { controller in
               guard let host = controller as? DashboardHost, !host.localDetail else { return false }
               if host.address == path { return true }
               guard let ticket, base == "/queue", let old = URLComponents(string: host.address),
                     old.path == base else { return false }
               return old.queryItems?.first(where: { $0.name == "ticket" })?.value?.uppercased() == ticket
           }) as? DashboardHost {
            if existing === previous { restore(existing) }
            else { nav.popToViewController(existing, animated: !UIAccessibility.isReduceMotionEnabled) }
            return
        }
        if base == "/settings", settingsEditor == nil, initial.isEmpty,
           let settings = nav.viewControllers.compactMap({ $0 as? DashboardHost }).last(where: {
               !$0.localDetail && $0.address.hasPrefix("/settings")
           }) {
            settings.chrome.settingsPath = path
            settings.address = path
            nav.popToViewController(settings, animated: !UIAccessibility.isReduceMotionEnabled)
            restore(settings)
            return
        }
        let sourceRoot = opensTab && base == "/sources" && initial.isEmpty
        if sourceRoot, let retained = sourcePages[entry.route],
           retained.address == path || entry.route == "/settings" {
            retained.address = path
            if entry.route == "/settings" { retained.chrome.settingsPath = path }
            if previous !== retained { installRoot(retained, in: nav, transition: true) }
            restore(retained)
            return
        }
        let rootVisit = opensTab && initial.isEmpty
        let localDetail = settingsEditor != nil || initial["edit"] != nil || initial["expanded"] != nil
        let push = !rootVisit && !sibling && previous != nil && (previous?.address != path || localDetail) && !replacing
        if prepared == nil {
            nativePath = path
            currentTab = nativeTabs[index].route
        }
        func mounted<Content: View>(_ view: Content) -> DashboardHost {
            let badges = ["/", "/controls"].contains(entry.route) ? nil : dashboardEntries.first { $0.route == "/controls" }
            let options = badges.map { normalizedScreenInput($0, run: nil, input: [:]) } ?? [:]
            let content = DashboardContent(live: live, badgeEntry: badges, badgeOptions: options, settings: entry.route == "/settings", sessionExpired: { [weak self, weak live] in
                Task { @MainActor in
                    guard let self, let live, self.live === live else { return }
                    await self.endSession()
                }
            }, countsChanged: { [weak self] counts in
                guard let self, self.live === live, self.nativePath != nil else { return }
                self.updateBadges(self.nativeTabs.map { counts[$0.route] ?? 0 })
            }, openRun: { [weak self] path in self?.follow(path, copy: false) }, content: view)
            // Only the detail changes identity. Keep the same host and the
            // companion's scroll position, filters, and local selection.
            if sibling, let previous {
                previous.address = path
                previous.rootView = AnyView(content.environment(\.toolbarPosture, previous.chrome))
                return previous
            }
            let chrome = ToolbarPosture()
            chrome.above = commandsAbove
            let host = DashboardHost(rootView: AnyView(content.environment(\.toolbarPosture, chrome)))
            host.view.backgroundColor = FactoryScene.canvas
            host.chrome = chrome
            host.localDetail = localDetail
            host.address = path
            host.navigationItem.verticalBarCompressionBehavior = .prefersBarItems
            host.navigationItem.backButtonDisplayMode = .minimal
            return host
        }
        let root: DashboardHost
        if entry.route == "/settings" {
            let isPushed = push || (!rootVisit && nav.viewControllers.count > 1)
            root = mounted(LiveSettingsView(live: live, view: settingsView(live, address: path, pushed: isPushed, editorID: settingsEditor))
                .onReceive(live.settings.requiresDashboard) { [weak self] in
                    guard let self, self.live === live, let current = self.nativePath,
                          current.hasPrefix("/settings") || current.hasPrefix("/sources?view=") else { return }
                    self.rollback(current)
                })
        } else {
            let list = ["/queue", "/runs", "/cleanup", "/sources"].contains(entry.route)
            let tabTitle = ["/sources", "/queue"].contains(entry.route) ? nativeTabs[owner].text : nil
            var screen = screenView(entry, live: live, run: subject, address: list || subject != nil ? path : nil, titleOverride: tabTitle, tabRoot: rootVisit)
            if let prepared { screen.seedPreview(prepared) }
            screen.initialStart = initial
            if settingsEntry?.valid == true {
                screen.showRepairs = { [weak self, weak live] identity in
                    guard let self, let live, self.live === live, self.nativePath != nil else { return }
                    let catalog = RepairCatalog(draft: live.settings, state: live.state)
                    let record = identity.flatMap { key in
                        catalog?.projects.lazy.flatMap(\.watches).first { $0.workflow?.id == key }?.id
                    }
                    self.showNative("/settings/repair", drillDown: true, settingsEditor: record)
                }
            }
            if entry.route == "/queue" || entry.route == "/cleanup" {
                screen.openDetail = { [weak self] route, fields in
                    guard let self, self.live === live, self.nativePath != nil else { return }
                    self.showNative(route, initial: fields, drillDown: true)
                }
            }
            screen.opening = subject.flatMap { live.summary(for: $0) }
            screen.standalone = true
            screen.back = !push && nav.viewControllers.count == 1 &&
                (isDetail || base != currentTab)
            screen.systemBars = true
            if base == "/start" || base == "/start/new" {
                screen.start = live
                screen.link = base == "/start" ? (query.filter { $0.name == "ticket" }.count == 1 ? ticket ?? "" : "") : nil
                screen.investigate = initial["investigate"] != nil
            }
            if !localDetail && (base == "/runs" || base == "/queue" && !isDetail), starts.contains(where: { $0.route == "/start/new" && $0.valid }) {
                screen.compose = { [weak self] in self?.showNative("/start/new") }
            }
            if base == "/runs", let summary = screenEntry, summary.valid {
                screen.summary = { [weak self] in self?.showNative(summary.route) }
            }
            if dashboardEntries.contains(where: { $0.route == entry.route }) {
                configureDashboard(&screen, entry: entry, live: live)
            }
            var host = StartScreen(live: live, screen: screen, queue: entry.route == "/queue")
            if subject == nil, !localDetail, ["/queue", "/runs", "/cleanup", "/", "/sources"].contains(entry.route) {
                host.inspector = { [weak self, weak live] path, fields in
                    guard let self, let live, self.live === live, self.dashboard.localPage(path) != nil,
                          let parts = URLComponents(string: path) else { return nil }
                    let query = parts.queryItems ?? []
                    let item: Screen.Entry?
                    var id: String?
                    if let key = query.first(where: { $0.name == "ticket" })?.value, Screen.Link.ticketPath(key) != nil {
                        item = self.ticketEntry
                        id = key.uppercased()
                    } else if parts.path.hasPrefix("/runs/") {
                        item = self.detailEntry
                        id = String(parts.path.dropFirst(6))
                    } else if parts.path == "/queue", query.contains(where: { $0.name == "epic" }), fields.isEmpty {
                        item = self.queueEntry
                    } else if parts.path == "/cleanup", fields["expanded"] != nil {
                        item = self.storageEntry
                    } else { return nil }
                    guard let item, item.valid else { return nil }
                    var detail = self.screenView(item, live: live, run: id, address: path)
                    detail.queue = item.route == "/queue"
                    detail.initialStart = fields
                    detail.opening = id.flatMap { live.summary(for: $0) }
                    detail.standalone = true
                    detail.systemBars = true
                    detail.back = true
                    detail.save = { _, _ in }
                    detail.openDetail = { [weak self] path, input in
                        self?.showNative(path, initial: input, drillDown: true)
                    }
                    return detail
                }
            }
            var panes = [String]()
            if host.inspector != nil {
                if !restoringPanes.isEmpty, prepared == nil, host.restoreInspectors(restoringPanes) {
                    panes = restoringPanes
                    restoringPanes = []
                }
                host.onInspect = { [weak self] paths in
                    guard let self, self.live === live,
                          let top = (self.selectedViewController as? UINavigationController)?.topViewController as? DashboardHost,
                          URLComponents(string: top.address)?.path == base else { return }
                    top.inspectorPaths = paths
                    self.rememberPage(self.dashboard.localPage(top.address))
                }
            }
            if subject != nil, let parent = entry.route == "/ticket" ? queueEntry : listEntry {
                var parentAddress = URLComponents()
                parentAddress.path = parent.route
                let filters = (parts?.percentEncodedQueryItems ?? []).filter { $0.name.removingPercentEncoding != "ticket" }
                if !filters.isEmpty { parentAddress.percentEncodedQueryItems = filters }
                else if parent.route == "/runs" {
                    // Run URLs have no list query. Preserve the triggering list,
                    // including its filter order and repeated values.
                    let origin = previous.flatMap { URLComponents(string: $0.address)?.path == "/runs" ? $0.address : nil }
                        ?? live.tabAddress("/runs", dashboard: dashboard)
                    parentAddress.percentEncodedQuery = URLComponents(string: origin)?.percentEncodedQuery
                }
                var companion = screenView(parent, live: live, address: parentAddress.string,
                                           titleOverride: Screen.mobileTitle(parent.route), fromListPane: true)
                companion.standalone = true
                companion.systemBars = true
                companion.companion = true
                companion.queue = parent.route == "/queue"
                host.companion = companion
            }
            root = mounted(host)
            root.inspectorPaths = panes
        }
        if rootVisit {
            if sourceRoot { sourcePages[entry.route] = root }
            installRoot(root, in: nav, transition: sourceRoot && previous != nil && prepared == nil)
        } else if push {
            nav.pushViewController(root, animated: !restoringNavigation && !UIAccessibility.isReduceMotionEnabled)
        } else if !sibling {
            nav.setViewControllers(Array(nav.viewControllers.dropLast()) + [root], animated: false)
        }
        if prepared != nil {
            // UIKit normally defers layout of inactive navigation stacks until
            // selection. Resolve the first visible rows while the run loop is
            // idle, outside tracking mode, without appearing or changing tabs.
            RunLoop.main.perform(inModes: [.default]) { [weak self, weak nav, weak root] in
                MainActor.assumeIsolated {
                    guard let self, let nav, let root, self.live === live,
                          self.selectedViewController !== nav, nav.topViewController === root,
                          self.viewIfLoaded?.window != nil else { return }
                    nav.view.frame = self.view.bounds
                    nav.view.setNeedsLayout()
                    nav.view.layoutIfNeeded()
                    _ = root.sizeThatFits(in: self.view.bounds.size)
                    root.view.layoutIfNeeded()
                }
            }
            return
        }
        if let url = dashboard.localPage(path) { rememberPage(url) }
        live.select(.init(sections: [.upNext, .epics, .sessionTickets]))
        if first { prepareTabs(live) }
    }

    private func installRoot(_ root: DashboardHost, in nav: UINavigationController, transition: Bool) {
        let install = { nav.setViewControllers([root], animated: false) }
        if transition && !UIAccessibility.isReduceMotionEnabled {
            UIView.transition(with: nav.view, duration: 0.18, options: [.transitionCrossDissolve, .allowUserInteraction],
                              animations: install)
        } else { install() }
    }

    private func back() {
        guard let nav = selectedViewController as? UINavigationController else { return }
        if nav.viewControllers.count > 1 {
            nav.popViewController(animated: !UIAccessibility.isReduceMotionEnabled)
        } else {
            showNative(live?.tabAddress(currentTab, dashboard: dashboard) ?? currentTab, replacing: true)
        }
    }

    func navigationController(_ nav: UINavigationController, willShow controller: UIViewController, animated: Bool) {
        // The first list frame can render before the pop animation ends.
        // Restore its address now, then reconcile a cancelled interactive pop in didShow.
        guard nav === selectedViewController, let page = controller as? DashboardHost else { return }
        restore(page)
    }

    func navigationController(_ nav: UINavigationController, didShow controller: UIViewController, animated: Bool) {
        guard nav === selectedViewController, nav.topViewController === controller,
              let page = controller as? DashboardHost else { return }
        restore(page)
    }

    private func restore(_ page: DashboardHost) {
        guard nativeTabs.indices.contains(selectedIndex) else { return }
        nativePath = page.address
        currentTab = nativeTabs[selectedIndex].route
        updateNativeToolbar(page)
        rememberPage(dashboard.localPage(page.address))
    }

    private func rollback(_ path: String) {
        let url = dashboard.localPage(path) ?? dashboard.resolve(nil, restoring: lastPage)
        catalogWarmup?.cancel()
        sourcePages.removeAll()
        nativeTabs = []
        nativePath = nil
        live?.suspend()
        showLogin()
        loadPage(url)
    }

    private func follow(_ path: String, copy: Bool, fromListPane: Bool = false) {
        if nativePath != nil, !copy {
            if dashboard.localPage(path) != nil || Screen.Entry.extensionRoute(path) {
                let replace = nativePath?.hasPrefix("/sources") == true && (path == "/sources" || path.hasPrefix("/sources?view="))
                let drillDown = nativePath == "/" && ["/runs", "/queue"].contains(URLComponents(string: path)?.path ?? "")
                showNative(path, replacing: replace, fromListPane: fromListPane, drillDown: drillDown)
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

    private func prepareTabs(_ live: LiveStore) {
        guard let nativePath, !ProcessInfo.processInfo.isLowPowerModeEnabled else { return }
        for (index, tab) in nativeTabs.enumerated() where index != selectedIndex {
            guard let nav = viewControllers?[index] as? UINavigationController,
                  !(nav.topViewController is DashboardHost) else { continue }
            let route = tab.route
            let path = live.tabAddress(route, dashboard: dashboard)
            let parts = URLComponents(string: path)
            // Discovery, releases and imports share the settings catalog.
            if route == "/sources", let view = parts?.queryItems?.first(where: { $0.name == "view" })?.value,
               !view.isEmpty, view != "triage" { continue }
            var input = normalizedScreenInput(tab, run: nil, input: [:])
            if ["/runs", "/queue", "/sources"].contains(route) {
                input["address"] = parts?.percentEncodedQuery ?? ""
                input["offset"] = "0"
            }
            if route == "/queue" {
                input.merge(ScreenView.queueOptions(live.startDraft)) { _, value in value }
                input["expanded"] = ""
            }
            live.prepareTab(tab, input: input) { [weak self, weak live] page in
                guard let self, let live, self.live === live, self.nativePath != nil,
                      live.tabAddress(route, dashboard: self.dashboard) == path else { return }
                self.showNative(path, prepared: page)
            }
        }
        if settingsEntry?.valid == true, live.settings.page == nil, !nativePath.hasPrefix("/settings"),
           !nativePath.hasPrefix("/sources?view="), currentTab != "/controls" {
            catalogWarmup?.cancel()
            catalogWarmup = Task(priority: .utility) { [weak live] in
                guard let live, !Task.isCancelled, live.settings.page == nil else { return }
                await live.settings.perform(.status)
            }
        }
    }

    private func normalizedScreenInput(_ entry: Screen.Entry, run: String?, input: [String: String]) -> [String: String] {
        var values = run.map { ["id": $0] } ?? input
        if entry.route == "/controls", dashboardEntries.contains(where: { $0.route == entry.route }) {
            values["appearance"] = rail?.appearance ?? defaults.string(forKey: FactoryScene.appearanceKey)
            values["palette"] = rail?.palette ?? defaults.string(forKey: "factoryPalette")
        }
        return values
    }

    private func screenView(_ entry: Screen.Entry, live: LiveStore, run: String? = nil, address: String? = nil,
                            titleOverride: String? = nil, fromListPane: Bool = false, tabRoot: Bool = false) -> ScreenView {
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
        return ScreenView(title: titleOverride ?? entry.text, load: { [weak self] input in
            do {
                var values = self?.normalizedScreenInput(entry, run: run, input: input) ?? (run.map { ["id": $0] } ?? input)
                if entry.route == "/cleanup" {
                    let states = self?.nativePath == nil ? self?.rail?.cleanupStates :
                        Array(repeating: "queued", count: live.queuedCleanup) + live.cleanups.map { $0.state.rawValue }
                    values["operations"] = states?.suffix(100).joined(separator: ",")
                }
                let page = try await live.screen(entry, input: values)
                if let run, page.layout != "detail" || (page.state != "error" && page.head?.id != run) { throw LiveError.invalid }
                return page
            } catch LiveError.revoked {
                if let self, self.live === live, !Task.isCancelled { await self.endSession() }
                throw LiveError.revoked
            } catch {
                guard !Task.isCancelled else { throw CancellationError() }
                guard error as? LiveError == .missing else { throw error }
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
            self.follow(path, copy: copy, fromListPane: fromListPane)
        }, close: close, preview: { [weak self] input in
            live.preview(entry.route, input: self?.normalizedScreenInput(entry, run: run, input: input) ?? (run.map { ["id": $0] } ?? input))
        }, inline: run != nil, address: address, live: live, saved: savedViews[entry.route] ?? Screen.ListState(), save: { [weak self, temporary = !tabRoot && nativePath != nil && currentTab == "/"] state, apply in
            guard let self, self.live === live, let query = state.address else { return }
            if !temporary {
                self.savedViews[entry.route] = state
                if self.nativePath != nil || entry.route != "/queue" { self.savedViews[entry.route]?.finish() }
            }
            if self.nativePath != nil {
                if apply, self.nativePath?.split(separator: "?").first.map(String.init) == entry.route, self.nativePath?.contains("ticket=") != true {
                    let path = entry.route + (query.isEmpty ? "" : "?" + query)
                    self.nativePath = path
                    ((self.selectedViewController as? UINavigationController)?.topViewController as? DashboardHost)?.address = path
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
                    var input = ScreenView.queueOptions(live.startDraft)
                    input["afterPlanId"] = nil
                    input["review"] = "yes"
                    if action.intent == "investigateTicket" { input["investigate"] = run }
                    self.showNative("/start?ticket=" + run, initial: input)
                } else { self.openStart(start, live: live, prefill: run, panelAction: action.intent) }
            } else if let path = self.nativePath {
                self.perform(live) {
                    try await live.ticketAction(action)
                    if self.nativePath == path, let nav = self.selectedViewController as? UINavigationController,
                       let page = nav.topViewController as? DashboardHost { page.chrome.ticketRevision += 1 }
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
                let message = if case LiveError.rejected(let reason) = error { reason } else { "Refresh and check the current state." }
                let alert = UIAlertController(title: "Action unavailable", message: message, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "OK", style: .default))
                self.present(alert, animated: true)
            }
        }
    }

    private func openThread(_ id: String, job: Bool, live: LiveStore) {
        guard nativePath != nil else { command(job ? "openSession" : "openThread", path: id); return }
        let host = (selectedViewController as? UINavigationController)?.topViewController as? DashboardHost
        guard host?.chrome.openingSession == nil else { return }
        host?.chrome.openingSession = id
        perform(live) {
            defer { host?.chrome.openingSession = nil }
            let url = try await live.sessionLink(id, job: job)
            if self.live === live, !(await UIApplication.shared.open(url)) {
                throw LiveError.rejected("Couldn’t open this session. Check that T3 Code is installed.")
            }
        }
    }

    private func applyAccent() {
        view.tintColor = accent(defaults.string(forKey: "factoryPalette") ?? "factory")
    }

    private func accent(_ name: String) -> UIColor? {
        func color(_ raw: String?) -> UIColor? {
            guard let raw else { return nil }
            if raw.first == "#", raw.count == 7, let rgb = UInt32(raw.dropFirst(), radix: 16) {
                return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                               blue: CGFloat(rgb & 255) / 255, alpha: 1)
            }
            // The dashboard also sends numeric oklch(L C h). Convert the
            // polar coordinates to Oklab, then to linear sRGB.
            guard raw.hasPrefix("oklch("), raw.hasSuffix(")") else { return nil }
            let parts = raw.dropFirst(6).dropLast().split(separator: " ")
            guard parts.count == 3, let lightness = Double(parts[0]), (0...1).contains(lightness),
                  let chroma = Double(parts[1]), (0...1).contains(chroma),
                  let hue = Double(parts[2]), hue.isFinite else { return nil }
            let radians = hue.truncatingRemainder(dividingBy: 360) * .pi / 180
            let a = chroma * cos(radians), b = chroma * sin(radians)
            func cube(_ x: Double) -> Double { x * x * x }
            let l = cube(lightness + 0.3963377774 * a + 0.2158037573 * b)
            let m = cube(lightness - 0.1055613458 * a - 0.0638541728 * b)
            let s = cube(lightness - 0.0894841775 * a - 1.2914855480 * b)
            let red = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
            let green = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
            let blue = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
            return UIColor(Color(.sRGBLinear, red: red, green: green, blue: blue))
        }
        let palette = accents[name]
        guard let light = color(palette?["light"]), let dark = color(palette?["dark"]) else { return nil }
        return UIColor { $0.userInterfaceStyle == .dark ? dark : light }
    }

    private func configureDashboard(_ screen: inout ScreenView, entry: Screen.Entry, live: LiveStore) {
        screen.dashboardRoute = entry.route
        if entry.route == "/controls" {
            for name in accents.keys { screen.paletteColors[name] = accent(name) }
        }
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
        PageToolbar.button(name, symbol, action: invoke)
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
            let fullHeight = FilterSheet.needsFullHeight(form, accessibilitySize: traitCollection.preferredContentSizeCategory.isAccessibilityCategory)
            sheet.sheetPresentationController?.detents = fullHeight ? [.large()] : [.medium(), .large()]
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

    private func selectTab(_ index: Int) {
        guard let live, nativePath != nil, nativeTabs.indices.contains(index) else { return }
        let route = nativeTabs[index].route
        view.window?.endEditing(true)
        let reselect = route == currentTab
        if selectedIndex != index { selectedIndex = index }
        guard let nav = selectedViewController as? UINavigationController else { return }
        if !reselect, let page = nav.topViewController as? DashboardHost {
            restore(page)
            return
        }
        if nav.viewControllers.count > 1 {
            nav.popToRootViewController(animated: !UIAccessibility.isReduceMotionEnabled)
            return
        }
        let destination = live.tabAddress(route, dashboard: dashboard)
        if let page = nav.topViewController as? DashboardHost, page.address == destination,
           (savedViews[route]?.offset ?? 0) == 0 {
            page.scrollToTop()
            return
        }
        savedViews[route]?.anchor = nil
        savedViews[route]?.offset = 0
        showNative(destination, replacing: true)
    }

    private var pageShortcuts: [String: () -> Void] {
        guard nativePath != nil, presentedViewController == nil,
              let nav = selectedViewController as? UINavigationController,
              let page = nav.topViewController as? DashboardHost, page.presentedViewController == nil else { return [:] }
        var result = [String: () -> Void]()
        if nav.viewControllers.count > 1 {
            result[UIKeyCommand.inputEscape] = { [weak self] in self?.back() }
        }
        // The foreground editor takes precedence over the list beside it.
        for case let item as PageToolbar.Item in page.commands.reversed() {
            if let shortcut = item.shortcut {
                result[shortcut.input] = item.isEnabled ? shortcut.invoke : nil
            }
        }
        result["["] = result[UIKeyCommand.inputEscape]
        return result
    }

    override var keyCommands: [UIKeyCommand]? {
        guard nativePath != nil else { return super.keyCommands }
        let shortcuts = pageShortcuts.keys.map { input in
            let escape = input == UIKeyCommand.inputEscape
            let command = UIKeyCommand(input: input, modifierFlags: escape ? [] : .command, action: #selector(pageShortcut))
            command.wantsPriorityOverSystemBehavior = escape
            command.discoverabilityTitle = shortcutTitle(input)
            return command
        }
        return shortcuts + nativeTabs.enumerated().flatMap { index, tab -> [UIKeyCommand] in
            [UIKeyModifierFlags.command, [.command, .shift]].map { flags -> UIKeyCommand in
                let command = UIKeyCommand(input: String(index + 1), modifierFlags: flags, action: #selector(tabShortcut))
                command.discoverabilityTitle = flags.contains(.shift) ? "Open " + tab.text + " in browser" : tab.text
                return command
            }
        }
    }

    // Name each key in the list iPadOS shows while Command is held.
    private func shortcutTitle(_ input: String) -> String {
        let page = (selectedViewController as? UINavigationController)?.topViewController as? DashboardHost
        let item = page?.commands.compactMap { $0 as? PageToolbar.Item }.first { $0.shortcut?.input == input }
        return item?.accessibilityLabel ?? "Back"
    }

    @objc private func pageShortcut(_ shortcut: UIKeyCommand) {
        // The tab, selection, or draft can change after UIKit discovers a key.
        guard let input = shortcut.input else { return }
        if input == UIKeyCommand.inputEscape, let responder = view.window?.firstTextResponder {
            responder.resignFirstResponder()
            return
        }
        pageShortcuts[input]?()
    }

    @objc private func tabShortcut(_ shortcut: UIKeyCommand) {
        guard let number = Int(shortcut.input ?? ""), nativeTabs.indices.contains(number - 1) else { return }
        if shortcut.modifierFlags.contains(.shift) {
            if let url = dashboard.localPage(nativeTabs[number - 1].route) { UIApplication.shared.open(url) }
        } else { selectTab(number - 1) }
    }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
        guard nativePath != nil, let items = tabBar.items, !items.isEmpty else { return nil }
        let point = view.convert(location, to: nil)
        var target = view.hitTest(location, with: nil)
        if let nav = selectedViewController as? UINavigationController, let content = nav.topViewController?.view,
           target?.isDescendant(of: content) == true { return nil }
        var index = items.firstIndex { $0.accessibilityFrame.contains(point) }
        pressedTab = target
        while let hit = target, hit !== view {
            if let name = hit.accessibilityLabel, let match = items.firstIndex(where: { $0.title == name }) {
                index = match
                pressedTab = hit
                break
            }
            target = hit.superview
        }
        guard let index, nativeTabs.indices.contains(index) else { return nil }
        let tab = nativeTabs[index]
        guard let url = dashboard.localPage(tab.route) else { return nil }
        let settings = live?.settings.page?.tabs.filter { $0.controlPath != nil } ?? []
        let more = [dashboardEntries.first { $0.route == "/activity" }, storageEntry].compactMap { $0 }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            var actions = [
                UIAction(title: "Open " + tab.text, image: UIImage(systemName: "arrow.right")) { [weak self] _ in self?.selectTab(index) },
                UIAction(title: "Open in browser", image: UIImage(systemName: "safari")) { _ in UIApplication.shared.open(url) },
                UIAction(title: "Copy link", image: UIImage(systemName: "link")) { _ in UIPasteboard.general.url = url }
            ]
            if tab.route == "/controls" {
                let shortcuts = settings.compactMap { section -> UIAction? in
                    guard let path = section.controlPath else { return nil }
                    return UIAction(title: section.text, image: UIImage(systemName: section.controlSymbol)) { [weak self] _ in
                        self?.showNative(path)
                    }
                }
                actions += more.map { entry in
                    UIAction(title: entry.text, image: UIImage(systemName: ControlLinks.toolSymbol(entry.symbol, path: entry.route))) { [weak self] _ in
                        self?.showNative(entry.route)
                    }
                }
                actions += shortcuts
            }
            return UIMenu(children: actions)
        }
    }

    private func tabPreview() -> UITargetedPreview? {
        guard let pressedTab, pressedTab.window != nil else { return nil }
        let parameters = UIPreviewParameters()
        parameters.backgroundColor = .clear
        return UITargetedPreview(view: pressedTab, parameters: parameters)
    }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configuration: UIContextMenuConfiguration,
                                highlightPreviewForItemWithIdentifier identifier: NSCopying) -> UITargetedPreview? {
        tabPreview()
    }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configuration: UIContextMenuConfiguration,
                                dismissalPreviewForItemWithIdentifier identifier: NSCopying) -> UITargetedPreview? {
        tabPreview()
    }

    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        if nativePath != nil { selectTab(selectedIndex); return }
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
                setViewControllers(next.tabs.map { page($0.name, icon: $0.icon) }, animated: false)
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
        updateBadges(state.tabs.map { nativeBadges?[$0.path] ?? $0.badge ?? 0 })
    }

    private func updateBadges(_ counts: [Int]) {
        for (count, controller) in zip(counts, viewControllers ?? []) {
            let badge = count > 0 ? String(count) : nil
            if controller.tabBarItem.badgeValue != badge {
                controller.tabBarItem.badgeValue = badge
            }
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
    // An automatic attempt leaves the screen alone, so it neither flickers nor interrupts VoiceOver.
    func retryUnavailable(automatic: Bool = false) {
        guard let url = retryURL, let unavailableView else { return }
        web?.stopLoading()
        retryingQuietly = automatic
        if !automatic {
            retry?.cancel()
            retryDelay = 1
            if let content = unavailableView as? UIContentUnavailableView {
                content.configuration = unavailableScreen(retrying: true)
            } else if checking, let status = live?.lastKnownStatus {
                unavailable(url, retrying: true, cachedStatus: status)
            }
        }
        if checking { checkSession() } else { loadPage(url) }
    }

    // Matches LiveStore's backoff. Returning to the foreground retries at once, so nothing runs in the background.
    private func scheduleRetry() {
        retry?.cancel()
        let delay = retryDelay
        retryDelay = min(delay * 2, 30)
        retry = Task { [weak self, wait] in
            do { try await wait(.seconds(delay)) } catch { return }
            guard !Task.isCancelled, UIApplication.shared.applicationState != .background else { return }
            self?.retryUnavailable(automatic: true)
        }
    }

    // Retry stays available while retrying, so an attempt that hangs can be replaced.
    private func unavailableScreen(retrying: Bool = false, message: String? = nil) -> UIContentUnavailableConfiguration {
        var config = retrying ? UIContentUnavailableConfiguration.loading() : .empty()
        if !retrying { config.image = UIImage(systemName: "network.slash") }
        config.text = retrying ? "Reconnecting" : "Forge is unreachable"
        config.secondaryText = live?.lastKnownStatus ?? message ?? "Connect to your home network or VPN, such as Tailscale. Forge will reconnect automatically."
        config.button.title = "Retry connection"
        config.button.image = UIImage(systemName: "arrow.clockwise")
        config.buttonProperties.primaryAction = UIAction(title: "Retry connection") { [weak self] _ in self?.retryUnavailable() }
        return config
    }

    private func unavailable(_ url: URL?, message: String? = nil, retrying: Bool = false, cachedStatus: String? = nil) {
        if !retrying { scheduleRetry() }
        launchIndicator?.removeFromSuperview()
        filterSheet?.dismiss(animated: true)
        screenSheet?.dismiss(animated: true)
        // Retry only a page GET. Action requests and sign-in callbacks belong to their original attempts.
        retryURL = dashboard.resolve(url)
        let screen: UIView
        if checking, let status = cachedStatus ?? live?.lastKnownStatus {
            if retryingQuietly && unavailableView != nil { return }
            // Only the installed cookie's protected summary is available before
            // authentication. Do not construct a live tab or restore commands.
            screen = UIHostingConfiguration {
                VStack(spacing: 0) {
                    ScreenHeader(heading: Text("Forge").font(.title2.bold()), actions: EmptyView(), commands: [])
                    ScrollView {
                        Text(verbatim: status).font(.body.monospacedDigit()).lineSpacing(8)
                            .frame(maxWidth: .infinity, alignment: .leading).padding()
                    }
                    ConnectionToast(retrying: retrying) { [weak self] in self?.retryUnavailable() }
                }
                .background(Color(uiColor: FactoryScene.canvas))
            }.margins(.all, 0).makeContentView()
            screen.backgroundColor = FactoryScene.canvas
        } else {
            let config = unavailableScreen(retrying: retrying, message: message)
            if let current = unavailableView as? UIContentUnavailableView { current.configuration = config; return }
            screen = UIContentUnavailableView(configuration: config)
            screen.backgroundColor = FactoryScene.canvas
        }
        unavailableView?.removeFromSuperview()
        screen.accessibilityViewIsModal = true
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

private extension UIView {
    var firstTextResponder: UIView? {
        if isFirstResponder && self is UITextInput { return self }
        return subviews.lazy.compactMap(\.firstTextResponder).first
    }
}
