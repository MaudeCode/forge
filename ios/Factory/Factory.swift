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

// Tab changes are lateral. Keep push and interactive Back transitions on the
// navigation stack, without cross-fading two lists and their toolbar items.
private final class TabSwitch: NSObject, UIViewControllerAnimatedTransitioning {
    func transitionDuration(using context: UIViewControllerContextTransitioning?) -> TimeInterval { 0 }

    func animateTransition(using context: UIViewControllerContextTransitioning) {
        guard let next = context.viewController(forKey: .to), let view = context.view(forKey: .to) else {
            context.completeTransition(false)
            return
        }
        view.frame = context.finalFrame(for: next)
        context.containerView.addSubview(view)
        context.completeTransition(!context.transitionWasCancelled)
    }
}

// With the tabs along the bottom, the navigation bar is the page's only
// header. Section controls stay in their own pane.
@Observable final class ToolbarPosture {
    var above = false
}

extension EnvironmentValues {
    @Entry var toolbarPosture: ToolbarPosture? = nil
}

// Commands belong to the page, including when another tab or a pushed detail
// is in front of it. UIKit owns both bars and the interactive pop gesture.
private final class DashboardHost: UIHostingController<AnyView> {
    var address = ""
    var chrome = ToolbarPosture()

    func showHeader(above: Bool) {
        if chrome.above != above { chrome.above = above }
        let heading = above ? primary?.heading : nil
        if navigationItem.title != heading { navigationItem.title = heading }
    }
    weak var primary: PageToolbar.Bridge?
    weak var companion: PageToolbar.Bridge?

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
        let main = primary?.items ?? []
        return main + (companion?.items ?? []).filter { extra in
            !main.contains { $0.accessibilityLabel == extra.accessibilityLabel }
        }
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
        override func didMove(toParent parent: UIViewController?) {
            super.didMove(toParent: parent)
            install()
        }

        func install() {
            guard let page = parent as? DashboardHost else { return }
            if companion { page.companion = self } else { page.primary = self }
            page.scheduleToolbar()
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
        guard let page = controller.parent as? DashboardHost else { return }
        if page.companion === controller { page.companion = nil }
        if page.primary === controller { page.primary = nil }
        page.scheduleToolbar()
    }

    // Pack after joining both panes. Keep menu buttons directly accessible
    // and leave the original commands intact for hardware shortcuts.
    static func visibleItems(_ items: [UIBarButtonItem]) -> [UIBarButtonItem] {
        guard items.count > 3 else { return items }
        let menus = items.filter { $0.menu != nil }
        let actions = items.filter { $0.menu == nil }
        let direct = max(0, 2 - menus.count)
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
        // The menu's actions write through a binding that outlives a render,
        // so the installed menu can stay when only its checkmarks change.
        var keepsMenu = false
    }

    // Reuse the installed buttons when a refresh changes only what they do,
    // count or check. Replacing a button closes the menu it has open.
    static func adopt(_ fresh: [UIBarButtonItem], onto shown: [UIBarButtonItem]) -> Bool {
        guard fresh.count == shown.count else { return false }
        let pairs = Array(zip(shown, fresh))
        let same = pairs.allSatisfy { pair in
            guard let old = pair.0 as? Item, let new = pair.1 as? Item else { return pair.0 === pair.1 }
            return old.accessibilityLabel == new.accessibilityLabel && old.symbol == new.symbol && old.title == new.title
                && (old.menu == nil) == (new.menu == nil) && old.keepsMenu == new.keepsMenu
        }
        guard same else { return false }
        for pair in pairs where pair.0 !== pair.1 {
            guard let old = pair.0 as? Item, let new = pair.1 as? Item else { continue }
            old.shortcut = new.shortcut
            if !new.sharesBackground { old.accessibilityValue = new.accessibilityValue }
            if old.isEnabled != new.isEnabled { old.isEnabled = new.isEnabled }
            old.badge = new.badge
            if let menu = new.menu {
                if old.keepsMenu, let current = old.menu, shape(current) == shape(menu) { copy(menu, to: current) }
                else { old.menu = menu }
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
        var result = [menu.title]
        for child in menu.children {
            if let group = child as? UIMenu { result += ["("] + shape(group) + [")"] }
            else { result.append(child.title + ((child as? UIAction)?.attributes.contains(.disabled) == true ? " (off)" : "")) }
        }
        return result
    }

    private static func copy(_ fresh: UIMenu, to shown: UIMenu) {
        if shown.subtitle != fresh.subtitle { shown.subtitle = fresh.subtitle }
        for (old, new) in zip(shown.children, fresh.children) {
            if let old = old as? UIMenu, let new = new as? UIMenu { copy(new, to: old) }
            else if let old = old as? UIAction, let new = new as? UIAction, old.state != new.state { old.state = new.state }
        }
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

// Unlike the section controls inside each page, these destinations own
// independent stacks and carry the system tab badges.
private struct TabPicker: View {
    struct Shortcut {
        let title, symbol: String
        let perform: () -> Void
    }

    let tabs: [Screen.Entry]
    let active: Int
    let badges: [String?]
    let shortcuts: [[Shortcut]]
    let choose: (Int) -> Void

    var body: some View {
        ViewThatFits(in: .vertical) {
            destinations.fixedSize(horizontal: false, vertical: true)
            ScrollView { destinations }
        }
    }

    private var destinations: some View {
        VStack(spacing: 2) {
            ForEach(tabs.indices, id: \.self) { index in
                let tab = tabs[index]
                let current = index == active
                Button { choose(index) } label: {
                    HStack(spacing: 12) {
                        Image(systemName: ScreenView.symbol(tab.symbol))
                            .frame(width: 24).accessibilityHidden(true)
                        Text(verbatim: tab.text).fontWeight(current ? .semibold : .regular)
                        Spacer(minLength: 6)
                        if badges.indices.contains(index), let badge = badges[index] {
                            Text(verbatim: badge).font(.caption.bold().monospacedDigit())
                                .padding(.horizontal, 6).frame(minHeight: 21).foregroundStyle(.white)
                                .background(.red, in: Capsule())
                        }
                        if current { Image(systemName: "checkmark").font(.footnote.bold()).accessibilityHidden(true) }
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: 46)
                    .foregroundStyle(current ? Color.accentColor : .primary)
                    .background(current ? Color.accentColor.opacity(0.14) : Color.clear,
                                in: RoundedRectangle(cornerRadius: 17))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(current ? .isSelected : [])
                .help(tab.text)
                .contextMenu {
                    ForEach(shortcuts[index].indices, id: \.self) { position in
                        let action = shortcuts[index][position]
                        Button(action.title, systemImage: action.symbol, action: action.perform)
                    }
                }
            }
        }
        .padding(8)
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
    let settings: Bool
    let countsChanged: ([String: Int]) -> Void
    let content: Content
    @State private var badgeFields: [String]?
    @State private var lastBadgeInputs = LiveStamp()

    var body: some View {
        content
            .disabled(settings && live.connection == .offline)
            .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if live.connection == .offline {
                    ConnectionToast { live.foreground() }
                }
            }
            .onChange(of: live.tabCounts, initial: true) { _, counts in countsChanged(counts) }
        .task(id: badgeInputs) {
            guard let badgeEntry, !badgeInputs.isEmpty, badgeInputs != lastBadgeInputs else { return }
            let snapshot = live.state, input = live.requestInput(overview: true)
            do {
                let page = try await live.screen(badgeEntry, input: input)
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

final class FactoryController: UITabBarController, UITabBarControllerDelegate, UINavigationControllerDelegate, UIPopoverPresentationControllerDelegate, UIContextMenuInteractionDelegate, WKNavigationDelegate, WKScriptMessageHandler, ASWebAuthenticationPresentationContextProviding {
    private let host = Bundle.main.object(forInfoDictionaryKey: "FactoryHost") as! String
    private lazy var transport = SessionTransport(dashboard: dashboard)
    private var live: LiveStore?
    private var starts = [Screen.Entry]()
    private weak var startSheet: UIViewController?
    private var accents = [String: [String: String]]()
    private var nativeTabs = [Screen.Entry]()
    private weak var pressedTab: UIView?
    private var nativePath: String?
    private var warming: Task<Void, Never>?
    private var currentTab = "/"
    private var dashboardEntries = [Screen.Entry]()
    private var nativeBadges: [String: Int]?
    private var screenEntry, detailEntry, ticketEntry, listEntry, queueEntry, storageEntry, controlsEntry, settingsEntry: Screen.Entry?
    private var savedViews = [String: Screen.ListState]()
    private var detailHost: UIHostingController<ScreenView>?
    private var detailWidth: NSLayoutConstraint?
    private var fullRun: String?
    private var commandsAbove = false
    private weak var destinationPicker: UIViewController?
    private var tabsCollapsed = false
    private var collapseTask: Task<Void, Never>?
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
    private var unavailableView: UIView?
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
        destinationPicker?.dismiss(animated: false)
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
        tabBarMinimizeBehavior = .onScrollDown
        // Duo can host the tabs in its floating toolbar, outside UITabBar.
        view.addInteraction(UIContextMenuInteraction(delegate: self))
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
        warming?.cancel()
        warming = nil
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
        resetTabs()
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
        else if nativePath != nil { live?.foreground(); scheduleCollapse() }
        else if rail?.signedIn == true {
            live?.dashboardConnection(rail?.connected == true)
            live?.reconcile()
        }
    }

    func suspend() {
        collapseTask?.cancel()
        warming?.cancel()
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
        resetTabs()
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

    // UIKit compresses a crowded vertical bar. On an idle side rail the
    // selected stack stays mounted while one system item replaces the tabs.
    private var verticalTabs: Bool {
        nativePath != nil && !nativeTabs.isEmpty && traitCollection.verticalBarEdge != .unspecified
    }

    private func scheduleCollapse() {
        collapseTask?.cancel()
        collapseTask = nil
        guard verticalTabs, !tabsCollapsed, !UIAccessibility.isVoiceOverRunning,
              !UIAccessibility.isSwitchControlRunning else { return }
        collapseTask = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            guard let self, verticalTabs, !isTabBarHidden else { return }
            guard view.window?.windowScene?.activationState == .foregroundActive else { return }
            guard presentedViewController == nil, transitionCoordinator == nil else {
                scheduleCollapse()
                return
            }
            setTabsCollapsed(true)
        }
    }

    // UIKit detaches the vertical tab group at the start of a hide. Keep
    // its outgoing image moving toward the new button during that handoff.
    private func foldVisibleTabs() {
        guard let window = view.window, let items = tabBar.items, !items.isEmpty else { return }
        let rail = tabBar.convert(tabBar.bounds, to: window)
        guard rail.height > rail.width, rail.intersects(window.bounds) else { return }
        // A vertical UITabBar fills the safe-area gutter. Clip the transition
        // to the bottom group so neither the status area nor the list moves.
        let height = min(rail.height, CGFloat(items.count + 1) * 48)
        let frame = CGRect(x: rail.minX, y: rail.maxY - height, width: rail.width, height: height)
        guard let outgoing = window.resizableSnapshotView(from: frame, afterScreenUpdates: false,
                                                          withCapInsets: .zero) else { return }
        // Shorten the viewport, not the glyphs. The selected tab stays in
        // view while the other rows move behind the rounded edge.
        let clip = UIView(frame: frame)
        clip.isUserInteractionEnabled = false
        clip.accessibilityElementsHidden = true
        clip.clipsToBounds = true
        clip.layer.cornerRadius = 24
        outgoing.frame = clip.bounds
        clip.addSubview(outgoing)
        window.addSubview(clip)
        let travel = max(0, height - 72)
        let position = CGFloat(selectedIndex) / CGFloat(max(1, items.count - 1))
        UIView.animate(withDuration: 0.35, delay: 0, usingSpringWithDamping: 0.9, initialSpringVelocity: 0,
                       options: [.beginFromCurrentState, .allowUserInteraction]) {
            clip.frame = CGRect(x: frame.minX, y: frame.minY + travel, width: frame.width, height: height - travel)
            outgoing.frame.origin.y = -travel * position
            clip.alpha = 0
        } completion: { _ in clip.removeFromSuperview() }
    }

    private func setTabsCollapsed(_ collapsed: Bool) {
        guard collapsed != tabsCollapsed, nativePath != nil else { return }
        let animated = verticalTabs && !UIAccessibility.isReduceMotionEnabled
        let page = (selectedViewController as? UINavigationController)?.topViewController as? DashboardHost
        view.layoutIfNeeded()
        if collapsed && animated { foldVisibleTabs() }
        tabsCollapsed = collapsed
        let change = {
            self.setTabBarHidden(collapsed, animated: animated)
            if let page { self.updateNativeToolbar(page, animated: animated) }
            self.view.layoutIfNeeded()
        }
        if animated {
            UIView.animate(withDuration: 0.4, delay: 0, usingSpringWithDamping: 0.86,
                           initialSpringVelocity: 0, options: [.beginFromCurrentState, .allowUserInteraction],
                           animations: change)
        } else { change() }
        scheduleCollapse()
    }

    private func resetTabs() {
        destinationPicker?.dismiss(animated: false)
        collapseTask?.cancel()
        collapseTask = nil
        tabsCollapsed = false
    }

    private func layoutCommands(force: Bool) {
        if tabsCollapsed && !verticalTabs {
            destinationPicker?.dismiss(animated: false)
            setTabsCollapsed(false)
        }
        if force && !tabsCollapsed { scheduleCollapse() }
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

    private func destinationSymbol(for address: String) -> String {
        let parts = URLComponents(string: address)
        if parts?.queryItems?.contains(where: { $0.name == "ticket" }) == true { return "ticket.fill" }
        if parts?.queryItems?.contains(where: { $0.name == "epic" }) == true { return "square.stack.3d.up.fill" }
        let route = parts?.path ?? currentTab
        if route == "/queue" || route == "/sources" {
            let section = parts?.queryItems?.first { $0.name == "origin" || $0.name == "view" }?.value
            switch section {
            case "epics": return "square.stack.3d.up"
            case "sessions": return "bubble.left.and.bubble.right"
            case "reports": return "doc.text"
            case "inbox": return "tray.full"
            case "discovery": return "magnifyingglass"
            case "upstream": return "shippingbox"
            default: break
            }
        }
        if let tab = nativeTabs.first(where: { $0.route == route }) {
            return ScreenView.symbol(tab.symbol, fallback: "house")
        }
        switch route {
        case "/activity": return "waveform.path.ecg"
        case "/cleanup": return "externaldrive.fill"
        case "/run-summary": return "chart.bar.fill"
        case "/start", "/start/new": return "play.fill"
        case _ where route.hasPrefix("/settings"): return "gearshape"
        case _ where route.hasPrefix("/runs/"): return "play.circle.fill"
        default: return ScreenView.symbol(nativeTabs.first { $0.route == currentTab }?.symbol, fallback: "house")
        }
    }

    // Toggling the system tab bar back on here would repack the commands
    // twice on a short rail. Keep the source item in place for the entire
    // presentation, including when a tab is chosen by keyboard or touch.
    private func showDestinations() {
        guard verticalTabs, tabsCollapsed, presentedViewController == nil,
              let nav = selectedViewController as? UINavigationController,
              let page = nav.topViewController as? DashboardHost,
              let source = page.toolbarItems?.first(where: { $0.accessibilityIdentifier == "forge.showTabs" }) else { return }
        let picker = TabPicker(tabs: nativeTabs, active: selectedIndex,
                               badges: (viewControllers ?? []).map { $0.tabBarItem.badgeValue },
                               shortcuts: nativeTabs.indices.map(tabShortcuts)) { [weak self] index in
            self?.afterPicker { [weak self] in self?.selectTab(index) }
        }
        let host = UIHostingController(rootView: picker)
        host.view.backgroundColor = .clear
        host.modalPresentationStyle = .popover
        host.preferredContentSize = host.sizeThatFits(in: CGSize(width: 248, height: view.bounds.height * 0.8))
        guard let popover = host.popoverPresentationController else { return }
        popover.sourceItem = source
        popover.permittedArrowDirections = [.left, .right]
        popover.delegate = self
        destinationPicker = host
        present(host, animated: !UIAccessibility.isReduceMotionEnabled)
    }

    func adaptivePresentationStyle(for controller: UIPresentationController,
                                   traitCollection: UITraitCollection) -> UIModalPresentationStyle { .none }

    fileprivate func updateNativeToolbar(_ page: DashboardHost, animated: Bool = false) {
        guard let nav = page.navigationController, nav.topViewController === page else { return }
        let items = page.commands
        let hasBack = (items.first as? PageToolbar.Item)?.symbol == "chevron.backward"
        let lead = hasBack ? 1 : 0
        var commands = Array(items.prefix(lead)) + PageToolbar.visibleItems(Array(items.dropFirst(lead)))
        if tabsCollapsed && nav === selectedViewController {
            let tabs = PageToolbar.button("Show tabs", destinationSymbol(for: page.address)) { [weak self] in
                self?.showDestinations()
            }
            tabs.accessibilityIdentifier = "forge.showTabs"
            tabs.sharesBackground = false
            tabs.menu = UIMenu(children: nativeTabs.enumerated().map { index, tab in
                UIAction(title: tab.text, image: UIImage(systemName: ScreenView.symbol(tab.symbol)),
                         state: index == selectedIndex ? .on : .off) { [weak self] _ in
                    self?.selectTab(index)
                }
            })
            tabs.accessibilityValue = page.primary?.heading ?? nav.tabBarItem.title
            tabs.accessibilityHint = "Shows all Forge destinations"
            let count = viewControllers?.compactMap { $0.tabBarItem.badgeValue.flatMap(Int.init) }.max() ?? 0
            if count > 0 { tabs.badge = .count(count) }
            tabs.tintColor = view.tintColor
            commands.append(tabs)
        }
        place(commands, on: page, in: nav, back: nav.viewControllers.count > 1, adaptive: true, animated: animated)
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
                       back: Bool, adaptive: Bool, animated: Bool = false) {
        // On Duo keep the page actions reachable. UIKit folds the tabs into
        // one expandable button when space in the vertical bar runs short.
        content.navigationItem.verticalBarCompressionBehavior = .prefersBarItems
        let page = content as? DashboardHost
        // A native page's navigation bar also carries its title, so it shows
        // there even with no commands.
        let above = adaptive && commandsAbove && (!items.isEmpty || page != nil)
        page?.showHeader(above: above)
        // A root page's own Back leads the bar, where a pushed page has UIKit's.
        let first = items.first as? PageToolbar.Item
        let lead = page != nil && above && nav.viewControllers.count == 1 && first?.symbol == "chevron.backward" ? first : nil
        let left = page == nil ? nil : content.navigationItem.leftBarButtonItem
        let right = content.navigationItem.rightBarButtonItems ?? []
        let bottom = content.toolbarItems ?? []
        let settled = above ? bottom.isEmpty && (left != nil) == (lead != nil) : (!adaptive || right.isEmpty) && left == nil
        let installed = above ? [left].compactMap({ $0 }) + right.reversed() : bottom
        if !settled || !PageToolbar.adopt(items, onto: installed) {
            for item in items { item.visibilityPriority = .high }
            // A bar item can belong to only one bar. Detach from the old one
            // before installing on the new one, including the return to the side.
            if above {
                content.setToolbarItems(nil, animated: false)
                if page != nil { content.navigationItem.leftBarButtonItem = lead }
                content.navigationItem.rightBarButtonItems = Array(items.dropFirst(lead == nil ? 0 : 1).reversed())
            } else {
                if left != nil { content.navigationItem.leftBarButtonItem = nil }
                if adaptive { content.navigationItem.rightBarButtonItems = nil }
                content.setToolbarItems(items, animated: animated)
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

    private func settingsView(_ live: LiveStore, address: String?, pushed: Bool = false) -> SettingsView {
        return SettingsView(draft: live.settings, tokens: live.tokens, live: live,
                    address: address, pushed: pushed, close: nativePath == nil ? nil : { [weak self] in self?.back() },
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
    private func showNative(_ path: String, initial: [String: String] = [:], replacing: Bool = false,
                            fromListPane: Bool = false) {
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
        let first = nativePath == nil
        if first {
            resetTabs()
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
        let opensTab = !isDetail && nativeTabs[owner].route == base
        let index = first || opensTab ? owner : selectedIndex
        if selectedIndex != index { selectedIndex = index }
        guard let nav = selectedViewController as? UINavigationController else { return }
        let previous = nav.topViewController as? DashboardHost
        let sibling = fromListPane && subject != nil && previous != nil
        // A link back to an open destination should unwind to the existing
        // page, keeping its draft, filters and scroll position intact.
        if !first && !replacing && !sibling && initial.isEmpty,
           let existing = nav.viewControllers.last(where: { ($0 as? DashboardHost)?.address == path }) as? DashboardHost {
            if existing === previous { restore(existing) }
            else { nav.popToViewController(existing, animated: !UIAccessibility.isReduceMotionEnabled) }
            return
        }
        let rootVisit = opensTab && initial.isEmpty
        let push = !rootVisit && !sibling && previous != nil && previous?.address != path && !replacing
        nativePath = path
        currentTab = nativeTabs[index].route
        func mounted<Content: View>(_ view: Content) -> DashboardHost {
            let badges = ["/", "/controls"].contains(entry.route) ? nil : dashboardEntries.first { $0.route == "/controls" }
            let content = DashboardContent(live: live, badgeEntry: badges, settings: entry.route == "/settings", countsChanged: { [weak self] counts in
                guard let self, self.live === live, self.nativePath != nil else { return }
                self.updateBadges(self.nativeTabs.map { counts[$0.route] ?? 0 })
            }, content: view)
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
            host.chrome = chrome
            host.address = path
            host.navigationItem.verticalBarCompressionBehavior = .prefersBarItems
            host.navigationItem.backButtonDisplayMode = .minimal
            return host
        }
        let root: DashboardHost
        if entry.route == "/settings" {
            let isPushed = push || (!rootVisit && nav.viewControllers.count > 1)
            root = mounted(LiveSettingsView(live: live, view: settingsView(live, address: path, pushed: isPushed))
                .onReceive(live.settings.requiresDashboard) { [weak self] in
                    guard let self, self.live === live, let current = self.nativePath,
                          current.hasPrefix("/settings") || current.hasPrefix("/sources?view=") else { return }
                    self.rollback(current)
                })
        } else {
            let list = ["/queue", "/runs", "/cleanup", "/sources"].contains(entry.route)
            let tabTitle = ["/sources", "/queue"].contains(entry.route) ? nativeTabs[owner].text : nil
            var screen = screenView(entry, live: live, run: subject, address: list || subject != nil ? path : nil, titleOverride: tabTitle)
            screen.initialStart = initial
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
                let filters = (parts?.percentEncodedQueryItems ?? []).filter { $0.name.removingPercentEncoding != "ticket" }
                if !filters.isEmpty { parentAddress.percentEncodedQueryItems = filters }
                var companion = screenView(parent, live: live, address: parentAddress.string, fromListPane: true)
                companion.standalone = true
                companion.systemBars = true
                companion.companion = true
                companion.queue = parent.route == "/queue"
                host.companion = companion
            }
            root = mounted(host)
        }
        if rootVisit {
            nav.setViewControllers([root], animated: false)
        } else if push {
            nav.pushViewController(root, animated: !UIAccessibility.isReduceMotionEnabled)
        } else if !sibling {
            nav.setViewControllers(Array(nav.viewControllers.dropLast()) + [root], animated: false)
        }
        if let url = dashboard.localPage(path) { rememberPage(url) }
        scheduleCollapse()
        live.select(.init(sections: [.upNext, .epics, .sessionTickets]))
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
        scheduleCollapse()
        updateNativeToolbar(page)
        rememberPage(dashboard.localPage(page.address))
    }

    private func rollback(_ path: String) {
        let url = dashboard.localPage(path) ?? dashboard.resolve(nil, restoring: lastPage)
        warming?.cancel()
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
                showNative(path, replacing: replace, fromListPane: fromListPane)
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

    // Once the first useful page is ready, prepare the two heavy lists serially.
    // These are read-only previews. A visit always validates with a fresh read.
    private func prepareLists(after route: String, live: LiveStore) {
        guard warming == nil, self.live === live, nativePath != nil,
              !ProcessInfo.processInfo.isLowPowerModeEnabled else { return }
        let entries = [queueEntry, listEntry].compactMap { $0 }.filter { $0.route != route && ["/queue", "/runs"].contains($0.route) }
        warming = Task(priority: .utility) { [weak self] in
            for entry in entries {
                guard let self, self.live === live, !Task.isCancelled, self.nativePath != nil,
                      live.connection != .offline else { return }
                let path = live.tabAddress(entry.route, dashboard: dashboard)
                if self.nativePath == path { continue }
                let address = URLComponents(string: path)?.percentEncodedQuery ?? ""
                var input = ["address": address, "offset": "0"]
                if entry.route == "/queue" {
                    input.merge(ScreenView.queueOptions(live.startDraft)) { _, new in new }
                    input.merge(live.requestInput(overview: false)) { _, new in new }
                    input["expanded"] = ""
                }
                do { _ = try await live.screen(entry, input: input) }
                catch LiveError.revoked {
                    guard !Task.isCancelled, self.live === live else { return }
                    await self.endSession()
                    return
                } catch { return }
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
                            titleOverride: String? = nil, fromListPane: Bool = false) -> ScreenView {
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
                if let run, page.layout != "detail" || (page.state != "error" && page.head?.id != run) { throw LiveError.missing }
                self?.prepareLists(after: entry.route, live: live)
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
            self.follow(path, copy: copy, fromListPane: fromListPane)
        }, close: close, preview: { [weak self] input in
            live.preview(entry.route, input: self?.normalizedScreenInput(entry, run: run, input: input) ?? (run.map { ["id": $0] } ?? input))
        }, inline: run != nil, address: address, live: live, saved: savedViews[entry.route] ?? Screen.ListState(), save: { [weak self] state, apply in
            guard let self, self.live === live, let query = state.address else { return }
            self.savedViews[entry.route] = state
            if self.nativePath != nil || entry.route != "/queue" { self.savedViews[entry.route]?.finish() }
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

    private func selectTab(_ index: Int) {
        guard let live, nativePath != nil, nativeTabs.indices.contains(index) else { return }
        let route = nativeTabs[index].route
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
        let shortcuts = tabShortcuts(index)
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
            UIMenu(children: shortcuts.map { action in
                UIAction(title: action.title, image: UIImage(systemName: action.symbol)) { _ in action.perform() }
            })
        }
    }

    private func afterPicker(_ action: @escaping () -> Void) {
        guard let destinationPicker else { action(); return }
        destinationPicker.dismiss(animated: !UIAccessibility.isReduceMotionEnabled, completion: action)
    }

    private func tabShortcuts(_ index: Int) -> [TabPicker.Shortcut] {
        let tab = nativeTabs[index]
        guard let url = dashboard.localPage(tab.route) else { return [] }
        var actions: [TabPicker.Shortcut] = [
            .init(title: "Open " + tab.text, symbol: "arrow.right") { [weak self] in
                self?.afterPicker { [weak self] in self?.selectTab(index) }
            },
            .init(title: "Open in browser", symbol: "safari") { UIApplication.shared.open(url) },
            .init(title: "Copy link", symbol: "link") { UIPasteboard.general.url = url }
        ]
        if tab.route == "/controls" {
            let more = [dashboardEntries.first { $0.route == "/activity" }, storageEntry, settingsEntry].compactMap { $0 }
            actions += more.map { entry in
                TabPicker.Shortcut(title: entry.text, symbol: ScreenView.symbol(entry.symbol)) { [weak self] in
                    self?.afterPicker { [weak self] in self?.showNative(entry.route) }
                }
            }
        }
        return actions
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

    func tabBarController(_ tabBarController: UITabBarController, animationControllerForTransitionFrom fromVC: UIViewController,
                          to toVC: UIViewController) -> UIViewControllerAnimatedTransitioning? {
        nativePath == nil ? nil : TabSwitch()
    }

    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        if nativePath != nil { selectTab(selectedIndex); scheduleCollapse(); return }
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
        var changed = false
        for (count, controller) in zip(counts, viewControllers ?? []) {
            let badge = count > 0 ? String(count) : nil
            if controller.tabBarItem.badgeValue != badge {
                controller.tabBarItem.badgeValue = badge
                changed = true
            }
        }
        if changed && tabsCollapsed,
           let page = (selectedViewController as? UINavigationController)?.topViewController as? DashboardHost {
            updateNativeToolbar(page)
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
        if let content = unavailableView as? UIContentUnavailableView {
            content.configuration = unavailableScreen(retrying: true)
        } else if checking, let status = live?.lastKnownStatus {
            unavailable(url, retrying: true, cachedStatus: status)
        }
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

    private func unavailable(_ url: URL?, message: String? = nil, retrying: Bool = false, cachedStatus: String? = nil) {
        filterSheet?.dismiss(animated: true)
        screenSheet?.dismiss(animated: true)
        // Retry only a page GET. Action requests and sign-in callbacks belong to their original attempts.
        retryURL = dashboard.resolve(url)
        let screen: UIView
        if checking, let status = cachedStatus ?? live?.lastKnownStatus {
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
