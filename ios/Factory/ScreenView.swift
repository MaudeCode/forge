import FactoryCore
import SwiftUI

// Match the dashboard’s brief() and compactIn(). Update only at the next
// boundary of the unit actually visible in the label.
extension Date {
    func forgeAge(at now: Date, countdown: Bool = false) -> (label: String, next: TimeInterval?) {
        let delta = timeIntervalSince(now)
        if countdown && delta <= 0 { return ("now", nil) }
        let seconds = max(0, countdown ? delta : -delta)
        let (size, unit): (Double, String) = switch seconds {
        case 86400...: (86400, "d")
        case 3600...: (3600, "h")
        case 60...: (60, "m")
        default: (1, "s")
        }
        let label = (countdown ? "in " : "") + String(Int(seconds / size)) + unit
        let remainder = seconds.truncatingRemainder(dividingBy: size)
        return (label, countdown ? remainder : size - remainder)
    }
}

// Only the timestamp needs a clock. Never invalidate a list or refetch a
// screen when the displayed unit rolls over.
struct ForgeTime: View {
    let date: Date
    var countdown = false
    var prefix = ""
    var suffix = ""
    @State private var now = Date.now

    var body: some View {
        let exact = date.formatted(date: .abbreviated, time: .standard)
        Text(verbatim: prefix + date.forgeAge(at: now, countdown: countdown).label + suffix)
            .monospacedDigit()
            .accessibilityValue(exact)
            .help(exact)
            .task(id: date) {
                while !Task.isCancelled {
                    now = .now
                    guard let delay = date.forgeAge(at: now, countdown: countdown).next else { break }
                    do { try await Task.sleep(for: .seconds(max(0.05, delay + 0.01))) }
                    catch { return }
                }
            }
    }
}

// Keep the hold on the list when headers are recycled. Measure the finger
// and every header in the same scroll view, including on an unfolded Duo.
private struct ReorderPress: UIViewRepresentable {
    typealias Update = (String, UIGestureRecognizer.State, CGFloat) -> Void

    @MainActor final class Headers: NSObject, UIGestureRecognizerDelegate {
        let views = NSHashTable<Marker>.weakObjects()
        private var source: String?
        private var update: Update?
        lazy var press: UILongPressGestureRecognizer = {
            let press = UILongPressGestureRecognizer(target: self, action: #selector(held))
            press.minimumPressDuration = 0.4
            press.delegate = self
            return press
        }()
        var scroll: UIScrollView? { press.view as? UIScrollView }
        private var grabOffset: CGFloat = 0

        // Open the gap as the lifted centre enters a neighbour, before the
        // two labels overlap completely. Only cross in the travel direction
        // so a neighbour sliding into the old gap cannot undo the move.
        func crossed(by source: String, in order: [String], y: CGFloat, down: Bool) -> String? {
            guard let scroll, let start = order.firstIndex(of: source) else { return nil }
            let position = y + scroll.bounds.minY
            var end = start
            for view in views.allObjects where view.window != nil && view.isDescendant(of: scroll) {
                guard let index = order.firstIndex(of: view.name) else { continue }
                let frame = view.convert(view.bounds, to: scroll)
                if down && index > end && frame.minY <= position { end = index }
                if !down && index < end && frame.maxY >= position { end = index }
            }
            return start == end ? nil : order[end]
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let marker = views.allObjects.first(where: {
                $0.window != nil && $0.bounds.contains(gestureRecognizer.location(in: $0))
            }) else { return false }
            grabOffset = marker.bounds.midY - gestureRecognizer.location(in: marker).y
            source = marker.name
            update = marker.update
            return true
        }

        @objc func held(_ press: UILongPressGestureRecognizer) {
            guard let source else { return }
            if let scroll {
                let y = press.location(in: scroll).y - scroll.bounds.minY + grabOffset
                update?(source, press.state, y)
            }
            if press.state != .began && press.state != .changed {
                self.source = nil
                update = nil
            }
        }
    }

    final class Marker: UIView {
        var name = ""
        var action: (() -> Void)?
        var update: Update?
        weak var headers: Headers?

        @objc func tapped() { action?() }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil, let headers else { return }
            var parent = superview
            while let view = parent, !(view is UIScrollView) { parent = view.superview }
            if let parent, parent !== headers.scroll { parent.addGestureRecognizer(headers.press) }
        }
    }

    let headers: Headers
    let name: String
    let tap: () -> Void
    let update: Update

    func makeUIView(context: Context) -> Marker {
        let marker = Marker()
        marker.headers = headers
        let tap = UITapGestureRecognizer(target: marker, action: #selector(Marker.tapped))
        tap.require(toFail: headers.press)
        marker.addGestureRecognizer(tap)
        return marker
    }

    func updateUIView(_ view: Marker, context: Context) {
        view.name = name
        view.action = tap
        view.update = update
        headers.views.add(view)
    }
}

struct ScreenView: View {
    let title: String
    let load: ([String: String]) async throws -> Screen
    var follow: (String, Bool) -> Void
    var close: () -> Void
    var preview: ([String: String]) -> Screen? = { _ in nil }
    var opening: Screen.Row?
    var offline = false
    var recovery = 0
    var standalone = false
    var systemBars = false
    var companion = false
    var activeDetailID: String?
    var toggleList: (() -> Void)?
    var closeInspector: (() -> Void)?
    var listHidden = false
    var jobs = [String: LiveValue]()
    var back = false
    var compose, summary: (() -> Void)?
    var inline = false
    var address: String?
    var start: LiveStore?
    var queue = false
    var dashboardRoute: String?
    var paletteColors: [String: UIColor] = [:]
    var initialStart = [String: String]()
    var showRepairs: ((Workflow.ID?) -> Void)?
    var openDetail: ((String, [String: String]) -> Void)?
    var reviewStart: ([String: String]) -> Void = { _ in }
    var account: (String, String) -> Void = { _, _ in }
    var badges: ([String: Int]?) -> Void = { _ in }
    var operations: [LiveOperation] = []
    var link: String?
    var investigate = false
    var catalog = LiveStamp()
    var snapshot: LiveState?
    private var observedValues: LiveStamp {
        guard let snapshot, let fields = page?.observedFields else { return catalog }
        return snapshot.stamp(for: fields)
    }
    var live: LiveStore?
    var revision = 0
    var saved = Screen.ListState()
    var save: (Screen.ListState, Bool) -> Void = { _, _ in }
    var browser: (String) -> Void = { _ in }
    var session: (String) -> Void = { _ in }
    var cleanupAction: (Screen.Cleanup) async throws -> Void = { _ in throw LiveError.unavailable }
    var storageCommand: (String) -> Void = { _ in }
    var thread: (String) -> Void = { _ in }
    var ticketAction: (Screen.Command) -> Void = { _ in }
    var copyLinks: ([String]) -> Void = { _ in }

    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .footnote) private var markSize: CGFloat = 13
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var displayScale
    @Environment(\.toolbarPosture) private var toolbarPosture
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase
    @State private var page: Screen?
    @State private var failed = false
    @State private var cached: Screen?
    private func reconcile(_ state: inout Screen.ListState, with screen: Screen, address: String) {
        state.reconcile(screen, address: address, sectionFolds: live?.sectionFolds(in: screen) ?? [:])
    }

    mutating func seedPreview(_ prepared: Screen) {
        _cached = State(initialValue: prepared)
        if prepared.layout == "list" {
            var initial = Screen.ListState()
            reconcile(&initial, with: prepared, address: address.flatMap { URLComponents(string: $0)?.percentEncodedQuery } ?? "")
            _list = State(initialValue: initial)
        }
    }

    @State private var completedRead: Int?
    @State private var renderedStamp: LiveStamp?
    @State private var refreshed: ContinuousClock.Instant?
    @State private var readAt: Date?
    @State private var reading: Int?
    @State private var pendingSection: String?
    @State private var refreshing: CheckedContinuation<Void, Never>?
    @State private var feedback: String?
    @State private var liveDirty = false
    @State private var settling: Task<Void, Never>?
    private var readOnly: Bool { standalone && (failed || offline || (cached != nil && page == nil)) }
    @State private var applied = [String: String]()
    @State private var draft = [String: String]()
    @AppStorage("forgeEpicPlanOrder") private var planOrder = false
    @State private var request = 0
    @State private var review: Screen.Decision?
    @State private var reviewInput = [String: String]()
    @State private var runChoices = [String: String]()
    @State private var revisedStart: Screen?
    @State private var reviewRequest: UUID?
    @State private var reviewError: String?
    @State private var editingStart = false
    @State private var enteringTickets = false
    @State private var problem: String?
    @State private var refusal: String?
    @State private var success: String?
    @State private var changing: String?

    @State private var pending: Alert?
    @State private var inspection: UUID?
    @State private var checkingRow: String?
    @State private var checking: Task<Void, Never>?
    @State private var reviewing = false
    @State private var showingFilters = false
    @State private var editing = false
    @State private var queueParent: Screen.ListState?
    @State private var sectionLists = [String: Screen.ListState]()
    @State private var switcher: [Screen.Destination]?
    @State private var queueDraft = [String: String]()
    @State private var moving: String?
    @State private var recovered = Set<UUID>()
    @State private var progress: String?
    @State private var wideRows = false
    @State private var expandedProviders = Set<String>()
    @State private var scrolling = false
    @State private var refreshAfterScroll = false
    @State private var focusedSection: String?
    var epicProjectOrder = [String]()
    @State private var reorderHandles = ReorderPress.Headers()
    @State private var dragY: CGFloat = 0
    @State private var previewOrder: [String]?
    @State private var draggedProject: String?
    @State private var list = Screen.ListState()

    private static let symbols = NSCache<NSString, NSNumber>()

    static func symbol(_ name: String?, fallback: String = "ellipsis.circle") -> String {
        guard let name, name.utf8.count <= 80 else { return fallback }
        if let known = symbols.object(forKey: name as NSString) { return known.boolValue ? name : fallback }
        let valid = UIImage(systemName: name) != nil
        symbols.countLimit = 256
        symbols.setObject(NSNumber(value: valid), forKey: name as NSString)
        return valid ? name : fallback
    }

    static func notice(_ text: String, symbol icon: String? = nil) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: symbol(icon, fallback: "info.circle")).accessibilityHidden(true)
            Text(verbatim: text).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var overview: Bool { dashboardRoute == "/" || dashboardRoute == "/controls" }
    private var store: LiveStore? { queue || overview ? live : start }
    private var iconStore: LiveStore? { live ?? start }

    private var pagePath: String? {
        if queue, let query = applied["address"] { return "/queue" + (query.isEmpty ? "" : "?" + query) }
        guard let page, page.filters != nil else { return address ?? page.flatMap { Dashboard.isPagePath($0.route) ? $0.route : nil } }
        let query = list.address ?? ""
        return page.route + (query.isEmpty ? "" : "?" + query)
    }

    var body: some View {
        VStack(spacing: 0) {
            ScreenHeader(heading: heading, actions: headerActions, scene: page?.route ?? dashboardRoute ?? "",
                         commands: systemBars ? toolbarItems : nil, companion: companion, showsArtwork: !showingEpic && !editingQueue,
                         title: barTitle, section: currentSection?.text)
            if let selection = page?.selection, list.selecting {
                HStack {
                    target(Text("\(list.selected.count) selected").font(.subheadline.weight(.semibold).monospacedDigit()), selection.menu)
                    Spacer()
                    if !systemBars { buttons(selection.menu) }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(Color(uiColor: FactoryScene.canvas).overlay(Color.accentColor.opacity(list.selected.isEmpty ? 0 : 0.10)))
                .overlay(alignment: .bottom) { Divider() }
                .labelStyle(.iconOnly)
            }
            if inspection != nil {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Checking worktrees").font(.subheadline)
                    Spacer()
                    Button { cancelInspection() } label: {
                        Image(systemName: "xmark.circle")
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Cancel the check")
                    .help("Cancel the check")
                }
                .padding(.leading, 16).padding(.trailing, 4)
                .background(Color(uiColor: FactoryScene.canvas))
                .overlay(alignment: .bottom) { Divider() }
            }
            ZStack {
                if let visible = page ?? cached { contents(visible) }
                else if failed {
                    ContentUnavailableView {
                        Label("Couldn’t load this page", systemImage: "wifi.exclamationmark")
                    } description: {
                        Text("Try again or open this page in your browser.")
                    } actions: {
                        Button("Retry", systemImage: "arrow.clockwise") { reload() }
                            .labelStyle(.iconOnly)
                            .buttonStyle(.borderedProminent)
                            .buttonBorderShape(.circle)
                            .controlSize(.large)
                            .help("Retry")
                        if let path = pagePath ?? dashboardRoute {
                            Button("Open in browser", systemImage: "safari") { browser(path) }
                                .labelStyle(.iconOnly).help("Open in browser")
                        }
                    }
                } else if let opening {
                    VStack(alignment: .leading, spacing: 14) {
                        content(opening)
                        pagePlaceholder
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(16)
                } else { pagePlaceholder }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipped()
            .animation(reduceMotion || !queue ? nil : .easeOut(duration: 0.24), value: destination)
        }
        .overlay(alignment: .top) {
            if let message = refusal ?? problem ?? success {
                let isError = refusal != nil || problem != nil
                HStack(spacing: 8) {
                    Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        .foregroundStyle(isError ? Color.orange : Self.runningColor)
                        .accessibilityHidden(true)
                    Text(verbatim: message)
                        .font(.subheadline.weight(.medium))
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityLabel(message)
                    Spacer(minLength: 4)
                    Button { refusal = nil; problem = nil; success = nil } label: {
                        Image(systemName: "xmark")
                            .font(.footnote.weight(.semibold))
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Dismiss message")
                    .help("Dismiss message")
                }
                .padding(.leading, 16).padding(.trailing, 4)
                .padding(.vertical, 4)
                .background(.regularMaterial)
                .background((isError ? Color.orange : Self.runningColor).opacity(0.12))
                .clipShape(RoundedRectangle(cornerRadius: 14)).padding(.horizontal, 12).padding(.top, 6)
            }
            if let feedback {
                ProgressView(feedback).padding(12).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))
                    .padding(.top, 6).allowsHitTesting(false)
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let views = (page ?? cached)?.mobileOrigins ?? switcher, !showingEpic, !editingQueue, !list.selecting {
                ForgeSections(items: views, selected: pendingSection ?? destination, title: { $0.text }, count: { $0.count }, choose: choose)
                    .opacity(draggedProject == nil ? 1 : 0)
                    .animation(.easeOut(duration: 0.15), value: draggedProject != nil)
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if standalone, failed, !offline, page != nil || cached != nil {
                ConnectionToast { reload() }
            }
        }
        .onChange(of: recovery) { previous, _ in
            guard standalone, !offline, failed || (previous != 0 && page != nil),
                  !editingQueue, review == nil, pending == nil, !reviewing, inspection == nil else { return }
            reload()
        }
        .alert(isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } })) {
            pending ?? Alert(title: Text("Unavailable"))
        }
        .sheet(isPresented: $showingFilters) {
            if let form = page?.filters {
                FilterSheet(form: form) { current, values, search, apply in
                    try await edit(current, values: values, search: search, apply: apply)
                }
                .presentationDetents(FilterSheet.needsFullHeight(form, accessibilitySize: typeSize.isAccessibilitySize) ? [.large] : [.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
        .background(Color(uiColor: FactoryScene.canvas))
        .environment(\.openURL, OpenURLAction { _ in .discarded })
        .transaction { if reduceMotion { $0.disablesAnimations = true } }
        .sheet(item: $review) { decision in startReview(decision) }
        .task(id: success) {
            guard success != nil else { return }
            do { try await Task.sleep(for: .seconds(4)); success = nil } catch {}
        }
        .task(id: providerIDs.isEmpty ? nil : store?.state.stamp(for: ["models"])) {
            await store?.resolveProviders(providerIDs)
        }
        .onChange(of: recovery) { _, _ in
            guard !providerIDs.isEmpty else { return }
            Task { await store?.resolveProviders(providerIDs) }
        }
        .onChange(of: draft) { old, next in
            if old.isEmpty && !initialStart.isEmpty { return }
            if page?.form?.id == "journal", let kind = next["kind"], old["kind"] != nil, old["kind"] != kind {
                applied["kind"] = kind
                reload()
            }
            if page?.form?.id == "triage", let value = next["reserve"], old["reserve"] != nil, old["reserve"] != value {
                applied["reserve"] = value
                reload()
            }
            if page?.form?.id == "appearance" {
                for key in ["appearance", "palette"] {
                    if let value = next[key], old[key] != nil, old[key] != value { account(key, value) }
                }
            }
            if usesStartMenu, page != nil, let live {
                let preferences = Self.startOptions(draft)
                live.rememberStart(live.startDraft.merging(preferences) { _, new in new })
            }
            if page != nil, let start {
                if link == nil { start.rememberStart(startInput) }
                else {
                    let defaults = Self.startOptions(draft)
                    start.rememberStart(start.startDraft.merging(defaults) { _, new in new })
                }
            }
        }
        .onChange(of: observedValues) { old, _ in
            if snapshot != nil && old.isEmpty { return }
            if scrolling { refreshAfterScroll = true }
            else { refreshLivePage() }
        }
        .onChange(of: draggedProject) { _, project in
            if project == nil && refreshAfterScroll {
                refreshAfterScroll = false
                refreshLivePage()
            }
        }
        .onChange(of: operations) { old, new in
            guard review == nil, pending == nil, !reviewing else { return }
            if overview, page != nil, old != new { refreshLivePage(); return }
            // A start that succeeds leaves the list.
            if page != nil, old.contains(where: { op in
                guard let now = new.first(where: { $0.id == op.id }) else { return true }
                return now.dismissible && now.state != op.state
            }) { reload() }
        }
        .onChange(of: phase) { _, next in if !standalone && next == .active { reload() } }
        .onChange(of: revision) { _, _ in if inspection == nil { reload() } }
        .onChange(of: toolbarPosture?.ticketRevision) { _, _ in
            if page?.route == "/ticket" { reload() }
        }
        .onAppear {
            // A retained tab may have missed an edit in another tab. Only
            // the shared preferences follow it, never the ticket or answer.
            guard standalone, let store, let form = page?.form,
                  (queue && ["options", "epic"].contains(form.id)) || (start != nil && link == nil),
                  review == nil else { return }
            let preferences = Self.startOptions(store.startDraft)
            if !preferences.isEmpty { draft.merge(preferences) { _, new in new } }
        }
        .onDisappear {
            draggedProject = nil
            previewOrder = nil
            finishRefresh()
            if refreshAfterScroll || settling != nil || liveDirty { completedRead = nil }
            refreshAfterScroll = false
            scrolling = false
            settling?.cancel()
            settling = nil
            if overview { badges(nil) }
            cancelInspection()
            if !inspectingFolder && !planEditor && (page?.filters != nil || queue) { save(queueParent ?? list, false) }
        }
        .task(id: request) { await readPage() }
    }

    private func readPage() async {
        // UIKit retains each tab's host. Reappearing is not a refresh.
        // Live invalidations, explicit refresh and filter changes advance request.
        if standalone, completedRead == request, let refreshed, !failed,
           refreshed.duration(to: .now) < .seconds(30) {
            // A retained tab can miss live updates while it is offscreen.
            // Keep the rows visible while the normal refresh catches up.
            if let renderedStamp, renderedStamp != observedValues { refreshLivePage() }
            return
        }
        // Live changes that arrive during this read wait for it, then
        // share one follow-up read.
        let current = request
        reading = current
        defer {
            if reading == current {
                reading = nil
                if request == current {
                    feedback = nil
                    pendingSection = nil
                    changing = nil
                    finishRefresh()
                }
                if liveDirty, !Task.isCancelled {
                    liveDirty = false
                    refreshLivePage()
                }
            }
        }
        do {
            if page == nil, request == 0, let address, !inline {
                let query = URLComponents(string: address)?.percentEncodedQuery ?? ""
                if saved.address == query { list = saved }
                if queue, let id = queryValue("open", in: query) { list.expanded = [id] }
                applied = ["address": query, "offset": String(list.offset)]
                if inspectingFolder || planEditor { applied.merge(initialStart) { _, new in new } }
            }
            var input = request == 0 ? applied.merging(initialStart) { _, new in new } : applied
            let requested = store != nil && input.removeValue(forKey: "review") != nil
            if queue {
                input = queueInput(input)
                input["expanded"] = list.expanded.sorted().joined(separator: ",")
            }
            if let start {
                let base = request == 0 && !initialStart.isEmpty ? [:] : draft.isEmpty ? start.startDraft : startInput
                input = base.merging(input) { _, new in new }
                if let link {
                    if draft.isEmpty { input = Self.startOptions(input) }
                    input["link"] = link
                    if investigate { input["investigate"] = link }
                }
            }
            if let store {
                input.merge(store.requestInput(overview: overview)) { _, new in new }
                if requested { input["review"] = "yes" }
                if !queue { applied = [:] }
            }
            if standalone, page == nil, !requested, pendingSection == nil {
                cached = preview(input) ?? cached
                if let cached, cached.layout == "list" {
                    reconcile(&list, with: cached, address: input["address"] ?? "")
                }
            }
            if requested { feedback = "Preparing review" }
            let sentDraft = draft
            let baseline = live?.state ?? snapshot
            var result = try await load(input)
            // Revalidate the visible depth without briefly replacing the list
            // with just its first batch during a background refresh.
            if !inspectingFolder, let old = page?.pagination, old.offset == 0,
               (list.address ?? "") == (input["address"] ?? "") {
                let depth = old.next ?? old.total
                while let cursor = result.pagination?.next, cursor < depth {
                    try Task.checkCancellation()
                    result = try await appendBatch(to: result, input: input)
                }
            }
            try Task.checkCancellation()
            guard current == request, store != nil || input == applied else { return }
            // Editing continues through a refresh. Never install a review,
            // answer or form for input the user has since changed.
            if (start != nil || (queue && requested)) && draft != sentDraft {
                liveDirty = true
                return
            }
            if standalone, result.route == "/sources", let first = result.views?.first,
               first.id == "discovery", first.address == "/sources?view=discovery" {
                follow(first.address, false)
                return
            }
            if queue {
                if result.form?.id == "start" {
                    queueDraft = ["hold": result.hold ?? "", "numbering": result.numbering ?? ""]
                } else {
                    queueDraft = [:]
                    if result.form?.id != "plan" { applied = ["address": applied["address"] ?? ""] }
                }
            }
            let tab = draft["tab"]
            applied["refresh"] = nil
            var updated = result.form?.initial ?? [:]
            if queue, page?.form?.id == result.form?.id, !requested {
                for (key, value) in draft where sentDraft[key] != value && updated[key] != nil {
                    updated[key] = value
                }
            }
            if result.route == "/ticket", let tab { updated["tab"] = tab }
            if draft != updated { draft = updated }
            if queue && showingEpic && result.filters == nil {
                let members = list.folded.filter { $0.hasPrefix("members.") }
                reconcile(&list, with: result, address: applied["address"] ?? "")
                list.folded.formUnion(members)
            }
            if !queue || result.filters != nil || result.views != nil && !showingEpic && !editingQueue {
                var query = applied["address"] ?? ""
                let opened = queue ? queryValue("open", in: query) : nil
                if opened != nil {
                    var parts = URLComponents(string: "/queue?" + query)
                    let remaining = parts?.queryItems?.filter { $0.name != "open" }
                    parts?.queryItems = remaining
                    query = parts?.percentEncodedQuery ?? ""
                    applied["address"] = query
                }
                let foldedMembers = list.folded.filter { $0.hasPrefix("members.") }
                reconcile(&list, with: result, address: query)
                if showingEpic { list.folded.formUnion(foldedMembers) }
                if queue, let origin = queryValue("origin", in: query) {
                    let failures = operations.filter { $0.origin == origin && $0.needsAttention && !recovered.contains($0.id) }
                    list.recover(Set(failures.map(\.subjectID)), in: result.selection?.ids ?? [])
                    recovered.formUnion(failures.map(\.id))
                }
                if let opened {
                    list.expanded = [opened]
                    if let group = result.sections.first(where: { $0.rows.contains { $0.id == "epic:" + opened } }) {
                        list.folded.remove(group.id)
                    }
                }
                if queue, !planEditor, opened != nil || request > 0 { save(list, true) }
            }
            if page == nil, standalone, showingEpic {
                for key in ["needs", "working", "held", "next", "done"] {
                    let id = "members." + key
                    if live?.folded(result.route + ":" + id) ?? (key == "done") { list.folded.insert(id) }
                }
            }
            if let id = focusedSection, !result.sections.contains(where: { $0.id == id && !$0.visibleRows.isEmpty }) {
                focusedSection = nil
            }
            cached = nil
            failed = false
            completedRead = request
            renderedStamp = result.observedFields.flatMap { baseline?.stamp(for: $0) }
            refreshed = .now
            readAt = .now
            moreFailed = false
            page = result
            if let views = result.mobileOrigins, queue { switcher = views }
            if let counts = result.badges { badges(counts) }
            if requested && store != nil {
                reviewInput = input
                revisedStart = nil
                reviewError = nil
                editingStart = false
                reviewRequest = nil
                runChoices = Self.startOptions(updated)
                review = result.decision
            }
            if request == 0, result.route == "/start/new" { enteringTickets = updated["tickets"]?.isEmpty == false }
        } catch {
            guard !Task.isCancelled else { return }
            if case LiveError.missing = error { close() }
            else if case LiveError.revoked = error { close() }
            else {
                // A failed refresh must not replace good data with an error.
                // Never display another filter's rows under a new address.
                if pendingSection != nil, let visible = page ?? cached {
                    applied = ["address": list.address ?? ""]
                    if page == nil { cached = visible }
                    refusal = "Couldn’t open that section. Try again."
                    return
                }
                if !standalone || (applied["address"] ?? "") != (list.address ?? "") { page = nil }
                failed = true
            }
        }
    }

    // The decision is the server's reviewed snapshot. Only its presentation
    // changes here. Submitting must still use that exact page and revision.
    private func confirmStart(_ decision: Screen.Decision) {
        guard !editingStart, reviewRequest == nil, review != nil, let page = revisedStart ?? page,
              page.decision?.id == decision.id, let store, store.canWrite, !readOnly else { return }
        review = nil
        do {
            try store.enqueue(page)
            if standalone && start != nil { close(); return }
            if queue { applied = ["address": applied["address"] ?? ""]; list.finish() }
            else if link == nil { draft["tickets"] = "" }
            draft["answer"] = nil
            reload()
        } catch { problem = "Check the connection, ticket numbers and pending requests before starting again." }
    }

    private func startReview(_ original: Screen.Decision) -> some View {
        let decision = revisedStart?.decision ?? original
        let keys = decision.items.compactMap { $0.parameters["ticket"] }.filter { !$0.isEmpty }
        let one = keys.count == 1 ? keys.first : nil
        let ticket = one.flatMap { key -> String? in
            let row = page?.sections.lazy.flatMap(\.visibleRows).first { $0.key == key } ?? store?.summary(for: key)
            guard let row, row.text.hasPrefix(key + " · ") else { return nil }
            return String(row.text.dropFirst(key.count + 3))
        }
        let lines = decision.message.components(separatedBy: "\n")
        let subject = keys.isEmpty ? (decision.items.first?.parameters["epic"] != nil ? decision.title : "Next eligible ticket")
            : keys.joined(separator: ", ")
        let prefix = subject + " · "
        let model = lines.first.flatMap { $0.hasPrefix(prefix) ? String($0.dropFirst(prefix.count)) : nil }
        let notes = Array(lines.dropFirst(model == nil ? 0 : 1))
        let parameters = decision.items.first?.parameters
        let provider = parameters?["provider"] ?? "auto"
        let preset = parameters?["model"] ?? "auto"
        let driver = preset == "auto" ? provider : presetDrivers[preset]
        let bypass = notes.contains { $0.hasPrefix("Override ") }
        let large = typeSize.isAccessibilitySize || notes.count > 2 || keys.count > 1
        return ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(alignment: .center, spacing: 12) {
                    Image(systemName: "play.fill").font(.headline)
                        .foregroundStyle(.tint).frame(width: 40, height: 40)
                        .background(Color.accentColor.opacity(0.15), in: Circle())
                        .accessibilityHidden(true)
                    Text(verbatim: decision.title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                    Button("Cancel", systemImage: "xmark", role: .cancel) { review = nil }
                        .labelStyle(.iconOnly).buttonStyle(.glass).buttonBorderShape(.circle)
                        .controlSize(.large).keyboardShortcut(.cancelAction).help("Cancel")
                }
                if let ticket { Text(verbatim: ticket).font(.body.weight(.medium)) }
                if keys.count > 1 {
                    ForEach(keys, id: \.self) { key in
                        let row = page?.sections.lazy.flatMap(\.visibleRows).first { $0.key == key } ?? store?.summary(for: key)
                        Text(verbatim: row?.text ?? key).font(.subheadline.weight(.medium))
                    }
                } else if keys.isEmpty && parameters?["epic"] == nil {
                    Label("Forge will choose the next eligible ticket when you start.", systemImage: "list.number")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
                if !editingStart, let model {
                    HStack(spacing: 9) {
                        if let image = FilterSheet.providerImage(driver) ?? UIImage(systemName: "cpu") {
                            FilterSheet.mark(image)
                        }
                        Text(provider == "auto" ? "Model" : "Provider").foregroundStyle(Color.primary.opacity(0.76))
                        Spacer(minLength: 8)
                        if preset != "auto", let name = FilterSheet.provider(driver)?.name {
                            Text(verbatim: name + " · " + model).fontWeight(.semibold)
                        } else { Text(verbatim: model).fontWeight(.semibold) }
                    }
                    .font(.subheadline).accessibilityElement(children: .combine)
                }
                if let form = page?.form, form.fields.contains(where: { $0.id == "limits" && $0.available != false }),
                   decision.items.allSatisfy({ $0.parameters["source"] == nil && $0.parameters["choice"] == nil && $0.parameters["plan"] == nil }) {
                    startPreferences(form, original: original)
                }
                if !editingStart && !notes.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(Array(notes.enumerated()), id: \.offset) { _, line in
                            reviewNote(line)
                        }
                    }
                }
                if !editingStart {
                    Button { confirmStart(decision) } label: {
                        HStack {
                            Image(systemName: "play.fill").accessibilityHidden(true)
                            Text(verbatim: decision.confirm).font(.headline)
                        }
                        .frame(maxWidth: .infinity, minHeight: 32)
                        .foregroundStyle(bypass ? Color.black : Color.white)
                    }
                    .buttonStyle(.borderedProminent).controlSize(.large)
                    .tint(bypass ? Color.orange : .accentColor)
                    .disabled(readOnly || store?.canWrite != true || review?.id != original.id || reviewRequest != nil)
                }
            }
            .padding(.horizontal, 22).padding(.top, 26).padding(.bottom, 16)
            .fixedSize(horizontal: false, vertical: true)
        }
        .scrollBounceBehavior(.basedOnSize)
        .presentationDetents(large || editingStart ? [.large] : [.height(470), .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: FactoryScene.canvas))
    }

    @ViewBuilder private func startPreferences(_ form: Screen.Form, original: Screen.Decision) -> some View {
        if editingStart {
            let binding = providerChoices($runChoices)
            ForEach(controls(form, input: $runChoices).filter { ["provider", "model", "limits"].contains($0.id) }) { field in
                FilterSheet.editor(field, draft: binding, largeText: typeSize.isAccessibilitySize, drivers: presetDrivers)
            }
            .disabled(reviewRequest != nil)
            Button("Respect all limits", systemImage: "checkmark.shield") { runChoices["limits"] = "" }
                .disabled(reviewRequest != nil || runChoices["limits"] == "")
            if let reviewError { Text(verbatim: reviewError).foregroundStyle(.orange) }
            Button {
                updateReview(original)
            } label: {
                Label("Review changes", systemImage: "checkmark").frame(maxWidth: .infinity, minHeight: 34)
            }
            .disabled(reviewRequest != nil || readOnly || store?.canWrite != true)
            .buttonStyle(.borderedProminent)
            if reviewRequest != nil { ProgressView("Checking with Forge") }
        } else {
            Button("Change for this start", systemImage: "slider.horizontal.3") { editingStart = true }
                .buttonStyle(.borderless)
        }
    }

    // Local choices never become an executable offer. Only install the server's
    // fresh decision for this same review, and never persist a one-off edit.
    private func updateReview(_ original: Screen.Decision) {
        guard reviewRequest == nil, review?.id == original.id else { return }
        let token = UUID()
        reviewRequest = token
        reviewError = nil
        var input = reviewInput
        input.merge(Self.startOptions(runChoices)) { _, value in value }
        Task {
            defer { if token == reviewRequest { reviewRequest = nil } }
            do {
                let result = try await load(input)
                guard token == reviewRequest, review?.id == original.id else { return }
                guard let decision = result.decision, !decision.items.isEmpty,
                      decision.items.map(\.subjectId) == original.items.map(\.subjectId),
                      decision.items.map({ $0.parameters["ticket"] }) == original.items.map({ $0.parameters["ticket"] }) else {
                    reviewError = result.message ?? "Eligibility changed. Close this review and check the selection."
                    return
                }
                revisedStart = result
                editingStart = false
            } catch {
                if token == reviewRequest { reviewError = "Couldn’t check these options. Try again." }
            }
        }
    }

    private func reviewNote(_ line: String) -> some View {
        let all = line == "Override all limits, including label limits and providers set to Off."
        let warning = line.hasPrefix("Override ") || line.contains(" excluded ")
        let icon = warning ? "exclamationmark.triangle.fill" : line.hasSuffix(" still apply") ? "checkmark.shield" : "info.circle"
        let tint = warning ? Color.orange : Color.accentColor
        return HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: icon).foregroundStyle(tint).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                if all { Text("All limits will be bypassed").font(.headline) }
                let message = line == "Quota reserve still apply" ? "Quota reserve still applies" :
                    line == "Idle time still apply" ? "Idle time still applies" : line
                Text(verbatim: all ? "This includes label limits and providers set to Off." : message)
                    .font(.subheadline).fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, warning ? 8 : 0)
        .padding(.horizontal, warning ? 10 : 0)
        .background(warning ? tint.opacity(0.11) : .clear, in: RoundedRectangle(cornerRadius: 12))
        .accessibilityElement(children: .combine)
    }

    private var pagePlaceholder: some View {
        VStack(alignment: .leading, spacing: 22) {
            ForEach(0..<4, id: \.self) { index in
                VStack(alignment: .leading, spacing: 9) {
                    Capsule().frame(width: index.isMultiple(of: 2) ? 112 : 152, height: 13)
                    Capsule().frame(maxWidth: 420).frame(height: 11).opacity(0.55)
                }
            }
            Spacer(minLength: 0)
        }
        .foregroundStyle(.quaternary).padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore).accessibilityLabel("Loading " + title)
    }

    private func contents(_ page: Screen) -> some View {
        pageList(page)
            // An edge-to-edge List extends its cells into the system rail
            // when a split detail folds. Keep the detail list inside its pane.
            .padding(.horizontal, page.layout == "detail" ? 4 : 0)
            .sensoryFeedback(trigger: success) { _, message in message == nil ? nil : .success }
            .sensoryFeedback(trigger: refusal ?? problem) { _, message in message == nil ? nil : .error }
            .id([list.address ?? "", String(list.offset)])
            .transition(.asymmetric(insertion: .opacity.combined(with: .offset(x: 18)), removal: .opacity))
            .onChange(of: list.selecting) { _, _ in focusedSection = nil }
    }

    private func pageList(_ page: Screen) -> some View {
        // Disable cached actions, not the scroll view they live in.
        List { AnyView(rows(page)) }
            .disabled(pendingSection != nil)
            .forgeList()
            .onGeometryChange(for: Bool.self) { $0.size.width >= 640 } action: { wideRows = $0 }
            .scrollDismissesKeyboard(.interactively)
            .onScrollPhaseChange { _, phase in
                scrolling = phase.isScrolling
                if !scrolling && refreshAfterScroll {
                    refreshAfterScroll = false
                    refreshLivePage()
                }
            }
            .scrollPosition(id: $list.anchor, anchor: .top)
            .refreshable { await pullToRefresh() }
            .overlay {
                if let name = draggedProject ?? moving {
                    GeometryReader { proxy in
                        HStack {
                            if moving != nil {
                                Text(planRows.first { $0.drag?["plan"] == name }?.text ?? "")
                                    .font(.headline).lineLimit(2)
                                Spacer()
                            } else if let section = page.sections.first(where: { $0.epicProject == name }) {
                                sectionTitle(section.mobileHeading, id: section.id, host: nil)
                            }
                            Image(systemName: "line.3.horizontal").foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 14).frame(minHeight: 48)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))
                        .shadow(color: .black.opacity(0.18), radius: 7, y: 3)
                        .padding(.horizontal, 8)
                        .position(x: proxy.size.width / 2, y: min(proxy.size.height - 26, max(26, dragY)))
                    }
                    .allowsHitTesting(false).accessibilityHidden(true)
                }
            }
            .sensoryFeedback(.impact(weight: .medium), trigger: draggedProject ?? moving) { _, next in next != nil }
            .task(id: draggedProject ?? moving) {
                guard draggedProject != nil || moving != nil, let scroll = reorderHandles.scroll else { return }
                while !Task.isCancelled {
                    let y = dragY
                    let delta = min(0, y - 32) + max(0, y - scroll.bounds.height + 56)
                    let bottom = scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom
                    if delta != 0 {
                        let offset = scroll.contentOffset.y + max(-9, min(9, delta / 4))
                        scroll.contentOffset.y = max(-scroll.adjustedContentInset.top, min(bottom, offset))
                        previewMove(down: delta > 0)
                    }
                    try? await Task.sleep(for: .milliseconds(16))
                }
            }
    }

    private func dragProject(_ name: String, state: UIGestureRecognizer.State, y: CGFloat) {
        switch state {
        case .began:
            dragY = y
            previewOrder = visibleProjects
            withAnimation(.snappy) { draggedProject = name }
        case .changed:
            guard draggedProject == name, y != dragY else { return }
            let down = y > dragY
            dragY = y
            previewMove(down: down)
        default:
            // Persist exactly the gap the user saw. A final hit test here can
            // choose a different section while the list is still animating.
            withAnimation(.snappy) {
                if state == .ended, draggedProject == name, let previewOrder, previewOrder != visibleProjects {
                    arrange(previewOrder)
                }
                draggedProject = nil
                previewOrder = nil
            }
        }
    }

    private func previewMove(down: Bool) {
        guard let name = draggedProject ?? moving, let previewOrder,
              let target = reorderHandles.crossed(by: name, in: previewOrder, y: dragY, down: down) else { return }
        moveRow(name, to: target)
    }

    private func rows(_ page: Screen) -> some View {
        let paused = Self.paused(page)
        return Group {
            if standalone, failed || offline || page.savedAt != nil {
                HStack(spacing: 8) {
                    Image(systemName: "clock.arrow.circlepath").accessibilityHidden(true)
                    if let savedAt = page.savedAt ?? readAt {
                        ForgeTime(date: savedAt, prefix: "Saved ", suffix: failed || offline ? " · actions paused" : " · refreshing")
                    } else { Text("Saved copy · actions paused") }
                }
                .font(.footnote.weight(.medium)).foregroundStyle(.orange)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                .listRowBackground(Color.orange.opacity(0.1))
                .listRowSeparator(.hidden)
            }
            if let focus = focusedSection, let group = page.sections.first(where: { $0.id == focus }) {
                Button { focusedSection = nil } label: {
                    Label("Showing " + group.mobileHeading.text + " · Show all", systemImage: "xmark.circle.fill")
                        .font(.subheadline.weight(.medium)).frame(minHeight: 44)
                }.buttonStyle(.plain).foregroundStyle(.tint)
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
            if !inspectingFolder, let filters = page.filters { chips(filters).disabled(readOnly) }
            if inspectingFolder && !page.sections.contains(where: { $0.id.hasPrefix("folder") }) && page.message == nil {
                ContentUnavailableView("Worktree no longer available", systemImage: "externaldrive")
            }
            if let head = page.head, head.supported,
               head.id != "summary" || !queue || destination == "next" {
                if head.id == "summary", page.route == "/" || page.route == "/queue" {
                    // Give the summary its own intrinsic height and full width.
                    // Its buttons already lead to the pages in the context menu.
                    target(statusStrip(head, paused: paused).accessibilityElement(children: .contain),
                           head.menu, path: pagePath, item: head)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color(uiColor: FactoryScene.canvas))
                        .listRowSeparator(.hidden)
                } else { row(head) }
                if page.route == "/runs/:id", head.status?.text == "Needs you" {
                    waitingAction(head, page: page)
                }
                links(head)
            }
            if let progress {
                ProgressView(progress)
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
            if !operations.isEmpty && !editingQueue && !overview { requests(page).disabled(readOnly) }
            if standalone, let showRepairs, let snapshot {
                if page.route == "/" {
                    let attention = snapshot.workflows.values.filter { $0.needsAttention || $0.repairing }
                    if !attention.isEmpty {
                        repairShortcut(attention, open: showRepairs).disabled(readOnly)
                    }
                } else if page.route == "/runs/:id", let id = page.head?.id,
                          let workflow = snapshot.repairRuns[id].flatMap({ snapshot.workflows[$0] }) {
                    repairShortcut([workflow], open: showRepairs).disabled(readOnly)
                }
            }
            let records = visibleSections(page)
            if let message = page.message {
                pageNotice(page, message: message, empty: records.isEmpty)
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
                    .listRowSeparator(.hidden)
            }
            // Negotiated extension routes carry native controls and rows, but
            // have no built-in destination to arrange them by collection role.
            if standalone && !Screen.Entry.extensionRoute(page.route) {
                destinationBody(page.destinationData(in: records, inspecting: inspectingFolder, epic: showingEpic,
                                                     editingPlan: planEditor, projectOrder: previewOrder ?? epicProjectOrder), page: page, paused: paused)
            } else {
                if let form = page.form, !usesStartMenu { formFields(form) }
                recordList(records, page: page, paused: paused)
            }
            paging(page)
        }
    }

    // Transport order does not define navigation, prominence, or field placement.
    // Keep the type boundary at the destination. Otherwise constructing any
    // list specializes every tab's nested view types on the first frame.
    // Individual rows and sections still use typed, lazy ForEach content.
    private func destinationBody(_ data: Screen.DestinationData, page: Screen, paused: Bool) -> AnyView {
        switch data {
        case .now, .backlog, .epic, .epics, .imports: AnyView(workBody(data, page: page, paused: paused))
        case .ticket, .intake: AnyView(intakeBody(data, page: page, paused: paused))
        case .runs, .attempt, .summary: AnyView(runBody(data, page: page, paused: paused))
        case .start, .plan: AnyView(startBody(data, page: page, paused: paused))
        case .controls, .journal, .storage, .folder, .unavailable: AnyView(toolsBody(data, page: page, paused: paused))
        }
    }

    @ViewBuilder private func workBody(_ data: Screen.DestinationData, page: Screen, paused: Bool) -> some View {
        switch data {
        case let .now(attention, work, plans, capacity):
            recordList(attention + work + plans + capacity, page: page, paused: paused)
        case let .backlog(plans, available, blocked):
            if let form = page.form, !usesStartMenu { formFields(form) }
            recordList(plans + available + blocked, page: page, paused: paused)
        case let .epic(members, brief, comments):
            if let form = page.form, !usesStartMenu { formFields(form) }
            if let tickets = members.first {
                Picker("Ticket order", selection: $planOrder) {
                    Text("By status").tag(false)
                    Text("Plan order").tag(true)
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
                recordList(planOrder ? members : memberSections(tickets), page: page, paused: paused)
            }
            recordList(brief + comments, page: page, paused: paused)
        case let .epics(groups), let .imports(groups):
            if let form = page.form, !usesStartMenu { formFields(form) }
            recordList(groups, page: page, paused: paused)
        default: EmptyView()
        }
    }

    @ViewBuilder private func intakeBody(_ data: Screen.DestinationData, page: Screen, paused: Bool) -> some View {
        switch data {
        case let .intake(reports, processing, resolved, sources):
            if let form = page.form, !usesStartMenu { formFields(form) }
            recordList(reports + processing + resolved + sources, page: page, paused: paused)
        case let .ticket(relationships, brief, attempts):
            if let form = page.form, !nativeTicket(page) { formFields(form) }
            let hasRuns = attempts.contains { $0.visibleRows.contains { $0.link?.path != nil } }
            recordList(brief + (hasRuns ? attempts : []) + relationships + (hasRuns ? [] : attempts), page: page, paused: paused)
        default: EmptyView()
        }
    }

    @ViewBuilder private func runBody(_ data: Screen.DestinationData, page: Screen, paused: Bool) -> some View {
        switch data {
        case let .runs(runs):
            if let form = page.form { formFields(form) }
            runList(runs, page: page)
        case let .attempt(progress, events, timing):
            recordList(progress + events + timing, page: page, paused: paused)
        case let .summary(counts, recent):
            recordList(counts, page: page, paused: paused)
            if let form = page.form { formFields(form) }
            recordList(recent, page: page, paused: paused)
        default: EmptyView()
        }
    }

    @ViewBuilder private func startBody(_ data: Screen.DestinationData, page: Screen, paused: Bool) -> some View {
        switch data {
        case let .start(held):
            if let form = page.form {
                formFields(form)
                if let action = form.buttons.first(where: { $0.intent == "apply" }) {
                    Button {
                        invoke(action, path: pagePath, item: nil, section: nil)
                    } label: {
                        Label(action.text, systemImage: "play.fill").frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!enabled(action, path: pagePath, item: nil, section: nil))
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
                }
            }
            recordList(held, page: page, paused: paused)
        case .plan:
            Text(verbatim: page.panel.text).font(.headline).listRowBackground(Color(uiColor: FactoryScene.canvas))
            if let form = page.form { formFields(form) }
        default: EmptyView()
        }
    }

    @ViewBuilder private func toolsBody(_ data: Screen.DestinationData, page: Screen, paused: Bool) -> some View {
        switch data {
        case let .controls(issues, switches, tools):
            recordList(issues + switches, page: page, paused: paused)
            if let live, tools.contains(where: { $0.link?.path == "/settings" }) {
                ControlLinks(draft: live.settings, tools: tools, online: !offline, workspace: snapshot,
                             open: navigate, browser: browser, copy: { follow($0, true) })
                    .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 8, trailing: 12))
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
            } else {
                ForEach(tools) { row($0) }
            }
            if let form = page.form { formFields(form) }
            if let signOut = page.panel.buttons?.first(where: { $0.intent == "signOut" }) {
                Button(role: .destructive) { invoke(signOut, path: pagePath, item: nil, section: nil) } label: {
                    Label(signOut.text, systemImage: "rectangle.portrait.and.arrow.right").frame(minHeight: 44)
                }
                .disabled(!enabled(signOut, path: pagePath, item: nil, section: nil))
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
            }
        case let .journal(events):
            if let form = page.form { formFields(form) }
            journal(events.flatMap(\.visibleRows))
        case let .storage(alerts, inventory, history):
            recordList(alerts + inventory + history, page: page, paused: paused)
        case let .folder(identity, checks, files):
            recordList(identity + checks + files, page: page, paused: paused)
        case .unavailable:
            ContentUnavailableView("Update Forge to open this page", systemImage: "arrow.down.app")
        default: EmptyView()
        }
    }

    @ViewBuilder private func runList(_ runs: [Screen.Section], page: Screen) -> some View {
        let items = runs.flatMap(\.visibleRows)
        let decisions = items.filter(\.awaitingDecision)
        let narrowed = page.filters?.fields.contains { $0.key == "state" && !$0.active.isEmpty } == true
        if !decisions.isEmpty && decisions.count != items.count && !narrowed && !list.selecting {
            Section("Needs you") { ForEach(decisions) { attentionRow($0) } }
            Section("Other runs") {
                ForEach(items.filter { !$0.awaitingDecision }) { item in row(item); links(item) }
            }
        } else {
            recordList(runs, page: page, paused: false)
        }
    }

    private func journal(_ events: [Screen.Row]) -> some View {
        let days = Dictionary(grouping: events) { item in
            item.metadata.flatMap(Date.forgeTimestamp).map { Calendar.current.startOfDay(for: $0) } ?? .distantPast
        }
        return ForEach(days.keys.sorted(by: >), id: \.self) { day in
            Section {
                ForEach(days[day] ?? []) { item in row(item); links(item) }
            } header: {
                if day != .distantPast {
                    Text(Calendar.current.isDateInToday(day) ? "Today" : Calendar.current.isDateInYesterday(day) ? "Yesterday" :
                         day.formatted(.dateTime.month(.abbreviated).day().year()))
                }
            }
        }
    }

    private func repairShortcut(_ workflows: [Workflow], open: @escaping (Workflow.ID?) -> Void) -> some View {
        let single = workflows.count == 1 ? workflows.first : nil
        let active = workflows.filter(\.repairing).count
        let waiting = workflows.count - active
        let counts = [waiting > 0 ? "\(waiting) need attention" : nil, active > 0 ? "\(active) repairing" : nil]
        let summary = single.map { $0.projectName + " · " + $0.id.file } ?? counts.compactMap { $0 }.joined(separator: " · ")
        return Button { open(single?.id) } label: {
            HStack(spacing: 12) {
                Image(systemName: "wrench.and.screwdriver").foregroundStyle(.tint)
                VStack(alignment: .leading, spacing: 3) {
                    Text("CI repairs").font(.headline)
                    Text(verbatim: summary).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                if let single { Self.stateMark(single.state) }
                Image(systemName: "chevron.forward").font(.footnote).foregroundStyle(.secondary)
            }.frame(minHeight: 52).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(Color(uiColor: FactoryScene.canvas))
    }

    private func nativeTicket(_ page: Screen) -> Bool {
        standalone && page.route == "/ticket" && page.form?.fields.map(\.id) == ["tab"]
    }

    private var targetingStart: Bool {
        standalone && page?.route == "/start/new" && page?.form?.fields.contains { $0.id == "tickets" && $0.required != true } == true
            && page?.hold == nil && page?.form?.fields.contains { $0.id == "answer" } != true
    }

    private func formFields(_ form: Screen.Form) -> some View {
        Section {
            if targetingStart {
                Picker("Start target", selection: $enteringTickets) {
                    Text("Next eligible").tag(false)
                    Text("Choose tickets").tag(true)
                }.pickerStyle(.segmented)
                if !enteringTickets {
                    Label("Forge chooses the next eligible ticket at launch.", systemImage: "list.number")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }
            ForEach(controls(form).filter { !targetingStart || enteringTickets || !["tickets", "project"].contains($0.id) }) { field in
                VStack(alignment: .leading, spacing: 6) {
                    let selection = field.id == "provider" || field.id == "model"
                    let input = FilterSheet.editor(field, draft: selection ? controlValues : $draft, largeText: typeSize.isAccessibilitySize,
                                                   showSegmentTitle: form.id != "ticket",
                                                   choosingTickets: targetingStart && field.id == "tickets",
                                                   drivers: field.id == "model" ? presetDrivers : [:], palette: paletteColors)
                    if field.id == "tickets" || field.control == "search" {
                        input.autocorrectionDisabled().textInputAutocapitalization(.never)
                            .submitLabel(.go)
                            .onSubmit {
                                if let apply = form.buttons.first(where: { $0.intent == "apply" }) {
                                    invoke(apply, path: pagePath, item: nil, section: nil)
                                }
                            }
                    } else { input }
                    if field.available != false, draft[field.id] != "", !field.accepts(draft[field.id] ?? "", draft: draft) {
                        Text("Check \(field.text)").font(.footnote).foregroundStyle(.red)
                    }
                }
                .listRowBackground(Color(uiColor: FactoryScene.canvas))
                .disabled(readOnly && form.id != "ticket")
                .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
            }
        }
    }

    @ViewBuilder private func attentionRow(_ item: Screen.Row) -> some View {
        row(item)
        if matchesActiveDetail(item) { EmptyView() }
        else if let session = item.menu?.first(where: { $0.intent == "session" }) {
            decisionAction(session, item: item)
        } else if item.id.hasPrefix("report-"), let comparison = item.menu?.first(where: { $0.intent == "ticketPanel" }) {
            decisionAction(comparison, item: item)
        }
        links(item)
    }

    private func decisionAction(_ command: Screen.Command, item: Screen.Row) -> some View {
        let path = item.link?.path ?? pagePath
        let opening = command.intent == "session" && toolbarPosture?.openingSession == (command.subjectId ?? item.id)
        let text = opening ? "Opening T3 Code…" : command.intent == "session" ? "Review in T3 Code" : "Compare with " + (command.subjectId ?? "ticket")
        return Button { invoke(command, path: path, item: item, section: nil) } label: {
            Label(text, systemImage: command.intent == "session" ? "bubble.left.and.text.bubble.right" : "doc.on.doc")
                .font(.subheadline.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 34)
        }
        .buttonStyle(.bordered)
        .foregroundStyle(.primary)
        .disabled(opening || !enabled(command, path: path, item: item, section: nil))
        .listRowInsets(EdgeInsets(top: 2, leading: 16, bottom: 6, trailing: 16))
        .listRowBackground(Color(uiColor: FactoryScene.canvas))
    }

    private var canArrangeProjects: Bool {
        guard standalone, queue, !showingEpic, !editingQueue, let page, page.groupsByProject else { return false }
        let names = page.sections.compactMap(\.epicProject)
        return names.count > 1 && Set(names).isSubset(of: Set(epicProjectOrder))
    }

    private func arrange(_ names: [String]?) {
        do {
            try live?.arrangeEpicProjects(names)
        } catch {
            refusal = "Couldn’t save the project order. Refresh Epics and try again."
        }
    }

    private var visibleProjects: [String] {
        let visible = Set(page?.sections.compactMap(\.epicProject) ?? [])
        return epicProjectOrder.filter(visible.contains)
    }

    private func moveRow(_ source: String, to target: String) {
        guard source != target, moving != nil || canArrangeProjects else { return }
        var names = previewOrder ?? visibleProjects
        guard let from = names.firstIndex(of: source), let to = names.firstIndex(of: target) else { return }
        names.remove(at: from)
        names.insert(source, at: to)
        withAnimation(.snappy(duration: 0.22)) {
            if draggedProject != nil || moving != nil { previewOrder = names }
            else { arrange(names) }
        }
    }

    private func projectHeader(_ button: some View, name: String, names: [String], tap: @escaping () -> Void) -> some View {
        return HStack(spacing: 6) {
            button
            Image(systemName: "line.3.horizontal").font(.caption).foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
            .allowsHitTesting(false)
            .frame(minHeight: 44)
            .opacity(draggedProject == name ? 0 : 1)
            .overlay {
                ReorderPress(headers: reorderHandles, name: name, tap: tap, update: dragProject)
                    .frame(maxWidth: .infinity, maxHeight: .infinity).accessibilityHidden(true)
            }
            .accessibilityHint("Drag to reorder projects")
            .accessibilityActions {
                if let index = names.firstIndex(of: name) {
                    if index > 0 { Button("Move up") { moveRow(name, to: names[index - 1]) } }
                    if index + 1 < names.count { Button("Move down") { moveRow(name, to: names[index + 1]) } }
                }
            }
    }

    private func toggleFold(_ id: String) {
        if !list.folded.insert(id).inserted { list.folded.remove(id) }
        guard !list.revealingMatches, let screen = page ?? cached else { return }
        do {
            try live?.rememberFold(id, folded: list.folded.contains(id), in: screen)
        } catch {
            refusal = "Couldn’t save the section layout on this device."
        }
    }

    private func epicDisclosure(_ section: Screen.Section, heading: Screen.Heading) -> some View {
        let folded = list.folded.contains(section.id)
        return Button { toggleFold(section.id) } label: {
            HStack(spacing: 10) {
                Image(systemName: heading.symbol ?? "tray").frame(width: 22)
                Text(verbatim: heading.text).font(.subheadline.weight(.medium).monospacedDigit())
                Spacer()
                Image(systemName: folded ? "chevron.forward" : "chevron.down")
                    .font(.footnote.weight(.semibold))
            }
            .foregroundStyle(Color.primary.opacity(0.75))
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
        .accessibilityValue(folded ? "Collapsed" : "Expanded")
        .accessibilityAddTraits(.isHeader)
        .listRowBackground(Color(uiColor: FactoryScene.canvas))
    }

    private func recordList(_ sections: [Screen.Section], page: Screen, paused: Bool) -> some View {
        Group {
            let projects = canArrangeProjects ? sections.compactMap(\.epicProject) : []
            let only = sections.count == 1 ? sections.first : nil
            let soleList = (only?.id == "runs" && page.route == "/runs" || only?.heading?.text == page.panel.text || only?.id == "events" && page.route == "/activity" ||
                            only?.id == destination && page.views != nil)
                && only?.heading?.buttons?.isEmpty != false
                && only?.heading?.menu?.allSatisfy { $0.intent == "collapse" } != false
            ForEach(sections) { section in
                let host = page.route == "/" && section.id == "capacity"
                    ? section.visibleRows.first { $0.id == "host" && $0.kind == "meter" } : nil
                let tail = standalone && queue && section.isEpicTail
                Section {
                    if tail { epicDisclosure(section, heading: page.savedAt == nil ? section.mobileHeading : section.heading ?? section.mobileHeading) }
                    let lifted = draggedProject != nil && section.epicProject == draggedProject
                    if !lifted && (soleList || (inspectingFolder && section.role == "folder") || !list.folded.contains(section.id)) {
                        let related = relatedRequests(section.id)
                        if !related.isEmpty { requestRows(page, related).disabled(readOnly) }
                        // SwiftUI can identify single-cell rows without building the whole
                        // queue. Nested links keep their own cells and interaction targets.
                        if standalone && section.id == "needs" {
                            ForEach(section.visibleRows) { item in attentionRow(item) }
                        } else if page.route == "/", section.id == "capacity" {
                            capacity(section, paused: paused)
                        } else if nativeTicket(page) && (section.id == "runs" || section.id.hasPrefix("runs-")) {
                            ForEach(section.visibleRows) { item in
                                if let path = item.link?.path {
                                    target(Button { navigate(path) } label: {
                                        HStack {
                                            if let image = FilterSheet.providerImage(item.provider ?? jobs[item.id]?["providerDriver"]?.text) { FilterSheet.mark(image) }
                                            Text(item.status?.text == "Needs you" ? "Review request" : "Open run").font(.subheadline.weight(.medium))
                                            Spacer()
                                            if let date = item.metadata.flatMap(Date.forgeTimestamp) { ForgeTime(date: date).font(.caption) }
                                            if let state = item.status { Self.stateMark(state.text) }
                                            Image(systemName: "chevron.forward").font(.caption)
                                        }.frame(minHeight: 44).contentShape(Rectangle())
                                    }.buttonStyle(.plain).disabled(!canOpen(item)), item.menu, path: path, item: item)
                                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
                                    links(item)
                                } else { row(item) }
                            }
                        } else if section.id == "mine", queue {
                            ForEach(planRows) { item in row(item); links(item) }
                        } else if section.hasLinks {
                            ForEach(section.visibleRows) { item in row(item); links(item) }
                        } else {
                            ForEach(section.visibleRows) { item in row(item) }
                        }
                    }
                } header: {
                    if !tail, !soleList, !(inspectingFolder && section.role == "folder"), let heading = (standalone && page.savedAt == nil ? section.mobileHeading : section.heading) {
                        HStack {
                            if let collapse = heading.menu?.first(where: { $0.intent == "collapse" }) {
                                let button = presentation(collapse, path: nil, item: nil, section: section.id)
                                let toggle = { invoke(collapse, path: nil, item: nil, section: section.id) }
                                let disclosure = Button(action: toggle) {
                                    HStack {
                                        sectionTitle(heading, id: section.id, host: host)
                                        Image(systemName: list.folded.contains(section.id) ? "chevron.forward" : "chevron.down")
                                            .font(.footnote.weight(.semibold))
                                    }.frame(minHeight: 36).contentShape(Rectangle())
                                }
                                .disabled(!button.active).help(button.label)
                                .accessibilityValue(button.label)
                                .accessibilityAddTraits(.isHeader)
                                if !projects.isEmpty, let name = section.epicProject {
                                    projectHeader(disclosure, name: name, names: projects, tap: toggle)
                                } else {
                                    disclosure.screenMenu(heading.menu ?? []) { commands, voice in
                                        buttons(commands, section: section.id, menu: true, voice: voice)
                                    }
                                }
                            } else {
                                target(sectionTitle(heading, id: section.id, host: host), heading.menu, section: section.id)
                            }
                            buttons(heading.buttons, section: section.id)
                        }
                        .buttonStyle(.borderless)
                        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 2, trailing: 16))
                    }
                }
            }
        }
    }

    @State private var moreFailed = false
    @State private var moreAttempt = 0

    @ViewBuilder private func paging(_ screen: Screen) -> some View {
        if !inspectingFolder, let cursor = screen.pagination?.next, !readOnly {
            if moreFailed {
                Button("Retry loading more", systemImage: "arrow.clockwise") {
                    moreFailed = false
                    moreAttempt += 1
                }.listRowBackground(Color(uiColor: FactoryScene.canvas))
            } else {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 44)
                    .accessibilityLabel("Loading more")
                    .listRowBackground(Color(uiColor: FactoryScene.canvas))
                    .task(id: [cursor, moreAttempt, request]) {
                        let generation = request
                        do {
                            let next = try await appendBatch(to: screen, input: applied)
                            try Task.checkCancellation()
                            guard generation == request, page?.revision == screen.revision,
                                  page?.pagination?.next == cursor else { return }
                            page = next
                        } catch {
                            if !Task.isCancelled && generation == request { moreFailed = true }
                        }
                    }
            }
        }
    }

    private func appendBatch(to screen: Screen, input: [String: String]) async throws -> Screen {
        guard let cursor = screen.pagination?.next else { return screen }
        let values = ["address": input["address"] ?? "", "offset": String(cursor)]
        return try screen.appending(await load(values))
    }

    @ViewBuilder private func pageNotice(_ page: Screen, message: String, empty: Bool) -> some View {
        let problem = page.state == "error"
        let filtered = activeFilterCount > 0
        let icons = ["/cleanup": "externaldrive", "/runs": "play.circle", "/activity": "clock",
                     "/sources": "tray", "/queue": "checklist"]
        let sectionIcon = currentSection.map { ForgeSections<Screen.Destination>.symbol($0.id) }
        let symbol = problem ? "exclamationmark.triangle" : filtered ? "magnifyingglass" : sectionIcon ?? icons[page.route] ?? "info.circle"
        if empty && !editingQueue && (problem || page.state == "empty" || page.route == "/queue") {
            VStack(spacing: 12) {
                Image(systemName: symbol).font(.largeTitle).foregroundStyle(problem ? Color.orange : .accentColor)
                    .accessibilityHidden(true)
                Text(verbatim: message).font(.headline).multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                if filtered, let filters = page.filters {
                    chip("Clear filters", filters, Dictionary(uniqueKeysWithValues: filters.fields.map { ($0.key, $0.reset) }), "", reset: true)
                }
            }
            .frame(maxWidth: .infinity).padding(.vertical, 36)
        } else {
            Self.notice(message, symbol: problem ? symbol : "info.circle")
                .font(.subheadline).foregroundStyle(problem ? Color.orange : .secondary)
                .padding(.vertical, 6)
        }
    }

    private func queryValue(_ key: String, in address: String?) -> String? {
        URLComponents(string: "/queue?" + (address ?? ""))?.queryItems?.first(where: { $0.name == key })?.value
    }

    private var showingEpic: Bool { queue && queryValue("epic", in: applied["address"]) != nil }

    private func visibleSections(_ page: Screen) -> [Screen.Section] {
        let sections = page.sections.filter { section in
            guard section.id != "requests" || store == nil,
                  (nativeTicket(page) && section.when?.field == "tab") || (section.when?.matches(draft) ?? true) else { return false }
            if !relatedRequests(section.id).isEmpty { return true }
            return !section.visibleRows.isEmpty
        }
        if let focusedSection, (page.route == "/" || (page.route == "/queue" && destination == "next")),
           !list.selecting, !editingQueue, !showingEpic, let section = sections.first(where: { $0.id == focusedSection }) {
            return [section]
        }
        if inspectingFolder {
            return sections.filter { $0.id.hasPrefix("folder") || $0.id.hasPrefix("details") || $0.id.hasPrefix("checks") }
        }
        if standalone && page.route == "/queue" && list.selecting {
            return sections.filter { $0.visibleRows.contains { page.selection?.members.contains($0.id) == true } }
        }
        if standalone, page.route == "/runs/:id", page.head?.status?.text == "Needs you",
           page.head?.menu?.contains(where: { $0.intent == "session" }) == true {
            return sections.map { section in
                guard section.id == "progress" else { return section }
                let rows = section.visibleRows.filter { !["Stage", "Waiting for"].contains($0.text) }
                return section.displaying(rows, id: section.id, title: "Run details", symbol: "info.circle")
            }
        }
        guard page.route == "/" else { return sections }
        // These are the dashboard's explicit zero-count placeholders. Do not
        // suppress errors, pending local work, or other notice rows.
        return sections.filter { section in
            section.rows.count != 1 || section.rows.first?.id != section.id + "-empty" ||
                section.rows.first?.kind != "notice" || !relatedRequests(section.id).isEmpty
        }
    }

    private func memberSections(_ source: Screen.Section) -> [Screen.Section] {
        let groups = Dictionary(grouping: source.visibleRows) { row -> String in
            let state = ticketState(row, first: row.detail?.components(separatedBy: " · ").first) ?? ""
            switch Self.stateGroup(state) {
            case "Needs you", "Needs review", "Failed", "Can’t start": return "needs"
            case "Running", "Working", "In progress", "Repairing", "Starting", "In review": return "working"
            case "Held", "Paused", "Blocked", "Waiting", "Automation off": return "held"
            case "Done", "Finished", "Settled", "Dismissed", "Cancelled": return "done"
            default: return "next"
            }
        }
        return [("needs", "Needs you", "bell.fill"), ("working", "In progress", "waveform"),
                ("next", "Up next", "play.circle"), ("held", "Waiting", "hourglass"),
                ("done", "Completed and closed", "checkmark.circle")].compactMap { key, name, icon in
            guard let rows = groups[key] else { return nil }
            return source.displaying(rows, id: "members." + key, title: name + " · " + String(rows.count), symbol: icon)
        }
    }

    private static let sectionIcons = [
            "needs": "bell.badge", "working": "waveform.path.ecg", "ci": "arrow.triangle.branch",
            "mine": "checklist", "plans": "list.number", "next": "arrow.right.circle",
            "manual": "hand.tap", "held": "pause.circle", "epics": "square.stack.3d.up",
            "capacity": "gauge.with.dots.needle.67percent", "events": "clock",
            "issues": "exclamationmark.triangle", "destinations": "wrench.and.screwdriver",
            "automation": "bolt.circle", "requests": "paperplane",
            "inboxes": "tray.full", "matched": "link.circle", "history": "clock.arrow.circlepath",
            "members": "checklist", "notes": "doc.text",
            "facts": "info.circle", "waits": "hourglass", "blocks": "hand.raised",
            "source": "tray", "epic": "square.stack.3d.up", "runs": "play.circle",
            "progress": "chart.bar.xaxis", "timing": "timer", "totals": "chart.bar",
            "recent": "clock", "alerts": "exclamationmark.triangle", "checks": "checkmark.shield",
            "details": "doc.plaintext", "folder": "folder", "list": "externaldrive",
            "description": "doc.text", "acceptance": "checklist", "discussion": "bubble.left.and.bubble.right",
        ]

    private func sectionTitle(_ heading: Screen.Heading, id: String, host: Screen.Row?) -> some View {
        let icons = Self.sectionIcons
        let key = icons[id] != nil ? id : id.hasPrefix("events-") ? "events"
            : id.hasPrefix("alerts") ? "alerts" : id.hasPrefix("checks") ? "checks"
            : id.hasPrefix("details") ? "details" : id.hasPrefix("folder") ? "folder"
            : id.hasPrefix("list") ? "list" : id.hasPrefix("history") ? "history" : id
        let attention = ["needs", "issues", "alerts", "held"].contains(key)
        return HStack(spacing: 7) {
            if id.hasPrefix("group-"), let project = snapshot?.projectID(named: String(id.dropFirst(6))) {
                ProjectIcon(id: project, store: iconStore, size: 20, symbol: "folder")
            } else if let symbol = heading.symbol ?? icons[key] ?? (id.hasPrefix("group-") ? "folder" : nil) {
                Image(systemName: Self.symbol(symbol)).foregroundStyle(attention ? Color.orange : .accentColor)
                    .accessibilityHidden(true)
            }
            Text(verbatim: host == nil ? heading.text : "Capacity").font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(Color.primary)
            if let host, let used = host.value, let total = host.total {
                Spacer(minLength: 4)
                let limit = host.text.components(separatedBy: " · limit ").dropFirst().first ?? String(total)
                Text("\(used) of \(limit) slots").font(.footnote.monospacedDigit()).foregroundStyle(Color.primary.opacity(0.72))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var destination: String {
        if (page ?? cached)?.route == "/sources" { return "triage" }
        let query = list.address ?? applied["address"]
        return queryValue("origin", in: query) ?? queryValue("view", in: query) ?? "next"
    }

    private func choose(_ view: Screen.Destination) {
        if (page ?? cached)?.route == "/sources" { follow(view.address, false) }
        else {
            refusal = nil
            focusedSection = nil
            guard standalone, queue, let live else {
                pendingSection = view.id
                applied = ["address": view.address]
                reload()
                return
            }
            closeInspector?()
            var leaving = list
            leaving.finish()
            sectionLists[destination] = leaving
            switcher = (page ?? cached)?.mobileOrigins ?? switcher
            var next = sectionLists[view.id] ?? Screen.ListState()
            let address = next.address ?? view.address
            let preview = live.queuePreview(address)
            if let preview { reconcile(&next, with: preview, address: address) }
            // Commit the destination and its own rows in one transaction.
            // Cached actions stay read-only until the exact query refreshes.
            applied = ["address": address, "offset": String(next.offset)]
            list = next
            page = nil
            cached = preview
            failed = false
            feedback = nil
            queueDraft = [:]
            draft = preview?.form?.initial ?? [:]
            if next.address != nil { save(next, true) }
            reload()
        }
    }

    private func navigate(_ path: String) {
        if queue, path.hasPrefix("/queue?epic=") {
            if standalone { follow(path, false); return }
            queueParent = list
            applied = ["address": "view=epics&" + String(path.dropFirst("/queue?".count))]
            reload()
        } else if path.hasPrefix("/queue?ticket="), queue || page?.route == "/ticket" {
            // Preserve the encoded query, including repeated filters and literal plus signs.
            let ticket = URLComponents(string: path)?.percentEncodedQueryItems?.first { $0.name == "ticket" }
            let source = queue ? applied["address"] : URLComponents(string: address ?? "")?.percentEncodedQuery
            var parts = URLComponents(string: "/queue?" + (source ?? ""))
            var items = (parts?.percentEncodedQueryItems ?? []).filter { $0.name.removingPercentEncoding != "ticket" }
            if let ticket { items.append(ticket) }
            parts?.percentEncodedQueryItems = items
            follow(parts?.string ?? path, false)
        } else { follow(path, false) }
    }

    private var inspectingFolder: Bool { standalone && initialStart["expanded"] != nil }
    private var planEditor: Bool { standalone && initialStart["edit"] != nil && initialStart["field"] != nil }

    private var editingQueue: Bool { queue && (page?.form?.id == "plan" || page?.form?.id == "start") }

    private static func startOptions(_ values: [String: String]) -> [String: String] {
        values.filter { ["model", "provider", "limits"].contains($0.key) }
    }

    static func queueOptions(_ draft: [String: String]) -> [String: String] {
        var options = startOptions(draft)
        options["afterPlanId"] = draft["afterPlanId"]
        return options
    }

    private func queueInput(_ values: [String: String]) -> [String: String] {
        let valuesToKeep = ["options", "epic"].contains(page?.form?.id ?? "") ? draft : live?.startDraft ?? [:]
        return Self.queueOptions(valuesToKeep).merging(values) { _, n in n }
    }

    private func requestQueue(_ values: [String: String]) {
        let address = applied["address"] ?? list.address ?? ""
        applied = values
        applied["address"] = address
        applied["numbering"] = page?.numbering
        reload()
    }

    private func removeSelected(_ page: Screen) {
        guard let live, !reviewing else { return }
        let rows = page.sections.flatMap(\.rows).filter { list.selected.contains($0.id) }
        reviewing = true
        Task {
            defer { reviewing = false; progress = nil }
            var failures = Set<String>()
            for (index, row) in rows.enumerated() {
                progress = "Removing \(index + 1) of \(rows.count)"
                guard let action = row.menu?.first(where: { $0.values?["action"] == "remove" }),
                      let values = action.values else { failures.insert(row.id); continue }
                do { try await live.changeQueue(values) } catch { failures.insert(row.id) }
            }
            list.finish()
            list.recover(failures, in: rows.map(\.id))
            reload()
            if !failures.isEmpty { problem = "Couldn’t remove " + rows.filter { failures.contains($0.id) }.map(\.id).joined(separator: ", ") }
        }
    }

    private func changeQueue(_ values: [String: String]) {
        guard queue || overview, let live, !reviewing else { return }
        reviewing = true
        Task {
            defer { reviewing = false }
            do {
                try await live.changeQueue(values)
                if planEditor { close(); return }
                if queue { applied = ["address": applied["address"] ?? ""] }
                reload()
            } catch {
                reload()
                problem = "Couldn’t save the change. Check the refreshed queue and try again."
            }
        }
    }

    // Only the grip owns the gesture. Keep the authoritative rows in place
    // until the scheduler accepts this exact order, including on conflict.
    private func moveCommands(_ plan: String) -> [Screen.Command] {
        guard let row = page?.sections.first(where: { $0.id == "mine" })?.rows.first(where: { $0.drag?["plan"] == plan }) else { return [] }
        return (row.menu ?? []).filter { $0.values?["action"] == "move" && $0.available != false }
    }

    private var plans: [Screen.Row] {
        (page ?? cached)?.sections.first { $0.id == "mine" }?.visibleRows ?? []
    }

    private var planRows: [Screen.Row] {
        guard moving != nil, let previewOrder else { return plans }
        let rows = Dictionary(uniqueKeysWithValues: plans.compactMap { row in row.drag?["plan"].map { ($0, row) } })
        return rows.count == plans.count ? previewOrder.compactMap { rows[$0] } : plans
    }

    private func dragPlan(_ plan: String, state: UIGestureRecognizer.State, y: CGFloat) {
        let original = plans.compactMap { $0.drag?["plan"] }
        switch state {
        case .began:
            guard !readOnly, !reviewing, !list.selecting, original.count == plans.count,
                  Set(original).count == original.count else { return }
            moving = plan
            previewOrder = original
            dragY = y
        case .changed:
            guard moving == plan, y != dragY else { return }
            let down = y > dragY
            dragY = y
            previewMove(down: down)
        default:
            defer { moving = nil; previewOrder = nil }
            guard state == .ended, moving == plan, let index = previewOrder?.firstIndex(of: plan),
                  original.indices.contains(index), original[index] != plan,
                  let drag = plans.first(where: { $0.drag?["plan"] == plan })?.drag else { return }
            changeQueue(drag.merging(["action": "move", "target": original[index]]) { _, value in value })
        }
    }

    private func handle(_ plan: String, _ title: String) -> some View {
        Image(systemName: "line.3.horizontal")
            .foregroundStyle(moving == plan ? Color.accentColor : Color.secondary)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
            .accessibilityElement()
            .accessibilityLabel("Reorder " + title)
            .accessibilityActions {
                ForEach(moveCommands(plan)) { action in
                    Button(action.text) { if let values = action.values { changeQueue(values) } }
                }
            }
            .overlay {
                ReorderPress(headers: reorderHandles, name: plan, tap: {}, update: dragPlan)
                    .accessibilityHidden(true)
            }
    }

    private func edit(_ form: FilterForm, values: [String: [String]], search: String, apply: Bool) async throws -> FilterForm {
        // Choice edits are local until Apply. Compare against the mounted page.
        if apply, let original = page?.filters, original.values == values, original.text == search { return original }
        guard !editing else { throw LiveError.invalid }
        if apply { editing = true }
        defer { if apply { editing = false } }
        var query = try form.address(values: values, search: search, searchKey: page?.route == "/cleanup" ? "query" : "q")
        if queue {
            for key in ["view", "origin"] {
                if let value = queryValue(key, in: list.address), ["epics", "reports", "sessions", "inbox"].contains(value) {
                    query = key + "=" + value + (query.isEmpty ? "" : "&" + query)
                }
            }
        }
        var input = queue ? queueInput(["address": query]) : ["address": query]
        if dashboardRoute == "/sources" { input["reserve"] = draft["reserve"] }
        let next = try await load(input)
        try Task.checkCancellation()
        guard let filters = next.filters else { throw LiveError.missing }
        if apply {
            focusedSection = nil
            applied = ["address": query]
            applied["reserve"] = input["reserve"]
            reconcile(&list, with: next, address: query)
            page = next
            save(list, true)
            pending = nil
        }
        return filters
    }

    @ViewBuilder
    private func chips(_ form: FilterForm) -> some View {
        if !form.text.isEmpty || form.fields.contains(where: { !$0.active.isEmpty }) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    if !form.text.isEmpty { chip(form.text, form, form.values, "") }
                    ForEach(form.fields) { field in
                        ForEach(field.active, id: \.self) { value in
                            let text = field.options.first { $0.id == value }?.title ?? value
                            let remaining = field.multiple ? field.selected.filter { $0 != value } : field.reset
                            chip(field.label + " · " + text, form, form.values.merging([field.key: remaining]) { _, new in new }, form.text,
                                 image: FilterSheet.optionImage(field.key, value: value))
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
            }
            .listRowBackground(Color(uiColor: FactoryScene.canvas))
            .listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
        }
    }

    private func chip(_ text: String, _ form: FilterForm, _ values: [String: [String]], _ search: String, reset: Bool = false, image: UIImage? = nil) -> some View {
        let label = reset ? text : "Remove " + text
        return Button {
            Task {
                do { _ = try await edit(form, values: values, search: search, apply: true) }
                catch { unavailable() }
            }
        } label: {
            HStack(spacing: 6) {
                if let image { FilterSheet.mark(image, size: 15) }
                Text(verbatim: text).foregroundStyle(Color.primary)
                Image(systemName: reset ? "arrow.counterclockwise" : "xmark.circle.fill")
                    .foregroundStyle(Color.primary.opacity(0.78))
            }
        }.disabled(editing || inspection != nil).buttonStyle(.bordered).buttonBorderShape(.capsule).help(label).accessibilityLabel(label)
    }

    private var startInput: [String: String] {
        var values = draft
        if targetingStart && !enteringTickets { values["tickets"] = "" }
        values["hold"] = page?.hold ?? applied["hold"]
        values["numbering"] = page?.numbering ?? applied["numbering"]
        return values
    }

    private func relatedRequests(_ section: String) -> [LiveOperation] {
        guard overview else { return [] }
        return operations.filter { op in
            if dashboardRoute == "/controls" { return section == "issues" && op.needsAttention }
            return section == (op.needsAttention ? "needs" : "mine") && (op.needsAttention || !op.dismissible)
        }
    }

    @ViewBuilder private func requests(_ page: Screen) -> some View {
        let epic = queue ? queryValue("epic", in: applied["address"]) : nil
        let visible = operations.filter { op in
            // Queue rows and the banner already show progress. Keep what the
            // owner can act on, even when its ticket has left the list.
            guard queue else { return true }
            guard op.needsAttention || store?.canRetry(op) == true else { return false }
            return epic == nil || op.subjectID == "epic-" + epic! ||
                page.sections.contains { $0.rows.contains { $0.key == op.subjectID } }
        }
        if !visible.isEmpty { Section("Requests") { requestRows(page, visible) } }
    }

    // A definite refusal needs a fresh review, never replay of the
    // completed request. Uncertain receipts keep their original ID.
    private func reviewAgain(_ key: String) {
        guard let project = key.split(separator: "-").first else { return }
        var values = Self.startOptions(store?.startDraft ?? [:])
        values["project"] = String(project)
        values["tickets"] = key
        values["review"] = "yes"
        if overview { reviewStart(values) }
        else if queue { requestQueue(values) }
        else {
            draft["answer"] = nil
            applied = values
            reload()
        }
    }

    private func requestRows(_ page: Screen, _ operations: [LiveOperation]) -> some View {
        ForEach(operations) { op in
            let id = op.id.uuidString.lowercased()
            let result = page.sections.first(where: { $0.id == "requests" })?.rows.first(where: { $0.id == id })
            VStack(alignment: .leading, spacing: 6) {
                if let result, op.dismissible, op.reason != "start-paused" { row(result); links(result) }
                else {
                    Text(op.subjectID == "next" ? "Next eligible ticket" : op.subjectID).font(.headline)
                    let reason = op.reason?.replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "_", with: " ")
                    Text(op.reason == "start-paused" ? "Not sent · retry to continue" : reason ?? op.state.rawValue.capitalized)
                        .foregroundStyle(.secondary)
                }
                HStack(spacing: 4) {
                    if let run = op.jobID.flatMap(Screen.Link.runPath) {
                        Button { navigate(run) } label: {
                            Image(systemName: "arrow.right")
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }.accessibilityLabel("Open run").help("Open run")
                    }
                    if op.state == .done, op.jobID == nil, op.reason == "ticket-changed-before-dispatch",
                       store?.starts.last(where: { $0.subjectID == op.subjectID })?.id == op.id,
                       op.ticketKeyRevision == store?.state.ticketKeyRevision,
                       Screen.Link.ticketPath(op.subjectID) != nil {
                        Button { reviewAgain(op.subjectID) } label: {
                            Label("Review again", systemImage: "arrow.clockwise")
                                .font(.subheadline.weight(.semibold)).frame(minHeight: 44)
                        }
                        .accessibilityLabel("Review " + op.subjectID + " again")
                        .help("Check current eligibility and review start options")
                        .disabled(readOnly || store?.canWrite != true || reviewing)
                    }
                    if store?.canRetry(op) == true {
                        Button {
                            do { try store?.retryStart(op.id) }
                            catch { problem = "This request changed. Review the tickets again." }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }.accessibilityLabel("Retry request").help("Retry request")
                    }
                    if op.dismissible {
                        Button {
                            do { try store?.dismissStart(op.id) }
                            catch { problem = "Check the request again." }
                        } label: {
                            Image(systemName: "xmark")
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }.accessibilityLabel("Dismiss request").help("Dismiss request")
                    }
                }.buttonStyle(.borderless)
            }
            .listRowBackground(Color(uiColor: FactoryScene.canvas))
            .contextMenu {
                if result?.buttons?.contains(where: { $0.intent == "chain" }) == true {
                    Menu("Choose how to run it", systemImage: "point.3.connected.trianglepath.dotted") {
                        buttons(result?.buttons, item: result, menu: true)
                    }
                } else { buttons(result?.buttons, item: result, menu: true) }
                if overview && op.needsAttention {
                    Button("Copy issue", systemImage: "doc.on.doc") {
                        UIPasteboard.general.string = [op.subjectID, result?.detail ?? op.reason].compactMap { $0 }.joined(separator: "\n")
                    }
                }
                if store?.canRetry(op) == true {
                    Button("Retry saved request", systemImage: "arrow.clockwise") {
                        do { try store?.retryStart(op.id) } catch { unavailable() }
                    }
                }
                if op.dismissible {
                    Button("Dismiss", systemImage: "xmark") {
                        do { try store?.dismissStart(op.id) } catch { unavailable() }
                    }
                }
            }
        }
    }

    // The navigation bar's copy of the heading, for the posture where it is
    // the only header.
    private var currentSection: Screen.Destination? {
        guard !showingEpic, !editingQueue, let views = (page ?? cached)?.views ?? switcher, views.count > 1 else { return nil }
        return views.first { $0.id == destination }
    }

    private var barTitle: String {
        let visible = page ?? cached
        if showingEpic && !planEditor { return "Epic" }
        if visible?.route == "/runs/:id", let label = visible?.head?.text, !label.isEmpty { return label }
        let name = pageTitle
        guard let current = currentSection else { return name }
        return queue ? current.text : name + " · " + current.text
    }

    private var pageTitle: String {
        guard let visible = page ?? cached else { return title }
        if planEditor { return initialStart["field"] == "provider" ? "Plan model" : "Plan overrides" }
        if inspectingFolder { return "Worktree" }
        if visible.route == "/runs/:id", let key = visible.head?.text, !key.isEmpty { return key }
        if standalone, showingEpic { return visible.panel.text }
        if standalone, visible.route == "/ticket" { return visible.head?.facts?.key ?? visible.panel.text }
        if standalone { return Screen.mobileTitle(visible.route) }
        if visible.route == "/queue", visible.views != nil, !showingEpic { return "Queue" }
        return visible.panel.text
    }

    @ViewBuilder private var heading: some View {
        let panel = (page ?? cached)?.panel
        let heading = Text(verbatim: pageTitle)
            .font(showingEpic || editingQueue ? .headline : .title2.bold()).accessibilityAddTraits(.isHeader)
        let commands = panel?.menu?.filter { $0.intent != "startOptions" && ($0.intent != "selectionMode" || page?.selection?.ids.isEmpty == false) }
        target(heading, commands, path: pagePath)
    }

    private func exitPage() {
        if editingQueue {
            applied = ["address": applied["address"] ?? ""]
            reload()
        } else if showingEpic && queueParent != nil {
            list = queueParent ?? Screen.ListState()
            queueParent = nil
            applied = ["address": list.address ?? ""]
            reload()
        } else { close() }
    }

    private var usesStartMenu: Bool {
        queue && ["options", "epic"].contains((page ?? cached)?.form?.id ?? "")
    }

    private var providerIDs: Set<String> {
        guard let form = (page ?? cached)?.form, form.fields.contains(where: { $0.id == "model" }),
              let provider = form.fields.first(where: { $0.id == "provider" && $0.supported }) else { return [] }
        return Set(provider.choices(draft).map(\.id))
    }

    // The wire format takes either a preset or a provider. In the UI the
    // provider stays visible when a named model implies it.
    private var controlValues: Binding<[String: String]> { providerChoices($draft) }

    private func providerChoices(_ input: Binding<[String: String]>) -> Binding<[String: String]> {
        let ids = providerIDs
        guard !ids.isEmpty, let store else { return input }
        let drivers = store.presetDrivers(ids)
        // Older pickers have an explicit Auto option. For chips it is the empty set.
        let automatic = ids.contains("auto") ? "auto" : ""
        func selection(_ draft: [String: String]) -> String {
            if let driver = drivers[draft["model"] ?? ""], ids.contains(driver) { return driver }
            let provider = draft["provider"] ?? ""
            return provider.isEmpty || provider == "auto" ? automatic : provider
        }
        return Binding(get: {
            var values = input.wrappedValue
            values["provider"] = selection(values)
            return values
        }, set: { next in
            var values = next
            let draft = input.wrappedValue
            let current = selection(draft)
            if !usesStartMenu, next["provider"] != current || next["model"] != draft["model"] {
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            }
            if next["provider"] != current { values["model"] = "auto" }
            if values["model"] != "auto" { values["provider"] = automatic }
            input.wrappedValue = values
        })
    }

    private func controls(_ form: Screen.Form, input: Binding<[String: String]>? = nil) -> [Screen.Form.Field] {
        let input = input ?? $draft
        let draft = input.wrappedValue
        let ids = providerIDs
        let fields = standalone ? form.mobileFields : form.fields
        guard !ids.isEmpty, let store else { return fields.filter { $0.visible(draft) } }
        let drivers = store.presetDrivers(ids)
        let provider = providerChoices(input).wrappedValue["provider"] ?? "auto"
        return fields.filter { $0.visible(draft) || $0.id == "provider" }
            .map { $0.forProvider(provider, drivers: drivers) }
    }

    private var startFields: [Screen.Form.Field] {
        guard usesStartMenu, let form = (page ?? cached)?.form else { return [] }
        return controls(form)
    }

    private var activeFilterCount: Int {
        guard let filters = (page ?? cached)?.filters else { return 0 }
        return (filters.text.isEmpty ? 0 : 1) + filters.fields.reduce(0) { $0 + $1.active.count }
    }

    private var presetDrivers: [String: String] { store?.presetDrivers(providerIDs) ?? [:] }

    // A named preset implies its provider, even though the wire provider is
    // Auto. The badge counts only selected, available limit overrides.
    private var startIndicator: (image: UIImage?, driver: String, count: Int, description: String) {
        let form = (page ?? cached)?.form
        let values = page == nil ? (form?.initial ?? [:]) : draft
        let model = values["model"] ?? "auto"
        let selection = values["provider"] ?? ""
        let driver = model == "auto" ? (selection.isEmpty ? "auto" : selection) : presetDrivers[model] ?? ""
        let selected = Set((values["limits"] ?? "").split(separator: ",").map(String.init))
        let limits = form?.fields.first { $0.id == "limits" && $0.available != false }
        let count = limits?.choices(values).filter { selected.contains($0.id) }.count ?? 0
        let provider = driver == "auto" ? "Auto" : driver.split(separator: ",")
            .compactMap { FilterSheet.provider(String($0))?.name }.joined(separator: ", ")
        let name = model == "auto" ? nil : form?.fields.first { $0.id == "model" }?.options?.first { $0.id == model }?.text
        let summary = [provider.isEmpty ? nil : provider, name, count == 1 ? "1 override" : "\(count) overrides"].compactMap { $0 }.joined(separator: ", ")
        return (FilterSheet.providerImage(driver) ?? UIImage(systemName: "cpu"), driver, count, summary)
    }

    private static let startIcons = NSCache<NSString, UIImage>()

    // UIKit hides a bar item's badge past the end of menu dismissal. Render
    // both parts together so the provider never appears with a missing count.
    private func startIcon(_ image: UIImage?, count: Int, key: String) -> UIImage? {
        guard count > 0, let image else { return image }
        if let cached = Self.startIcons.object(forKey: key as NSString) { return cached }
        let mark = FilterSheet.mark(image, size: 20).padding(8)
            .overlay(alignment: .topTrailing) { overrideBadge(count) }
            .environment(\.colorScheme, colorScheme)
        let renderer = ImageRenderer(content: mark)
        renderer.scale = displayScale
        guard let icon = renderer.uiImage?.withRenderingMode(.alwaysOriginal) else { return image }
        Self.startIcons.countLimit = 48
        Self.startIcons.setObject(icon, forKey: key as NSString)
        return icon
    }

    private func overrideBadge(_ count: Int) -> some View {
        Text(String(count)).font(.system(size: 11, weight: .bold)).foregroundStyle(.black)
            .frame(minWidth: 17, minHeight: 17).background(.orange, in: Capsule())
    }

    private func startMenu(_ label: String) -> UIBarButtonItem {
        let binding = controlValues
        let drivers = presetDrivers
        let indicator = startIndicator
        let groups = startFields.map { field in
            let multi = field.control == "chips"
            let selected = (binding.wrappedValue[field.id] ?? field.initial).split(separator: ",").map(String.init)
            let choices = field.choices(draft)
            let actions = choices.map { option in
                // Choose a provider, its preset and any overrides in one visit.
                UIAction(title: option.text,
                         image: FilterSheet.optionImage(field.id, value: option.id, drivers: drivers),
                         identifier: UIAction.Identifier(field.id + ":" + option.id + ":" + (drivers[option.id] ?? "")),
                         attributes: field.available == false ? .disabled : .keepsMenuPresented,
                         state: selected.contains(option.id) ? .on : .off) { action in
                    if multi {
                        FilterSheet.toggle(option.id, in: field, draft: binding)
                        let picked = (binding.wrappedValue[field.id] ?? field.initial).split(separator: ",").map(String.init)
                        action.state = picked.contains(option.id) ? .on : .off
                    } else { binding.wrappedValue[field.id] = option.id }
                }
            }
            let current = choices.first { selected.contains($0.id) }
            if field.id == "provider", !multi, choices.count <= 4, !typeSize.isAccessibilitySize,
               actions.allSatisfy({ $0.image != nil }) {
                let title = field.text + (current.map { " · " + $0.text } ?? "")
                let group = UIMenu(title: title, identifier: UIMenu.Identifier(field.id), options: [.displayInline, .singleSelection], children: actions)
                group.preferredElementSize = .small
                return group
            }
            let image = multi ? nil : current.flatMap { FilterSheet.optionImage(field.id, value: $0.id, drivers: drivers) }
            let identity = multi ? field.id : field.id + ":" + (current?.id ?? "")
            let group = UIMenu(title: field.text, image: image, identifier: UIMenu.Identifier(identity),
                               options: multi ? .displayInline : .singleSelection, children: actions)
            if !multi { group.subtitle = current?.text }
            return group
        }
        let key = "\(indicator.driver):\(indicator.count):\(colorScheme):\(displayScale)"
        let icon = startIcon(indicator.image, count: indicator.count, key: key)
        let item = PageToolbar.Item(image: icon, menu: UIMenu(title: label, identifier: UIMenu.Identifier("forge.start"), children: groups))
        item.symbol = key
        item.keepsMenu = true
        item.isEnabled = !readOnly
        item.accessibilityLabel = label
        item.accessibilityValue = indicator.description
        item.title = label
        return item
    }

    private var toolbarItems: [UIBarButtonItem] {
        var items = [UIBarButtonItem]()
        if editingQueue && !planEditor {
            items.append(PageToolbar.button("Cancel editing", "xmark", key: UIKeyCommand.inputEscape, action: exitPage))
        } else if back || queueParent != nil {
            items.append(PageToolbar.button("Back", "chevron.backward", key: UIKeyCommand.inputEscape, action: exitPage))
        }
        if let toggleList {
            items.append(PageToolbar.button(listHidden ? "Show list" : "Hide list", "sidebar.left", action: toggleList))
        }
        // Keep the rail geometry across preview, refresh and recovery.
        // A preview can describe the buttons but cannot invoke them.
        if let compose, !companion, !list.selecting, !editingQueue, !showingEpic {
            items.append(PageToolbar.button("Start a run", "plus", key: "n", enabled: !readOnly, action: compose))
        }
        guard let page = page ?? cached else { return items }
        func add(_ commands: [Screen.Command]?, item row: Screen.Row? = nil) {
            for command in commands ?? [] {
                let button = presentation(command, path: pagePath, item: row, section: nil)
                if command.intent == "startOptions" {
                    if destination != "inbox", button.active || readOnly { items.append(startMenu(button.label)) }
                    continue
                }
                if command.intent == "selectionMode" && page.selection?.ids.isEmpty != false { continue }
                let key = command.intent == "navigate" && command.values?["route"] == "/start/new"
                    ? "n"
                    : ["filter": "f", "selectAll": "a", "done": UIKeyCommand.inputEscape, "refresh": "r", "rescan": "r"][command.intent]
                let barItem = PageToolbar.button(button.label, button.symbol, key: key, enabled: button.active,
                                                 destructive: button.destructive) {
                    invoke(command, path: pagePath, item: row, section: nil)
                }
                if command.intent == "filter" && activeFilterCount > 0 {
                    barItem.badge = .count(activeFilterCount)
                }
                items.append(barItem)
            }
        }
        if inspectingFolder {
            if let folder = page.sections.first(where: { $0.id.hasPrefix("folder") })?.visibleRows.first {
                add(folder.menu?.filter { ["check", "copyKey"].contains($0.intent) }, item: folder)
                let removals = (folder.menu ?? []).filter { ["delete", "force", "retry"].contains($0.intent) }
                if !removals.isEmpty {
                    let actions = removals.map { command in
                        let button = presentation(command, path: pagePath, item: folder, section: nil)
                        let attributes: UIMenuElement.Attributes = button.active ? [.destructive] : [.destructive, .disabled]
                        return UIAction(title: button.label, image: UIImage(systemName: button.symbol), attributes: attributes) { _ in
                            invoke(command, path: pagePath, item: folder, section: nil)
                        }
                    }
                    let menu = PageToolbar.Item(image: UIImage(systemName: "ellipsis.circle"), menu: UIMenu(children: actions))
                    menu.symbol = "ellipsis.circle"
                    menu.accessibilityLabel = "Worktree actions"
                    items.append(menu)
                }
            }
            return items
        }
        if companion { return [] }
        if list.selecting { add(page.selection?.menu); return items }
        let primary = page.panel.buttons ?? []
        let ids = Set((primary + (page.form?.buttons ?? [])).map(\.id))
        let choices = (page.panel.menu ?? []).filter { !ids.contains($0.id) }
        let direct = ["filter", "startOptions", "thread", "session", "composeTicket", "investigateTicket"]
        if page.route == "/runs/:id", let head = page.head {
            let promoted = (head.menu ?? []).filter { command in
                ["session", "ticketPanel"].contains(command.intent) && !ids.contains(command.id)
                    && !choices.contains { $0.id == command.id }
            }
            add(promoted, item: head)
        }
        add(choices.filter { direct.contains($0.intent) })
        if usesStartMenu && destination != "inbox" && !choices.contains(where: { $0.intent == "startOptions" }) {
            items.append(startMenu("Start options"))
        }
        add(page.form?.buttons)
        add(primary.filter { $0.intent != "signOut" || !standalone })
        if let summary { items.append(PageToolbar.button("Run summary", "chart.bar", enabled: !readOnly, action: summary)) }
        let rest = choices.filter { !direct.contains($0.intent) }
        add(rest.filter { $0.intent != "copyLink" })
        if (queue || page.route == "/sources") && !editingQueue && !items.contains(where: { ($0 as? PageToolbar.Item)?.shortcut?.input == "r" }) {
            items.append(PageToolbar.button("Refresh", "arrow.clockwise", key: "r", action: reload))
        }
        if page.route == "/runs/:id", let head = page.head {
            let extra = (head.menu ?? []).filter { command in
                command.intent == "cleanup" && !ids.contains(command.id) && !choices.contains { $0.id == command.id }
            }
            add(extra, item: head)
        }
        add(rest.filter { $0.intent == "copyLink" })
        if canArrangeProjects, live?.hasEpicOrder == true {
            items.append(PageToolbar.button("Reset project order", "arrow.counterclockwise") {
                pending = Alert(title: Text("Reset project order?"), message: Text("Restore the configured order on this device."),
                                primaryButton: .destructive(Text("Reset")) { arrange(nil) }, secondaryButton: .cancel())
            })
        }
        return items
    }

    @ViewBuilder private var headerActions: some View {
        if companion {
            if let page, page.filters != nil {
                Button { showingFilters = true } label: {
                    Image(systemName: "line.3.horizontal.decrease").frame(width: 44, height: 44)
                        .overlay(alignment: .topTrailing) {
                            if activeFilterCount > 0 { overrideBadge(activeFilterCount) }
                        }
                }
                .disabled(readOnly)
                .accessibilityLabel("Filter list").help("Filter list")
            }
        } else { actions }
    }

    private var actions: some View {
        HStack(spacing: 8) {
            if let compose { Button("Start a run", systemImage: "plus", action: compose).help("Start a run") }
            if let summary { Button("Run summary", systemImage: "chart.bar", action: summary).help("Run summary") }
            if !standalone || back || editingQueue || showingEpic {
                let exit = inline ? (page?.route == "/ticket" ? "Show dashboard ticket" : "Show full run")
                    : editingQueue || showingEpic || back ? "Back" : "Close"
                Button(exit, systemImage: exit == "Back" ? "chevron.backward" : inline ? "safari" : "xmark", action: exitPage)
                    .help(exit).keyboardShortcut(.cancelAction)
            }
            if !startFields.isEmpty {
                let indicator = startIndicator
                Menu {
                    ForEach(startFields) { field in
                        FilterSheet.control(field, draft: controlValues, largeText: typeSize.isAccessibilitySize, drivers: presetDrivers)
                            .disabled(field.available == false)
                            .menuActionDismissBehavior(.disabled)
                    }
                } label: {
                    FilterSheet.optionLabel("Start options", image: indicator.image)
                        .overlay(alignment: .topTrailing) {
                            if indicator.count > 0 {
                                overrideBadge(indicator.count).offset(x: 8, y: -6)
                            }
                        }
                }.accessibilityValue(indicator.description).help("Start options")
            }
            buttons(page?.panel.buttons, path: pagePath)
            if let menu = page?.panel.menu?.filter({ $0.intent != "startOptions" }), !menu.isEmpty {
                if page?.route == "/cleanup" {
                    buttons(menu.filter { $0.intent == "filter" })
                    Menu("Worktree actions", systemImage: "ellipsis.circle") { buttons(menu, path: pagePath, menu: true) }.help("Worktree actions")
                } else if page?.filters != nil {
                    buttons(menu.filter { $0.intent == "filter" }).keyboardShortcut("f", modifiers: .command)
                } else {
                    Menu("More", systemImage: "ellipsis.circle") { buttons(menu, path: pagePath, menu: true) }.help("More")
                }
            }
            buttons(page?.form?.buttons).buttonStyle(.glassProminent)
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .controlSize(.large)
    }

    // Collapse live ticks during a fling into one read when the list settles.
    // Explicit actions, disconnects and operation receipts still apply immediately.
    private func refreshLivePage() {
        guard review == nil, pending == nil, page != nil, !reviewing, moving == nil,
              !editingQueue, !offline else { return }
        // A delayed refresh can become due after another fling has begun.
        if scrolling || draggedProject != nil { refreshAfterScroll = true; return }
        // A burst of live ticks must not cancel and restart the read in
        // flight, or reload the list more than once a second.
        if reading != nil { liveDirty = true; return }
        guard settling == nil else { return }
        let rest = refreshed.map { Duration.seconds(1) - $0.duration(to: .now) } ?? .zero
        guard rest > .zero else { reload(); return }
        settling = Task {
            try? await Task.sleep(for: rest)
            guard !Task.isCancelled else { return }
            settling = nil
            refreshLivePage()
        }
    }

    private func finishRefresh() {
        refreshing?.resume()
        refreshing = nil
    }

    private func pullToRefresh() async {
        guard refreshing == nil, !reviewing, pendingSection == nil else { return }
        await withCheckedContinuation { continuation in
            refreshing = continuation
            reload()
        }
    }

    private func reload() {
        refreshAfterScroll = false
        liveDirty = false
        settling?.cancel()
        settling = nil
        if start != nil, page != nil {
            applied["hold"] = page?.hold
            applied["numbering"] = page?.numbering
        }
        cancelInspection()
        review = nil
        pending = nil
        if page == nil && cached == nil { failed = false }
        if applied["review"] == "yes" { feedback = "Preparing review" }
        request += 1
    }

    private func unavailable() {
        pending = Alert(title: Text("Action unavailable"), message: Text("Refresh and review the current list."))
    }

    private func enabled(_ command: Screen.Command, path: String?, item: Screen.Row?, section: String?) -> Bool {
        guard let page = page ?? cached, command.available != false, command.supported, !reviewing, pendingSection == nil else { return false }
        if readOnly && !["open", "copyText", "copyLink", "collapse", "refresh", "openNew"].contains(command.intent) { return false }
        if command.intent == "open", !canOpen(item) { return false }
        let ids = page.selection?.ids ?? []
        switch command.intent {
        case "check" where checkingRow != nil: return checkingRow == item?.id
        case "check", "delete", "force", "retry", "unused", "selected":
            return page.route == "/cleanup" && inspection == nil && live?.canWrite == true &&
                (command.intent == "unused" || (command.intent == "selected" ? !list.selected.isEmpty : item != nil))
        case "expand" where queue: return command.values != nil
        case "stopQueue", "dismissCleanup", "expand", "rescan": return page.route == "/cleanup" && inspection == nil
        case "thread": return (page.route == "/cleanup" || page.route == "/ticket" || queue) && command.subjectId != nil
        case "run": return command.subjectId.flatMap(Screen.Link.runPath) != nil
        case "ticketPanel": return command.subjectId.flatMap(Screen.Link.ticketPath) != nil
        case "cleanup": return command.subjectId == item?.id && item.flatMap { Screen.Link.runPath($0.id) } != nil
        case "refresh": return true
        case "queueChange": return (queue || overview) && live?.canWrite == true && command.values != nil
        case "editPlan": return queue && command.values != nil
        case "review": return (queue || overview) && command.values != nil
        case "navigate": return command.values?["route"] != nil
        case "signOut": return page.route == "/controls" && command.dialog != nil
        case "operate": return live?.canWrite == true && command.values != nil
        case "dismissIssue", "copyText": return item != nil
        case "removeSelected", "runSelected": return queue && !list.selected.isEmpty
        case "choose", "chain", "investigate": return store != nil && command.values != nil
        case "open", "openNew", "copyLink": return path != nil
        case "apply": return page.state != "error" && (!targetingStart || !enteringTickets || draft["tickets"]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) && page.form?.submission(draft) != nil
        case "filter": return page.filters != nil && !editing && inspection == nil
        case "collapse": return section != nil
        case "copyKey": return item?.key?.isEmpty == false || command.values?["key"] != nil
        case "external": return item?.links?.contains { $0.id == command.target && $0.url != nil } == true
        case "composeTicket", "investigateTicket", "dismissPlan", "dismissSession", "pinEpic", "unpinEpic":
            return page.route == "/ticket" && command.subjectId != nil && live?.canWrite == true
        case "session": return item != nil || command.subjectId != nil
        case "selectionMode": return !ids.isEmpty && inspection == nil
        case "startOptions": return queue && page.form?.id == "options"
        case "select": return inspection == nil && item.map { ids.contains($0.id) } ?? false
        case "selectAll": return inspection == nil && !ids.isEmpty
        case "done": return list.selecting
        case "clear", "copySelected": return !list.selected.isEmpty
        case "stopJob": return command.available == true && live?.canWrite == true && command.subjectId == (item ?? page.head)?.id
        default: return false
        }
    }

    private func cancelInspection() {
        guard let id = inspection else { return }
        inspection = nil
        checkingRow = nil
        checking?.cancel()
        checking = nil
        Task { await live?.cancelInspection(id) }
    }

    private func inspect(_ intent: String, item: Screen.Row?) {
        guard inspection == nil else { return }
        let id = UUID(), generation = request
        inspection = id
        checkingRow = intent == "check" ? item?.id : nil
        var input = applied
        input["inspectionId"] = id.uuidString.lowercased()
        if intent == "check" {
            input["check"] = item?.id
            if let item, let page { input["offset"] = String(page.offset(for: item)) }
        }
        else {
            input["review"] = intent == "delete" ? "remove" : intent
            input["selected"] = item?.id ?? list.selected.sorted().joined(separator: ",")
        }
        checking = Task {
            defer { if inspection == id { inspection = nil; checking = nil; checkingRow = nil } }
            do {
                let response = try await load(input)
                try Task.checkCancellation()
                guard inspection == id, generation == request, response.route == "/cleanup" else { return }
                if response.state == "error" { problem = response.message; return }
                if intent == "check" {
                    guard response.cleanup == nil else { throw LiveError.invalid }
                    applied["expanded"] = item?.id
                    list.anchor = item?.id
                    page = response
                    return
                }
                guard let review = response.cleanup else { throw LiveError.invalid }
                pending = Alert(title: Text(verbatim: review.title), message: Text(verbatim: review.message),
                    primaryButton: .destructive(Text(verbatim: review.confirm)) {
                        guard generation == request, live?.canWrite == true else { return }
                        list.finish()
                        Task {
                            do { try await cleanupAction(review); reload() }
                            catch { problem = "Check cleanup results before submitting another request." }
                        }
                    }, secondaryButton: .cancel())
            } catch {
                if inspection == id { problem = "Could not verify the worktrees. Refresh and review again." }
            }
        }
    }

    private func reviewAction(_ command: Screen.Command, page: Screen) {
        guard let live else { return }
        reviewing = true
        let generation = request
        Task {
            defer { reviewing = false }
            do {
                let stop = try await live.reviewAction(command, route: page.route)
                guard generation == request else { return }
                pending = Alert(title: Text(verbatim: stop.title), message: Text(verbatim: stop.consequence),
                                primaryButton: .destructive(Text(verbatim: command.text)) {
                    guard generation == request else { return }
                    Task {
                        do { try await live.confirmAction(stop); reload() }
                        catch { unavailable() }
                    }
                }, secondaryButton: .cancel())
            } catch { unavailable() }
        }
    }

    private func operate(_ command: Screen.Command, item: Screen.Row?) {
        guard let live, let values = command.values, !reviewing else { return }
        changing = item?.id
        reviewing = true
        refusal = nil
        success = nil
        Task {
            defer { reviewing = false }
            do {
                try await live.operate(values)
                success = values["action"] == "report" ? "Decision sent." : "Change saved."
            } catch {
                changing = nil
                refusal = "Couldn’t save the change. Refresh and try again."
            }
            reload()
        }
    }

    private func invoke(_ command: Screen.Command, path: String?, item: Screen.Row?, section: String?) {
        guard let page = page ?? cached, enabled(command, path: path, item: item, section: section) else { return }
        let generation = request
        let perform = {
            guard generation == request, enabled(command, path: path, item: item, section: section) else { return }
            let ids = page.selection?.ids ?? []
            switch command.intent {
            case "check" where checkingRow != nil: cancelInspection()
            case "check", "delete", "force", "retry", "unused", "selected": inspect(command.intent, item: item)
            case "stopQueue", "dismissCleanup": storageCommand(command.intent)
            case "expand" where !queue:
                if inspectingFolder { close(); return }
                if standalone, let openDetail, let id = item?.id, let pagePath {
                    openDetail(pagePath, ["expanded": id, "offset": String(item.map { page.offset(for: $0) } ?? list.offset)])
                    return
                }
                applied["expanded"] = applied["expanded"] == item?.id ? nil : item?.id
                list.anchor = item?.id
                reload()
            case "rescan": applied["refresh"] = "yes"; reload()
            case "thread": if let id = command.subjectId { thread(id) }
            case "run": if let path = command.subjectId.flatMap(Screen.Link.runPath) { follow(path, false) }
            case "ticketPanel": if let path = command.subjectId.flatMap(Screen.Link.ticketPath) { follow(path, false) }
            case "cleanup": if let id = item?.id { follow("/cleanup?query=" + id, false) }
            case "refresh": store?.reconcile(); reload()
            case "queueChange": if let values = command.values { changeQueue(values) }
            case "expand":
                if let id = command.values?["id"] {
                    if !list.expanded.insert(id).inserted { list.expanded.remove(id) }
                    reload()
                }
            case "navigate": if let route = command.values?["route"] { navigate(route) }
            case "copyText":
                if let item { UIPasteboard.general.string = [item.metadata, item.text, item.detail].compactMap { $0 }.joined(separator: "\n") }
            case "dismissIssue":
                if let item { live?.dismissIssue(item.id); reload() }
            case "signOut": account("signOut", "")
            case "operate": operate(command, item: item)
            case "editPlan" where standalone && openDetail != nil:
                if let pagePath, let values = command.values { openDetail?(pagePath, values) }
            case "review", "editPlan":
                if overview { reviewStart(command.values ?? [:]) }
                else { requestQueue(command.values ?? [:]) }
            case "removeSelected": removeSelected(page)
            case "runSelected":
                requestQueue(["review": "yes", "tickets": ids.filter(list.selected.contains).joined(separator: ",")])
            case "choose", "chain", "investigate":
                if overview { reviewStart((command.values ?? [:]).merging(["review": "yes"]) { _, n in n }); return }
                if queue { requestQueue((command.values ?? [:]).merging(["review": "yes"]) { _, n in n }); return }
                applied = command.values ?? [:]
                applied["review"] = "yes"
                reload()
            case "apply":
                guard let values = page.form?.submission(draft) else { return }
                if queue {
                    if page.form?.id == "plan", let change = command.values {
                        changeQueue(change.merging(values) { _, n in n })
                    } else {
                        var answer = values.merging(queueDraft) { _, n in n }
                        answer["review"] = "yes"
                        requestQueue(answer)
                    }
                    return
                }
                applied = values
                if targetingStart && !enteringTickets { applied["tickets"] = "" }
                if start != nil { applied["review"] = "yes" }
                reload()
            case "filter": showingFilters = true
            case "open", "copyLink":
                if let path { if command.intent == "copyLink" { follow(path, true) } else { navigate(path) } }
            case "openNew": if let path { browser(path) }
            case "composeTicket", "investigateTicket", "dismissPlan", "dismissSession", "pinEpic", "unpinEpic": ticketAction(command)
            case "session": if let id = command.subjectId ?? item?.id { session(id) }
            case "external":
                if let url = item?.links?.first(where: { $0.id == command.target })?.url { browser(url.absoluteString) }
            case "copyKey": if let key = item?.key ?? command.values?["key"] { UIPasteboard.general.string = key }
            case "selectionMode": list.toggleSelectionMode()
            case "select": if let item { list.toggle(item.id, in: ids) }
            case "selectAll": list.toggleAll(ids)
            case "clear": list.clear()
            case "done": list.finish()
            case "copySelected": copyLinks(ids.filter(list.selected.contains).compactMap(Screen.Link.runPath))
            case "collapse":
                if let section { toggleFold(section) }
            case "stopJob": reviewAction(command, page: page)
            default: break
            }
        }
        if let dialog = command.dialog {
            let text = Text(verbatim: dialog.confirm)
            pending = Alert(title: Text(verbatim: dialog.title), message: Text(verbatim: dialog.message),
                            primaryButton: command.destructive == true ? .destructive(text, action: perform) : .default(text, action: perform),
                            secondaryButton: .cancel())
        } else { perform() }
    }

    // A menu belongs to the element it decorates. In particular, a link and
    // the main row are sibling targets, never nested context-menu gestures.
    @ViewBuilder
    private func target<Content: View>(_ view: Content, _ menu: [Screen.Command]?, path: String? = nil,
                                       item: Screen.Row? = nil, section: String? = nil) -> some View {
        let commands = menu ?? []
        let address = standalone && section == nil && (item == nil || item?.link != nil) ? path : nil
        if !commands.isEmpty || address != nil {
            view.screenMenu(commands, includeLinks: address != nil) { offered, voice in
                if voice { linkActions(address, excluding: commands) }
                buttons(offered, path: path, item: item, section: section, menu: true, voice: voice)
                if !voice { linkActions(address, excluding: commands) }
            }
        } else { view }
    }

    @ViewBuilder private func linkActions(_ address: String?, excluding commands: [Screen.Command]) -> some View {
        if let address, !Screen.Entry.extensionRoute(address) {
            if !commands.contains(where: { $0.intent == "copyLink" }) {
                Button("Copy link", systemImage: "link") { follow(address, true) }
            }
            if !commands.contains(where: { $0.intent == "openNew" || ($0.intent == "open" && $0.available == false) }) {
                Button("Open in browser", systemImage: "safari") { browser(address) }
            }
        }
    }

    private func presentation(_ command: Screen.Command, path: String?, item: Screen.Row?, section: String?)
        -> (label: String, symbol: String, active: Bool, destructive: Bool) {
        let alternate = alternate(command, item, section)
        let active = enabled(command, path: path, item: item, section: section)
        let name = alternate?.text ?? command.text
        let label = !active ? command.denial.map { name + ", " + $0 } ?? name : name
        let destructive = command.destructive == true || ["delete", "force", "selected", "unused"].contains(command.intent)
        return (label, Self.symbol(alternate?.symbol ?? command.symbol), active, destructive)
    }

    private func actionImage(_ command: Screen.Command, item: Screen.Row?) -> UIImage? {
        if command.intent == "review", let driver = command.values?["provider"] {
            return FilterSheet.providerImage(driver)
        }
        if command.intent == "editPlan", command.values?["field"] == "provider", item?.id.hasPrefix("plan:") == true {
            return FilterSheet.providerImage(item?.detail?.components(separatedBy: " · ").first)
        }
        if command.intent == "startOptions" { return startIndicator.image }
        return nil
    }

    private func buttons(_ commands: [Screen.Command]?, path: String? = nil, item: Screen.Row? = nil,
                         section: String? = nil, menu: Bool = false, voice: Bool = false) -> some View {
        ForEach(commands ?? []) { command in
            let (label, symbol, active, destructive) = presentation(command, path: path, item: item, section: section)
            if menu {
                Button(role: destructive ? .destructive : nil) {
                    invoke(command, path: path, item: item, section: section)
                } label: {
                    if let image = actionImage(command, item: item) {
                        FilterSheet.optionLabel(label, image: image)
                    } else { Label(label, systemImage: symbol) }
                }.disabled(!active && !voice).help(label)
            } else {
                let button = Button(role: destructive ? .destructive : nil) {
                    invoke(command, path: path, item: item, section: section)
                } label: {
                    Image(systemName: symbol)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(label)
                .disabled(!active && (!voice || readOnly))
                .help(label)
                if command.intent == "selectAll" {
                    button.keyboardShortcut("a", modifiers: .command)
                } else { button }
            }
        }
    }

    private func alternate(_ command: Screen.Command, _ item: Screen.Row?, _ section: String?) -> Screen.Command.Alternate? {
        switch command.intent {
        case "check" where checkingRow != nil && checkingRow == item?.id: return command.alternate
        case "collapse" where list.folded.contains(section ?? ""): return command.alternate
        case "selectionMode" where list.selecting: return command.alternate
        case "select" where list.selected.contains(item?.id ?? ""): return command.alternate
        case "selectAll" where list.selected.count == page?.selection?.ids.count: return command.alternate
        default: return nil
        }
    }

    static let runningColor = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.30, green: 0.72, blue: 0.51, alpha: 1)
            : UIColor(red: 0.07, green: 0.41, blue: 0.20, alpha: 1)
    })

    // Avoid light system orange and teal for small text on a light canvas.
    private static let attentionColor = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark ? .systemOrange : UIColor(red: 0.65, green: 0.27, blue: 0.02, alpha: 1)
    })
    private static let readyColor = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark ? .systemTeal : UIColor(red: 0.02, green: 0.39, blue: 0.43, alpha: 1)
    })

    private static func tint(_ tone: String?) -> Color {
        switch tone {
        case "attention": Self.attentionColor
        case "ok": Self.runningColor
        case "on": .accentColor
        default: .secondary
        }
    }

    // Queue v1 carries the execution state in the first detail field. Only
    // promote known labels. Preserve all other text, including blocking reasons.
    // Use the same categories for the row, Epic legend and segmented bar.
    // Keep the actual provider or dependency list on the individual ticket.
    private static func stateGroup(_ text: String) -> String {
        if text.hasPrefix("Waiting for ") { return "Waiting" }
        if text.hasPrefix("After ") { return "Blocked" }
        return text
    }

    private static func stateStyle(_ state: String) -> (String, Color)? {
        switch Self.stateGroup(state) {
        case "Passing", "Done", "Finished", "Automation ready", "On", "pass", "Eligible", "Confirmed": ("checkmark.circle.fill", Self.runningColor)
        case "Checking", "Running", "In progress", "Working", "Repairing": ("waveform.circle.fill", .blue)
        case "Starting", "Queued", "Pending", "Request pending", "Already queued", "Retrying": ("clock.fill", .indigo)
        case "Needs you", "Needs review", "In review", "Checking match", "Review due", "Repair due": ("bell.fill", Self.attentionColor)
        case "Blocked", "Can’t start": ("hand.raised.fill", Self.attentionColor)
        case "Held", "Paused", "Automation off", "warn", "Stale registration": ("pause.circle.fill", Self.attentionColor)
        case "Check failed", "Failed", "fail": ("xmark.circle.fill", .red)
        case "Settled", "Cancelled", "Dismissed", "Backlog": ("minus.circle.fill", .secondary)
        case "Ready", "Unused": ("play.circle", Self.readyColor)
        case "In use": ("lock.fill", .blue)
        case "Queue on": ("bolt.circle.fill", Self.runningColor)
        case "Queue held": ("pause.circle.fill", Self.attentionColor)
        case "To do", "Open": ("circle.dashed", .secondary)
        case "Waiting": ("hourglass", .purple)
        default: nil
        }
    }

    static func stateMark(_ state: String, tone: String? = nil) -> some View {
        let mark = Self.stateStyle(state) ?? ("circle", Self.tint(tone))
        let label: String = state.hasPrefix("Waiting for a free ") && state.hasSuffix(" slot")
            ? "Waiting for " + String(state.dropFirst("Waiting for a free ".count)) : state
        return HStack(spacing: 5) {
            Image(systemName: mark.0).foregroundStyle(mark.1).accessibilityHidden(true)
            Text(verbatim: label).foregroundStyle(Color.primary.opacity(0.94))
        }
        .font(.caption.weight(.semibold))
        .padding(.horizontal, 8).padding(.vertical, 4)
        .background(mark.1.opacity(0.16), in: RoundedRectangle(cornerRadius: 7))
        .accessibilityLabel(state)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func epic(_ item: Screen.Row, head: Bool) -> some View {
        let parts = (item.detail ?? "").components(separatedBy: " · ")
        let pinned = item.facts?.pinned ?? (parts.first == "Pinned")
        let fields = parts.dropFirst(pinned ? 1 : 0)
        let state = item.facts?.state ?? fields.first ?? ""
        let projects = item.facts?.projects ?? []
        // A project's own group already shows the icon of an Epic that stays in it.
        let grouped = !head && item.id.hasPrefix("epic:") && state != "Finished" && page?.groupsByProject == true
        let icons = grouped && projects.count == 1 ? [] : projects
        let counts = fields.dropFirst().first?.wholeMatch(of: #/([0-9]+) of ([0-9]+) (?:complete|done)/#)
        return VStack(alignment: .leading, spacing: 6) {
            if head && toolbarPosture?.above == true {
                Text(verbatim: pageTitle).font(.headline).fixedSize(horizontal: false, vertical: true)
            }
            if !head { Text(verbatim: item.text).font(.subheadline.weight(.semibold)) }
            if let value = item.facts?.completed ?? counts.flatMap({ Int($0.1) }),
               let total = item.facts?.total ?? counts.flatMap({ Int($0.2) }), value >= 0, value <= total, total > 0 {
                let progressText = "\(value) of \(total) " + (item.id.hasPrefix("plan:") ? "done" : "complete")
                let members = head ? memberStates(total: total) : []
                VStack(spacing: 5) {
                    HStack(spacing: 6) {
                        if pinned { Image(systemName: "pin.fill").foregroundStyle(.tint).accessibilityHidden(true) }
                        if item.id.hasPrefix("plan:") {
                            HStack(spacing: 6) {
                                if let asset = FilterSheet.providerImage(state) {
                                    FilterSheet.mark(asset, size: 14)
                                } else {
                                    Image(systemName: "cpu").foregroundStyle(.tint).accessibilityHidden(true)
                                }
                                Text(verbatim: FilterSheet.providerName(state))
                            }
                            .font(.footnote.weight(.medium))
                        } else { Self.stateMark(state) }
                        Spacer(minLength: 4)
                        Text(verbatim: progressText).font(.footnote.monospacedDigit().weight(.medium))
                    }
                    ProgressView(value: Double(value), total: Double(total))
                        .tint(value == total ? Self.runningColor : Color.accentColor)
                }
                .accessibilityElement(children: .ignore).accessibilityLabel("Epic progress")
                .accessibilityValue(state + ", " + progressText)
                if !members.isEmpty {
                    Text(memberLegend(members)).font(.footnote.weight(.medium).monospacedDigit())
                        .fixedSize(horizontal: false, vertical: true)
                }
                if fields.count > 2 || !icons.isEmpty {
                    let extra = fields.dropFirst(2)
                    let text = extra.joined(separator: " · ")
                    HStack(spacing: 7) {
                        ProjectIconRow(ids: icons, store: iconStore, size: 20)
                        if let first = extra.first, let asset = FilterSheet.providerImage(first) {
                            HStack(spacing: 5) {
                                FilterSheet.mark(asset, size: 13)
                                Text(verbatim: FilterSheet.providerName(text))
                            }
                            .font(.footnote).foregroundStyle(.secondary)
                        } else if !text.isEmpty {
                            Text(verbatim: text).font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                }
            } else if let detail = item.detail {
                HStack(spacing: 7) {
                    ProjectIconRow(ids: icons, store: iconStore, size: 20)
                    Text(verbatim: detail).font(.subheadline)
                }
            }
            if head && item.text != page?.panel.text {
                let tracker = item.text.components(separatedBy: " · ").map { field in
                    switch field {
                    case "todo": "To do"
                    case "in_progress": "In progress"
                    case "in_review": "In review"
                    case "high", "urgent", "medium", "low": field.capitalized + " priority"
                    default: field.replacingOccurrences(of: "_", with: " ")
                    }
                }
                Text(verbatim: (["Tracker"] + tracker).joined(separator: " · "))
                    .font(.footnote).foregroundStyle(Color.primary.opacity(0.76))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // An Epic's own tickets say more than its completed count: what is
    // running, what waits on the operator and what has not started.
    private func memberStates(total: Int) -> [Tally] {
        // A filtered subset must not stand in for the full Epic.
        guard let rows = page?.sections.first(where: { $0.id == "members" })?.visibleRows,
              rows.count == total else { return [] }
        var counts = [String: Int]()
        for row in rows {
            let name = ticketState(row, first: row.detail?.components(separatedBy: " · ").first) ?? "To do"
            // Group dependency explanations without creating one segment per key.
            let group = Self.stateGroup(name)
            let label = Self.stateStyle(group) == nil ? "To do" : group
            counts[label, default: 0] += 1
        }
        let order = ["Done", "Finished", "Running", "In progress", "Working", "Repairing", "Starting", "Queued",
                     "Needs you", "Needs review", "In review", "Failed", "Ready", "Blocked", "Can’t start", "Held", "Waiting", "To do"]
        func rank(_ name: String) -> Int { name == "Other" ? order.count + 1 : order.firstIndex(of: name) ?? order.count }
        return counts.map { Tally(count: $0.value, label: $0.key) }
            .sorted { rank($0.label) == rank($1.label) ? $0.label < $1.label : rank($0.label) < rank($1.label) }
    }

    private func memberLegend(_ members: [Tally]) -> AttributedString {
        var text = AttributedString()
        for (index, member) in members.enumerated() {
            if index > 0 { text.append(AttributedString("\u{2003}")) }
            let label = member.label.replacingOccurrences(of: " ", with: "\u{00a0}")
            var part = AttributedString("\(member.count)\u{00a0}\(label)")
            part.swiftUI.foregroundColor = Self.stateStyle(member.label)?.1 ?? Color.primary.opacity(0.75)
            text.append(part)
        }
        return text
    }

    // Mark only the rows that wait on the operator, so they stand out in a
    // long list of healthy ones.
    private func urgency(_ item: Screen.Row) -> Color? {
        guard ["row", "timeline", "link"].contains(item.kind ?? "row") else { return nil }
        let detail = item.detail?.components(separatedBy: " · ") ?? []
        for field in [item.status?.text].compactMap({ $0 }) + detail.prefix(2) {
            switch field {
            case "Needs you", "Needs review", "Review due", "Repair due", "Blocked", "Can’t start": return .orange
            case "Check failed", "Failed", "fail": return .red
            default: continue
            }
        }
        return nil
    }

    // An older server sends a queue ticket's priority and difficulty as bare
    // words. Name them only when the words themselves settle which is which:
    // both present in the server's order, or one that only one scale uses.
    static func labeled(_ fields: [String]) -> [String] {
        let priorities = ["urgent", "high", "medium", "low", "none"], difficulties = ["low", "med", "high"]
        var result = fields
        let last = result.count - 1
        if last >= 1, priorities.contains(result[last - 1]), difficulties.contains(result[last]) {
            result[last - 1] += " priority"
            result[last] += " difficulty"
        } else if last >= 0, ["urgent", "medium", "none"].contains(result[last]) {
            result[last] += " priority"
        } else if last >= 0, result[last] == "med" {
            result[last] += " difficulty"
        }
        return result.map { $0 == "none priority" ? "no priority" : $0 }
    }

    @ViewBuilder
    private func content(_ item: Screen.Row) -> some View {
        switch item.kind {
        case "count": LabeledContent(item.text, value: String(item.value ?? 0)).monospacedDigit()
        case _ where item.id == "connection" && dashboardRoute == "/controls":
            connection(item)
        case _ where page?.head?.id == item.id && ["/ticket", "/runs/:id"].contains(page?.route ?? ""):
            detailHeader(item)
        case _ where item.id == "created" && item.metadata.flatMap(Date.forgeTimestamp) != nil:
            fact(item)
        case _ where page?.route == "/runs/:id" && (item.id.hasPrefix("fact-") || item.id.hasPrefix("time-")):
            fact(item)
        case _ where page?.route == "/activity" || item.id.hasPrefix("event-") && item.kind == "timeline":
            event(item)
        case "meter":
            let value = item.value ?? 0, total = item.total ?? 0
            ProgressView(value: Double(value), total: Double(max(total, 1))) {
                Text(verbatim: item.text)
            } currentValueLabel: { Text("\(value) of \(total)") }
            .accessibilityValue("\(value) of \(total)")
        case "notice":
            if item.id == "last", let stamp = item.text.components(separatedBy: " · ").last, let date = Date.forgeTimestamp(stamp) {
                ForgeTime(date: date, prefix: "Last successful scan ")
            } else { Self.notice(item.text, symbol: item.symbol).foregroundStyle(Self.tint(item.tone)) }
        case "metadata" where item.text == "Automation ready" && page?.sections.first(where: { $0.id == "facts" })?.rows.contains(where: { $0.text == "Manual start only" }) == true:
            Self.notice("The ticket is ready, but the queue won’t start it automatically.", symbol: "hand.tap")
        case "metadata" where item.text == "Automation ready" || item.text == "Automation off":
            Self.stateMark(item.text)
        case "metadata" where item.text.hasPrefix("Up next · "):
            LabeledContent("Up next", value: String(item.text.dropFirst("Up next · ".count)))
                .font(.subheadline.monospacedDigit())
        case "metadata" where page?.route == "/cleanup" && item.id.hasPrefix("info-"):
            worktreeInfo(item)
        case "metadata":
            Text(verbatim: item.text)
                .font(.subheadline)
                .foregroundStyle(.primary.opacity(0.86))
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        case "markdown":
            // Inline emphasis only. Never resolve an image, autolink, HTML tag or Markdown destination.
            Group {
                if !item.text.contains(where: { "<[]".contains($0) }),
                   var text = try? AttributedString(markdown: item.text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
                    let _ = text.link = nil
                    Text(text)
                } else { Text(verbatim: item.text) }
            }
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        case _ where showingEpic && item.id == page?.head?.id:
            epic(item, head: true)
        case _ where item.link?.path?.hasPrefix("/queue?epic=") == true ||
            (cached?.savedAt != nil && item.id.hasPrefix("saved-epic-")):
            epic(item, head: false)
        case _ where item.link?.path?.hasPrefix("/runs/") == true ||
            (cached?.savedAt != nil && item.id.hasPrefix("saved-run-")):
            runRow(item)
        case _ where page?.route == "/cleanup" && item.key != nil:
            worktree(item)
        default:
            VStack(alignment: .leading, spacing: 3) {
                if let metadata = item.metadata, item.key == nil || Date.forgeTimestamp(metadata) == nil {
                    if let date = Date.forgeTimestamp(metadata) {
                        ForgeTime(date: date).font(.footnote).foregroundStyle(Color.primary.opacity(0.72))
                    } else { Text(verbatim: metadata).font(.caption).foregroundStyle(.secondary) }
                }
                if let key = item.key, item.text.hasPrefix(key + " · ") {
                    let title = item.facts?.title ?? String(item.text.dropFirst(key.count + 3))
                    let fields = item.detail?.components(separatedBy: " · ") ?? []
                    let state = ticketState(item, first: fields.first)
                    let trailing = Array(fields.dropFirst(fields.first == state ? 1 : 0))
                    ticketLine(key: key, projects: item.facts?.projects ?? [], title: title, state: state, fields: queue ? Self.labeled(trailing) : trailing,
                               stamp: item.metadata.flatMap(Date.forgeTimestamp))
                } else if let symbol = item.symbol {
                    HStack(spacing: 10) {
                        Image(systemName: Self.symbol(symbol))
                            .foregroundStyle(item.tone == nil ? Color.accentColor : Self.tint(item.tone))
                            .frame(width: 20, alignment: .center)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: item.text).font(.subheadline.weight(.semibold))
                            if let detail = item.detail {
                                Text(verbatim: detail).font(.subheadline).foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                } else {
                    HStack(spacing: 10) {
                        ProjectIconRow(ids: item.facts?.projects ?? [], store: iconStore, size: item.detail == nil ? 20 : 32)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: item.text).font(.subheadline.weight(.semibold))
                            if let detail = item.detail {
                                Text(verbatim: detail).font(.subheadline).foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
                if let status = item.status, item.key.map({ !item.text.hasPrefix($0 + " · ") }) ?? true, item.enabled == nil || item.buttons?.first?.intent != "operate" {
                    Self.stateMark(status.text, tone: status.tone)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // The v1 capacity section puts each provider's allowance windows after
    // its slot row. Keep unknown rows visible if the server adds another kind.
    private static func paused(_ page: Screen) -> Bool {
        guard page.route == "/", let rows = page.sections.first(where: { $0.id == "capacity" })?.visibleRows else { return false }
        let providers = rows.filter { $0.text.hasSuffix(" slots") && $0.kind != "meter" }
        return !providers.isEmpty && providers.allSatisfy { $0.detail?.split(separator: "\n").first == "Paused" }
    }

    private func capacity(_ section: Screen.Section, paused: Bool) -> some View {
        let rows = section.visibleRows
        let providers = rows.filter { FilterSheet.provider($0.id) != nil }
        let visible = rows.filter { item in
            if item.id == "host", item.kind == "meter" { return false }
            return !providers.contains { item.id.hasPrefix($0.id + "-") }
        }
        return ForEach(visible) { item in
            if let asset = FilterSheet.providerImage(item.id) {
                let windows = rows.filter { $0.id.hasPrefix(item.id + "-") }
                providerRow(item, asset: asset, windows: windows, paused: paused)
            } else {
                row(item)
                links(item)
            }
        }
    }

    // The dashboard text loses the year and seconds. Use the corresponding
    // live reading instead of trying to parse the abbreviated UTC label.
    private func allowanceReading(_ driver: String) -> LiveValue? {
        guard let status = snapshot?.status else { return nil }
        var reading: LiveValue?
        if case .array(let streams) = status["streams"] {
            reading = streams.first { $0["driver"]?.text == driver }?["quota"]
        }
        if let direct = status["decision"]?["quota"], direct["driver"]?.text == driver,
           let newer = direct["capturedAt"]?.text.flatMap(Date.forgeTimestamp),
           newer > (reading?["capturedAt"]?.text.flatMap(Date.forgeTimestamp) ?? .distantPast) {
            return direct
        }
        return reading
    }

    private func providerRow(_ item: Screen.Row, asset: UIImage, windows: [Screen.Row], paused: Bool) -> some View {
        let parts = item.text.components(separatedBy: " · ")
        let name = parts.first ?? item.text
        let lines = (item.detail ?? "").split(separator: "\n").map(String.init)
        let key = "capacity:" + item.id
        let expanded = live?.folded(key).map { !$0 } ?? expandedProviders.contains(item.id)
        let reading = expanded ? allowanceReading(item.id) : nil
        let reason = lines.first ?? ""
        let disclosure = Button {
            if expanded { expandedProviders.remove(item.id) } else { expandedProviders.insert(item.id) }
            try? live?.rememberFold(key, folded: expanded)
        } label: {
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 9) {
                    FilterSheet.mark(asset, size: 21)
                    Text(verbatim: name).font(.headline)
                    Spacer(minLength: 0)
                    if parts.count > 1 {
                        Text(verbatim: parts.dropFirst().joined(separator: " · "))
                            .font(.footnote.monospacedDigit()).foregroundStyle(Color.primary.opacity(0.72))
                    }
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.caption.bold()).foregroundStyle(Color.primary.opacity(0.72)).accessibilityHidden(true)
                }
                if !reason.isEmpty && !paused {
                    if Self.stateStyle(reason) != nil { Self.stateMark(reason) }
                    else { Text(verbatim: reason).font(.subheadline).foregroundStyle(Color.primary.opacity(0.72)) }
                }
                ForEach(windows) { window in
                    allowance(window, expanded: expanded, reading: reading)
                }
                if !expanded && windows.isEmpty, let info = lines.dropFirst().first(where: { !$0.hasPrefix("Read ") }) {
                    Text(verbatim: info).font(.footnote).foregroundStyle(Color.primary.opacity(0.72))
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(expanded ? "Hide \(name) details" : "Show \(name) details")
        .accessibilityHint(expanded ? "Collapses provider details" : "Expands provider details")
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                target(disclosure, item.menu, path: pagePath, item: item)
                buttons(item.buttons, path: pagePath, item: item).buttonStyle(.borderless)
            }
            if expanded {
                ForEach(Array(lines.dropFirst().enumerated()), id: \.offset) { _, line in
                    let pair = line.components(separatedBy: " · ")
                    if line.hasPrefix("Read "), let stamp = reading?["capturedAt"]?.text.flatMap(Date.forgeTimestamp) {
                        ForgeTime(date: stamp, prefix: "Read ").font(.footnote)
                    } else if pair.count == 2 {
                        LabeledContent(pair[0], value: pair[1]).font(.subheadline)
                    } else { Text(verbatim: line).font(.footnote).foregroundStyle(Color.primary.opacity(0.72)) }
                }
                let direct = Set((item.buttons ?? []).map(\.id))
                HStack {
                    Spacer()
                    buttons(item.menu?.filter { !direct.contains($0.id) }, path: pagePath, item: item)
                }.buttonStyle(.borderless)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color(uiColor: FactoryScene.canvas))
    }

    private func allowance(_ item: Screen.Row, expanded: Bool, reading: LiveValue?) -> some View {
        let parts = item.text.components(separatedBy: " · ")
        let reserve = parts.dropFirst().compactMap { part -> Double? in
            guard part.hasPrefix("Reserve "), part.hasSuffix("%"),
                  let value = Double(part.dropFirst(8).dropLast()), (0...100).contains(value) else { return nil }
            return value
        }.first
        let reset: Date? = {
            guard case .array(let windows) = reading?["windows"], let driver = reading?["driver"]?.text,
                  let window = windows.first(where: { driver + "-" + ($0["name"]?.text ?? "") == item.id })
                else { return nil }
            return window["resetsAt"]?.text.flatMap(Date.forgeTimestamp)
        }()
        let detail = parts.dropFirst().filter { reset == nil || !$0.hasPrefix("Resets ") }.map { part in
            if part.hasPrefix("Reserve "), let reserve { return "Reserve \(Int(reserve.rounded()))%" }
            return part
        }.joined(separator: " · ")
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Text(verbatim: parts.first ?? item.text)
                    .font(.footnote.weight(.medium)).foregroundStyle(Color.primary.opacity(0.72))
                    .frame(minWidth: 64, alignment: .leading)
                if let remaining = item.value, (0...100).contains(remaining), item.total == 100 {
                    let low = Double(remaining) <= (reserve ?? 0)
                    GeometryReader { proxy in
                        ZStack(alignment: .leading) {
                            Capsule().fill(.quaternary)
                            Capsule().fill(low ? Color.orange : Self.runningColor)
                                .frame(width: proxy.size.width * CGFloat(remaining) / 100)
                            if let reserve {
                                Rectangle().fill(Color(uiColor: FactoryScene.canvas))
                                    .frame(width: 2).offset(x: max(0, proxy.size.width - 2) * reserve / 100)
                            }
                        }
                    }
                    .frame(height: 6).accessibilityHidden(true)
                    ZStack(alignment: .trailing) {
                        Text("100% left").hidden().accessibilityHidden(true)
                        Text("\(remaining)% left").foregroundStyle(low ? Color.orange : .primary)
                    }
                    .font(.footnote.monospacedDigit().weight(.semibold))
                } else {
                    Spacer(minLength: 0)
                    Text(verbatim: item.detail ?? "Unavailable").font(.footnote).foregroundStyle(Color.primary.opacity(0.72))
                }
            }
            if expanded {
                Group {
                    if let reset {
                        ForgeTime(date: reset, countdown: true, prefix: (detail.isEmpty ? "" : detail + " · ") + "Resets ")
                    } else if !detail.isEmpty { Text(verbatim: detail) }
                }.font(.caption).foregroundStyle(Color.primary.opacity(0.72))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }.accessibilityElement(children: .combine)
    }

    private struct Tally: Identifiable {
        let count: Int
        let label: String
        var id: String { label }
    }

    // The summary carries its counts as "N label" fields. Lift those into
    // tiles and keep every other field as the sentence it was.
    private static func tallies(_ text: String?) -> (counts: [Tally], rest: String) {
        var counts = [Tally](), rest = [String]()
        for field in (text ?? "").components(separatedBy: " · ") where !field.isEmpty {
            if let match = field.wholeMatch(of: #/([0-9]{1,6}) (running|needs? you|queued|ready|held)/#), let count = Int(match.1),
               !counts.contains(where: { $0.label == match.2 }) {
                counts.append(Tally(count: count, label: String(match.2)))
            } else { rest.append(field) }
        }
        return (counts, rest.joined(separator: " · "))
    }

    private func liveCounts(_ facts: Screen.Row.Facts?) -> [Tally]? {
        guard let facts, let queued = facts.queued else { return nil }
        if let running = facts.running, let attention = facts.attention {
            return [Tally(count: running, label: "running"), Tally(count: attention, label: attention == 1 ? "needs you" : "need you"),
                    Tally(count: queued, label: "queued")]
        }
        if let ready = facts.readyCount, let held = facts.held {
            return [Tally(count: queued, label: "queued"), Tally(count: ready, label: "ready"), Tally(count: held, label: "held")]
        }
        return nil
    }

    private func tallyColor(_ tally: Tally) -> Color {
        guard tally.count > 0 else { return .secondary }
        switch tally.label {
        case "running": return .blue
        case "needs you", "need you", "held": return Self.attentionColor
        case "queued": return .indigo
        case "ready": return Self.readyColor
        default: return .accentColor
        }
    }

    @ViewBuilder private func statusStrip(_ item: Screen.Row, paused: Bool) -> some View {
        let title = Self.tallies(item.text), note = Self.tallies(item.detail)
        let counts = liveCounts(item.facts) ?? (title.counts + note.counts.filter { extra in !title.counts.contains { $0.label == extra.label } })
        let idle = dashboardRoute == "/" && counts.count == 3 && counts.allSatisfy { $0.count == 0 }
        VStack(alignment: .leading, spacing: 8) {
            if idle {
                HStack(spacing: 12) {
                    let color: Color = paused ? .orange : Self.runningColor
                    Image(systemName: paused ? "pause.fill" : "checkmark")
                        .font(.headline).foregroundStyle(color).frame(width: 38, height: 38)
                        .background(color.opacity(0.14), in: Circle()).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(paused ? "Automation paused" : "No active work").font(.headline)
                        if !note.rest.isEmpty {
                            Text(verbatim: note.rest).font(.subheadline).foregroundStyle(Color.primary.opacity(0.72))
                        }
                    }
                }.padding(.vertical, 4)
            }
            if !title.rest.isEmpty {
                let parts = title.rest.components(separatedBy: " · ")
                if queue, let state = parts.first, state == "Queue on" || state == "Queue held" {
                    Self.stateMark(state)
                    ForEach(Array(parts.dropFirst()), id: \.self) { part in
                        let fields = part.split(separator: " ", maxSplits: 1)
                        if fields.count == 2, let date = Date.forgeTimestamp(String(fields[1])) {
                            ForgeTime(date: date, countdown: true, prefix: String(fields[0]) + " ").font(.subheadline)
                        } else { Text(verbatim: part).font(.subheadline) }
                    }
                } else { Text(verbatim: title.rest).font(.subheadline.weight(.semibold)).foregroundStyle(.primary) }
            }
            if !idle && paused { Self.stateMark("Paused") }
            if !idle && !counts.isEmpty {
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 6) { ForEach(counts) { tile($0, in: item) } }
                } else {
                    HStack(spacing: 8) { ForEach(counts) { tile($0, in: item) } }
                }
            }
            if !idle && !note.rest.isEmpty {
                Text(verbatim: note.rest).font(.footnote).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func focusSection(_ id: String) {
        list.folded.remove(id)
        focusedSection = focusedSection == id ? nil : id
    }

    @ViewBuilder private func tile(_ tally: Tally, in item: Screen.Row) -> some View {
        let color = tallyColor(tally)
        let route = tally.label == "queued" ? "/queue" : "/runs"
        let open = dashboardRoute == "/" ? item.menu?.first(where: { $0.intent == "navigate" && $0.values?["route"] == route }) : nil
        let queueSection: String? = queue ? ["queued": "mine", "ready": "next", "held": "held"][tally.label] : nil
        let target = queueSection.flatMap { id in
            tally.count > 0 && page?.sections.contains(where: { $0.id == id && !$0.visibleRows.isEmpty }) == true ? id : nil
        }
        let needsAction = (tally.label == "needs you" || tally.label == "need you") && tally.count > 0
        let needs = needsAction ? (page?.sections.first { $0.id == "needs" }?.visibleRows ?? []) : []
        let mixed = !needs.isEmpty && (needs.count != tally.count || !needs.allSatisfy { $0.link?.path?.hasPrefix("/runs/") == true })
        let active = focusedSection != nil && focusedSection == (mixed ? "needs" : target)
        let face = VStack(alignment: .leading, spacing: 0) {
            Text(String(tally.count)).font(.title3.weight(.bold).monospacedDigit()).foregroundStyle(color)
            Text(verbatim: tally.label).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .background(color.opacity(active ? 0.22 : 0.12), in: RoundedRectangle(cornerRadius: 10))
        .overlay { if active { RoundedRectangle(cornerRadius: 10).strokeBorder(color, lineWidth: 2) } }
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(tally.count) \(tally.label)")
        if let id = mixed && open != nil ? "needs" : target {
            Button { focusSection(id) } label: { face }
                .buttonStyle(.plain)
                .accessibilityAddTraits(active ? .isSelected : [])
                .accessibilityHint(active ? "Show all sections" : "Show only \(tally.label)")
                .help(active ? "Show all sections" : "Show only \(tally.label)")
        } else if let open, tally.count > 0 {
            Button {
                if tally.label == "running" {
                    follow("/runs?state=running", false)
                } else if !needs.isEmpty {
                    follow("/runs?state=waiting", false)
                } else {
                    invoke(open, path: nil, item: item, section: nil)
                }
            } label: { face }
                .buttonStyle(.plain)
                .disabled(!enabled(open, path: nil, item: item, section: nil))
                .accessibilityHint(needs.isEmpty ? "Opens " + open.text : "Opens waiting runs")
                .help("Open " + open.text)
        } else { face }
    }

    @ViewBuilder private func scheduleTime(_ line: String) -> some View {
        let schedule = snapshot?.config?["schedule"]
        if line.hasPrefix("Pauses "), let date = schedule?["offAt"]?.text.flatMap(Date.forgeTimestamp) {
            ForgeTime(date: date, countdown: true, prefix: "Pauses ")
        } else if line.hasPrefix("Resumes "), let date = schedule?["onAt"]?.text.flatMap(Date.forgeTimestamp) {
            ForgeTime(date: date, countdown: true, prefix: "Resumes ")
        } else if let date = snapshot?.status["decision"]?["at"]?.text.flatMap(Date.forgeTimestamp),
                  line.hasPrefix("Next check ") || line.hasPrefix("Last check ") {
            if line.hasPrefix("Next check ") {
                let seconds: Double = if case .number(let value) = snapshot?.config?["pollSeconds"] { value } else { 60 }
                ForgeTime(date: date.addingTimeInterval(seconds), countdown: true, prefix: "Next check ")
            } else { ForgeTime(date: date, prefix: "Last check ") }
        } else { Text(verbatim: line) }
    }

    private func connection(_ item: Screen.Row) -> some View {
        let connected = live?.connection == .live
        let online = live?.canWrite == true
        let label = connected ? "Live" : online ? "Polling" : "Offline · Read only"
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(verbatim: item.text).font(.headline)
                Spacer()
                HStack(spacing: 5) {
                    Image(systemName: online ? "wifi" : "wifi.slash").accessibilityHidden(true)
                    Text(label)
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(connected ? Self.runningColor : online ? Color.accentColor : .orange)
            }
            if let timing = item.detail, !timing.isEmpty {
                ForEach(timing.components(separatedBy: "\n"), id: \.self) { line in
                    scheduleTime(line).font(.subheadline).foregroundStyle(Color.primary.opacity(0.76))
                }
            }
        }.padding(.vertical, 4)
    }

    @ViewBuilder private func waitingAction(_ head: Screen.Row, page: Screen) -> some View {
        let wait = page.sections.first { $0.id == "progress" }?.rows.first { $0.text == "Waiting for" }?.detail
        if let command = head.menu?.first(where: { $0.intent == "session" }) {
            VStack(alignment: .leading, spacing: 10) {
                if let reason = head.attention ?? wait {
                    Text(verbatim: reason.prefix(1).uppercased() + reason.dropFirst()).font(.headline)
                }
                decisionAction(command, item: head)
            }.listRowBackground(Color(uiColor: FactoryScene.canvas))
        }
    }

    private func detailHeader(_ item: Screen.Row) -> some View {
        let run = page?.route == "/runs/:id"
        let job = jobs[item.id]
        let provider = FilterSheet.providerImage(item.provider ?? job?["providerDriver"]?.text ?? job?["modelSelection"]?["instanceId"]?.text)
        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 7) {
                if run, let provider { FilterSheet.mark(provider, size: 18) }
                if run, let providerName = FilterSheet.provider(item.provider ?? job?["providerDriver"]?.text)?.name {
                    Text(verbatim: providerName).font(.subheadline.weight(.medium))
                }
                if !run, let latest = page?.sections.first(where: { $0.id == "runs" })?.rows.first?.status {
                    Self.stateMark(latest.text, tone: latest.tone)
                    if let status = item.status {
                        Text("Tracker · " + status.text).font(.subheadline).foregroundStyle(.secondary)
                    }
                } else if let status = item.status { Self.stateMark(status.text, tone: status.tone) }
            }
            if let title = run ? item.detail : item.text, !title.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    ProjectIconRow(ids: item.facts?.projects ?? [], store: iconStore, size: 22)
                    Text(verbatim: title).font(.headline).fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                }
            }
            if let note = run ? item.metadata : item.detail, !note.isEmpty {
                Text(verbatim: run ? note : ticketMetadata(note, item: item))
                    .font(.subheadline).foregroundStyle(Color.primary.opacity(0.75))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
    }

    private func ticketMetadata(_ note: String, item: Screen.Row) -> String {
        var seen = Set<String>()
        let fields = note.components(separatedBy: " · ")
        return fields.filter { field in
            let key = field.lowercased()
            if key == item.facts?.difficulty?.lowercased(), fields.contains(where: { $0.hasSuffix(" difficulty") }) { return false }
            return seen.insert(key).inserted
        }.joined(separator: " · ")
    }

    private func fact(_ item: Screen.Row) -> some View {
        let date = item.metadata.flatMap(Date.forgeTimestamp)
        let raw = item.detail ?? item.metadata
        let value = item.id.hasPrefix("time-") && raw?.hasSuffix("%") == true ? raw.map { $0 + " of run" } : raw
        let image = item.text == "Provider" ? FilterSheet.providerImage(value) : nil
        let label = HStack(spacing: 6) {
            if let image { FilterSheet.mark(image) }
            Text(verbatim: item.text).font(.subheadline).foregroundStyle(Color.primary.opacity(0.75))
        }
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) {
                label.fixedSize()
                Spacer()
                if let date { ForgeTime(date: date).font(.subheadline.weight(.medium)).fixedSize() }
                else if let value { Text(verbatim: value).font(.subheadline.weight(.medium)).fixedSize() }
            }
            VStack(alignment: .leading, spacing: 4) {
                label
                if let date { ForgeTime(date: date).font(.subheadline) }
                else if let value { Text(verbatim: value).font(.subheadline).fixedSize(horizontal: false, vertical: true) }
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var selfRunPath: String? {
        guard page?.route == "/runs/:id", let id = page?.head?.id else { return nil }
        return Screen.Link.runPath(id)
    }

    private func event(_ item: Screen.Row) -> some View {
        let linksElsewhere = item.link?.path != nil && item.link?.path != selfRunPath
        let eventIcons = ["job.pr": "arrow.triangle.pull", "job.created": "play.circle", "job.review": "eye",
                          "job.complete": "checkmark.circle", "job.failed": "exclamationmark.triangle"]
        let symbol = item.detail.flatMap { eventIcons[$0] } ?? (linksElsewhere ? "play.circle.fill" : "clock")
        return HStack(alignment: .top, spacing: 10) {
            Image(systemName: symbol)
                .foregroundStyle(.tint).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: item.text).font(.subheadline.weight(.medium))
                let stamp = item.metadata.flatMap(Date.forgeTimestamp)
                let kind = item.detail.flatMap { eventIcons[$0] == nil ? $0.replacingOccurrences(of: ".", with: " ").replacingOccurrences(of: "_", with: " ") : nil }
                Group {
                    if let stamp { ForgeTime(date: stamp, suffix: kind.map { " · " + $0 } ?? "") }
                    else { Text(verbatim: [item.metadata, kind].compactMap { $0 }.joined(separator: " · ")) }
                }.font(.footnote).foregroundStyle(Color.primary.opacity(0.72))
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // Storage v1 omits missing values and deduplicates paths. Match against
    // the selected row and filter catalog instead of assuming fixed offsets.
    private func worktreeInfo(_ item: Screen.Row) -> some View {
        let folder = page?.sections.first(where: { $0.id == "folder0" })?.visibleRows.first
        let fields = page?.filters?.fields ?? []
        let value = item.text
        let field: (String, String)? = {
            if value == folder?.key { return ("Worktree", "folder") }
            if fields.first(where: { $0.key == "repository" })?.options.contains(where: { $0.id == value }) == true {
                return ("Repository", "externaldrive")
            }
            if folder?.detail?.components(separatedBy: " · ").first == value { return ("Branch", "arrow.triangle.branch") }
            if value.wholeMatch(of: #/[0-9a-fA-F]{7,64}/#) != nil { return ("Commit", "number") }
            if fields.first(where: { $0.key == "ownership" })?.options.contains(where: { $0.id == value }) == true {
                return ("Owner", "person.2")
            }
            return nil
        }()
        return VStack(alignment: .leading, spacing: 4) {
            if let field {
                Label(field.0, systemImage: field.1).font(.footnote.weight(.medium))
                    .foregroundStyle(Color.primary.opacity(0.72))
            }
            let owner = fields.first { $0.key == "ownership" }?.options.first { $0.id == value }?.title
            Text(verbatim: field?.0 == "Owner" ? owner ?? value : value).font(.subheadline.monospaced()).textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 3)
    }

    private func worktree(_ item: Screen.Row) -> some View {
        let parts = (item.metadata ?? "").components(separatedBy: " · ")
        return VStack(alignment: .leading, spacing: 5) {
            HStack {
                Image(systemName: "folder").foregroundStyle(.tint).accessibilityHidden(true)
                Text(verbatim: item.text).font(.subheadline.weight(.semibold))
                Spacer()
                if let state = item.storageState ?? (parts.count > 1 ? parts.last : nil) { Self.stateMark(state) }
            }
            if let detail = item.detail {
                Text(verbatim: [item.facts?.repository ?? parts.first, detail].compactMap { $0 }.joined(separator: " · "))
                    .font(.footnote).foregroundStyle(Color.primary.opacity(0.75))
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    // The identifier always starts the first line. Status stays aligned
    // across the list and moves below the key at larger text sizes.
    private func ticketHeading(_ key: String, state: String?, tone: String? = nil, stamp: Date? = nil) -> some View {
        let code = HStack(alignment: .firstTextBaseline, spacing: 7) {
            Text(verbatim: key).font(.subheadline.monospaced().weight(.semibold))
                .foregroundStyle(Color.primary.opacity(0.86))
            if let stamp {
                ForgeTime(date: stamp).font(.footnote).foregroundStyle(Color.primary.opacity(0.72))
            }
        }
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                code.fixedSize()
                Spacer(minLength: 0)
                if let state { Self.stateMark(state, tone: tone).fixedSize() }
            }
            VStack(alignment: .leading, spacing: 5) {
                code
                if let state { Self.stateMark(state, tone: tone) }
            }
        }
    }

    // Prefer server status. Older Queue v1 pages carry only detail text.
    private func ticketState(_ item: Screen.Row, first: String?) -> String? {
        if let status = item.status { return status.text }
        if let first, Self.stateStyle(first) != nil { return first }
        if item.id.hasPrefix("report-") { return "Needs review" }
        if item.id.hasPrefix("plan:") { return "Queued" }
        if showingEpic { return first?.isEmpty == false ? "Held" : "To do" }
        if queue, ["sessions", "reports"].contains(destination) {
            return item.buttons?.contains { $0.intent == "review" } == true ? "Ready" : "Held"
        }
        if queue, item.menu?.contains(where: { $0.intent == "investigate" }) == true { return "Held" }
        return nil
    }

    // A level has its own shape and color, so a list can be scanned without reading.
    private static func levelMark(_ text: String) -> (field: String, image: UIImage, color: Color)? {
        let words = text.lowercased().components(separatedBy: " ")
        guard words.count == 2 else { return nil }
        let level = words[0], field: String, color: Color?
        switch words[1] {
        case "priority":
            field = "priorities"
            color = ["urgent": .red, "high": attentionColor, "medium": .blue, "low": .secondary][level]
        case "difficulty":
            field = "difficulties"
            color = ["low": runningColor, "med": attentionColor, "medium": attentionColor, "high": .red][level]
        default: return nil
        }
        guard let color, let image = FilterSheet.optionImage(field, value: field == "difficulties" && level == "medium" ? "med" : level)
            else { return nil }
        return (field, image, color)
    }

    private func ticketLine(key: String, projects: [String], title: String, state: String?, fields: [String], stamp: Date?) -> some View {
        // Use symbols for ranked fields only. Keep unfamiliar data verbatim.
        let marks = fields.compactMap(Self.levelMark)
        let words = fields.filter { Self.levelMark($0) == nil }
        let note = words.map { field -> Text in
            if field.hasPrefix("Predicted ") {
                return Text("\(Image(systemName: "cpu")) \(field.dropFirst(10))")
            }
            return Text(verbatim: field)
        }.enumerated().reduce(Text("")) { $1.offset == 0 ? $1.element : Text("\($0)  \($1.element)") }
        let dependency = state?.hasPrefix("After ") == true
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                ProjectIconRow(ids: projects, store: iconStore)
                ticketHeading(key, state: dependency ? "Blocked" : state, stamp: stamp)
            }
            Text(verbatim: title).font(.subheadline.weight(.medium))
                .fixedSize(horizontal: false, vertical: true)
            if dependency, let state {
                Label(state, systemImage: "arrow.turn.down.right")
                    .font(.footnote.monospaced()).foregroundStyle(Color.primary.opacity(0.78))
            }
            if !fields.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    // The row's accessibility value reads the levels in words.
                    ForEach(marks, id: \.field) { mark in
                        FilterSheet.mark(mark.image, size: markSize, color: mark.color)
                            .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
                    }
                    if !words.isEmpty { note.font(.footnote).foregroundStyle(Color.primary.opacity(0.74)) }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 3)
    }

    private func runRow(_ item: Screen.Row) -> some View {
        let job = jobs[item.id]
        let provider = item.provider ?? job?["providerDriver"]?.text ?? job?["modelSelection"]?["instanceId"]?.text
        let asset = FilterSheet.providerImage(provider)
        let active = (job?["state"]?.text ?? item.facts?.state) == "running"
        let workflow = snapshot?.repairRuns[item.id]
        let detail = workflow.map { key in
            [snapshot?.projectNames[key.project], key.file].compactMap { $0 }.joined(separator: " · ")
        } ?? (active ? job?["title"]?.text ?? item.facts?.title ?? item.detail : item.detail)
        let end = job?["completedAt"]?.text ?? job?["dismissedAt"]?.text
        let started = item.metadata ?? item.facts?.startedAt ?? job?["createdAt"]?.text
        let stamp = (end ?? started).flatMap(Date.forgeTimestamp)
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                ProjectIconRow(ids: item.facts?.projects ?? [], store: iconStore)
                if let asset { FilterSheet.mark(asset, size: 16) }
                ticketHeading(item.text, state: item.status?.text, tone: item.status?.tone, stamp: stamp)
            }
            if let reason = item.attention, !reason.isEmpty {
                Text(verbatim: reason.prefix(1).uppercased() + reason.dropFirst()).font(.subheadline.weight(.semibold)).foregroundStyle(.orange)
            }
            if let detail {
                Text(verbatim: detail).font(.subheadline.weight(.medium))
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 3)
    }

    private func matchesActiveDetail(_ item: Screen.Row) -> Bool {
        guard companion, let active = activeDetailID else { return false }
        if item.id == active || item.key?.uppercased() == active { return true }
        guard let link = item.link?.path else { return false }
        if link.hasPrefix("/runs/") { return String(link.dropFirst(6)) == active }
        if link.hasPrefix("/queue?ticket=") {
            return String(link.dropFirst("/queue?ticket=".count)).uppercased() == active
        }
        return false
    }

    private func canOpen(_ item: Screen.Row?) -> Bool {
        guard standalone && (offline || failed) else { return true }
        guard let path = item?.link?.path else { return false }
        if path.hasPrefix("/runs/") {
            return live?.preview("/runs/:id", input: ["id": String(path.dropFirst(6))]) != nil
        }
        guard let ticket = URLComponents(string: path)?.queryItems?.first(where: { $0.name == "ticket" })?.value else { return false }
        return live?.preview("/ticket", input: ["id": ticket]) != nil
    }

    private func rowDescription(_ item: Screen.Row) -> String {
        let job = jobs[item.id]
        let provider = FilterSheet.provider(item.provider ?? job?["providerDriver"]?.text)?.name
        let metadata = item.metadata ?? job?["completedAt"]?.text ?? job?["dismissedAt"]?.text ?? job?["createdAt"]?.text
        let stamp = metadata.flatMap(Date.forgeTimestamp)?.formatted(date: .abbreviated, time: .standard) ?? metadata
        // The icons carry the projects the text leaves out.
        let fields = item.detail?.components(separatedBy: " · ") ?? []
        let projects = (item.facts?.projects ?? []).compactMap { snapshot?.projectNames[$0] }.filter { !fields.contains($0) }
        return ([item.facts?.pinned == true ? "Pinned" : nil, item.detail, item.status?.text, item.attention, provider, stamp].compactMap { $0 } + projects)
            .joined(separator: ", ")
    }

    @ViewBuilder
    private func row(_ item: Screen.Row) -> some View {
        let selfLink = item.link?.path != nil && item.link?.path == selfRunPath
        let path = (item.link == nil || selfLink) ? pagePath : item.link?.path
        let selectable = page?.selection?.members.contains(item.id) == true
        let toggle = queue || inspectingFolder ? nil : item.menu?.first { $0.intent == "expand" }
        let selecting = selectable && list.selecting
        let selected = list.selected.contains(item.id)
        let activeRow = matchesActiveDetail(item)
        let visibleMenu = inspectingFolder ? item.menu?.filter { !["expand", "select"].contains($0.intent) }
            : selfLink ? item.menu?.filter { $0.intent != "open" } : item.menu
        HStack(spacing: 6) {
            if let drag = item.drag, let plan = drag["plan"] { handle(plan, item.text).disabled(readOnly) }
            if (item.link != nil && !selfLink && path != nil) || selecting || toggle != nil {
                let main = Button {
                    if selecting { list.toggle(item.id, in: page?.selection?.ids ?? []) }
                    else if let toggle { invoke(toggle, path: path, item: item, section: nil) }
                    else if let path { navigate(path) }
                } label: {
                    HStack {
                        if selecting { Image(systemName: selected ? "checkmark.circle.fill" : "circle") }
                        content(item)
                        if !selecting, toggle != nil || item.buttons?.isEmpty != false {
                            Image(systemName: standalone && toggle != nil ? "chevron.forward" : toggle?.symbol ?? "chevron.forward").font(.caption.weight(.semibold))
                                .foregroundStyle(Color.primary.opacity(readOnly ? 0.16 : 0.48)).accessibilityHidden(true)
                        }
                    }.frame(minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(ReadableRowStyle()).accessibilityLabel(item.text)
                    .accessibilityValue(rowDescription(item))
                    .accessibilityAddTraits(selected || activeRow ? .isSelected : [])
                if selecting { main.disabled(readOnly) }
                else { target(main.disabled(!canOpen(item)), visibleMenu, path: path, item: item) }
            } else if let menu = visibleMenu, !menu.isEmpty {
                target(content(item).accessibilityElement(children: .contain), menu, path: path, item: item)
            } else {
                content(item).textSelection(.enabled)
            }
            if let value = item.enabled, let action = item.buttons?.first, action.intent == "operate" {
                Toggle(action.text, isOn: Binding(get: { changing == item.id ? !value : value },
                    set: { _ in invoke(action, path: path, item: item, section: nil) }))
                    .labelsHidden().accessibilityLabel(action.text)
                    .disabled(!enabled(action, path: path, item: item, section: nil))
            } else if !selecting && !item.id.hasPrefix("report-") { buttons(item.buttons, path: path, item: item).buttonStyle(.borderless) }
            if (item.link == nil || item.id.hasPrefix("report-")), !selecting, let menu = visibleMenu, !menu.isEmpty,
               item.id.hasPrefix("report-") || page?.selection != nil || item.links != nil && page?.route != "/runs/:id" || dashboardRoute != nil && item.enabled == nil {
                if menu.count == 1, menu.first?.symbol != nil {
                    buttons(menu, path: path, item: item).buttonStyle(.borderless)
                } else {
                    Menu {
                        buttons(menu, path: path, item: item, menu: true)
                    } label: {
                        Image(systemName: "ellipsis.circle")
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("More actions for " + item.text)
                    .help("More actions for " + item.text)
                }
            }
        }
        .listRowInsets(EdgeInsets(
            top: item.kind == "metadata" ? 5 : 7,
            leading: 16,
            bottom: !selecting && !(item.links ?? []).isEmpty ? 2 : (item.kind == "metadata" ? 5 : 7),
            trailing: 10
        ))
        .listRowBackground(Color(uiColor: FactoryScene.canvas)
            .overlay(activeRow ? Color.accentColor.opacity(0.14) : Color.clear)
            .overlay(alignment: .leading) {
                if let color = urgency(item) ?? (activeRow ? Color.accentColor : nil) {
                    Rectangle().fill(color).frame(width: 3).accessibilityHidden(true)
                }
            })
        .opacity(moving != nil && moving == item.drag?["plan"] ? 0 : 1)
        .listRowSeparator(selecting || (item.links ?? []).isEmpty ? .automatic : .hidden, edges: .bottom)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if !readOnly && !list.selecting {
                ForEach((item.menu ?? []).filter { $0.swipe == true }.prefix(3)) { action in
                    Button(role: action.destructive == true ? .destructive : nil) {
                        invoke(action, path: path, item: item, section: nil)
                    } label: {
                        Image(systemName: Self.symbol(action.symbol)).accessibilityLabel(action.text)
                    }
                    .help(action.denial ?? action.text)
                    .disabled(!enabled(action, path: path, item: item, section: nil))
                }
            }
        }
    }

    @ViewBuilder
    private func links(_ item: Screen.Row) -> some View {
        let selecting = list.selecting && page?.selection?.members.contains(item.id) == true
        // List promotes a context menu to the enclosing cell. Give each
        // nested link a separate cell, visually joined to its owning row.
        if !selecting {
            ForEach(item.links ?? []) { link in
                if let url = link.url {
                    let button = Button { browser(url.absoluteString) } label: {
                        HStack(spacing: 6) {
                            Image(systemName: Self.symbol(link.symbol, fallback: "arrow.up.right"))
                                .foregroundStyle(.tint)
                                .font(.footnote.weight(.semibold))
                                .accessibilityHidden(true)
                            Text(verbatim: link.text)
                                .font(.subheadline.weight(.medium))
                        }
                        .foregroundStyle(Color.primary.opacity(0.85))
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .accessibilityLabel(link.text)
                    .buttonStyle(.borderless)
                    .help(link.text)
                    target(button, link.menu, path: url.absoluteString)
                        .listRowBackground(Color(uiColor: FactoryScene.canvas))
                        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 4, trailing: 16))
                        .listRowSeparator(.hidden, edges: .top)
                        .listRowSeparator(link.id == item.links?.last?.id ? .automatic : .hidden, edges: .bottom)
                }
            }
        }
    }
}

// Observe the session outside the shared renderer so read-only screens need no store.
struct StartScreen: View {
    @ObservedObject var live: LiveStore
    let screen: ScreenView
    var queue = false
    @Environment(\.scenePhase) private var phase

    var companion: ScreenView?
    @AppStorage("forgeSplitFraction") private var fraction: Double = 0.45
    @GestureState private var drag: CGFloat = 0
    @AppStorage("forgeListHidden") private var listHidden = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var inspector: ((String, [String: String]) -> ScreenView?)?
    @State private var details = [ScreenView]()
    var onInspect: (([String]) -> Void)?

    mutating func restoreInspectors(_ paths: [String]) -> Bool {
        guard let inspector else { return false }
        let restored = paths.compactMap { inspector($0, [:]) }
        guard restored.count == paths.count else { return false }
        _details = State(initialValue: restored)
        return true
    }

    private func divider(available: CGFloat, lower: CGFloat, position: CGFloat) -> some View {
        ZStack {
            Rectangle().fill(.clear).frame(width: 44, height: 56)
            Capsule().fill(.thinMaterial).frame(width: 12, height: 44)
                .overlay { Capsule().fill(.secondary.opacity(0.75)).frame(width: 4, height: 24) }
        }
            .contentShape(Rectangle())
            .accessibilityElement()
            .accessibilityLabel("Resize panes")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { fraction = 0.45 }
            .frame(width: 16).frame(maxHeight: .infinity)
            .background { Divider() }
            .help("Reset pane widths")
            .accessibilityValue(Double(position).formatted(.percent.precision(.fractionLength(0))))
            .accessibilityAdjustableAction { direction in
                fraction = min(1 - lower, max(lower, fraction + (direction == .increment ? 0.05 : -0.05)))
            }
            .gesture(DragGesture(coordinateSpace: .global)
                .updating($drag) { value, state, _ in state = value.translation.width }
                .onEnded { value in
                    fraction = min(1 - lower, max(lower, fraction + value.translation.width / available))
                }.exclusively(before: TapGesture().onEnded { fraction = 0.45 }))
    }

    private func select(_ next: ScreenView?, after index: Int) {
        guard details.count >= index else { return }
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.23)) {
            details.replaceSubrange(index..., with: next.map { [$0] } ?? [])
            onInspect?(details.filter { $0.initialStart.isEmpty }.compactMap(\.address))
        }
    }

    // Keep the originating list at index zero for the lifetime of this tab.
    // A selection replaces only the panes to its right.
    private func column(_ original: ScreenView, index: Int, wide: Bool) -> ScreenView {
        var column = rendered(original, queue: index == 0 ? queue : original.queue)
        let leading = index < details.count
        column.companion = leading
        column.systemBars = index == details.count || (wide && !listHidden && index + 1 == details.count)
        if leading {
            column.activeDetailID = subject(details[index].address)
            column.closeInspector = { select(nil, after: index) }
        }
        if index > 0 {
            column.close = { select(nil, after: index - 1) }
            if !leading { column = pane(column, adjustable: wide) }
        }
        column.follow = { path, copy in
            if wide, !copy, let next = inspector?(path, [:]) {
                select(next, after: index)
            } else { original.follow(path, copy) }
        }
        if let open = original.openDetail {
            column.openDetail = { path, input in
                if wide, let next = inspector?(path, input) { select(next, after: index) }
                else { open(path, input) }
            }
        }
        return column
    }

    private func columns(_ width: CGFloat) -> some View {
        let wide = width >= 580
        let split = wide && !listHidden && !details.isEmpty
        let available = max(1, width - 16)
        let lower = min(260 / available, 0.5)
        let position = min(1 - lower, max(lower, fraction + drag / available))
        let left = available * position
        let stack = [screen] + details
        return HStack(spacing: 0) {
            ForEach(stack.indices, id: \.self) { index in
                let top = index == details.count
                let visible = top || (split && index + 1 == details.count)
                let item = stack[index]
                column(item, index: index, wide: wide)
                    .id(index == 0 ? "root" : item.address)
                    .frame(width: split ? (top ? available - left : left) : width)
                    .frame(width: visible ? nil : 0).clipped()
                    .accessibilityHidden(!visible).allowsHitTesting(visible)
                    .transition(.move(edge: .trailing).combined(with: .opacity))
                if split && !top && visible {
                    divider(available: available, lower: lower, position: position)
                }
            }
        }
        .clipped()
    }

    @ViewBuilder
    private func layout(_ detail: ScreenView) -> some View {
        if inspector != nil {
            GeometryReader { proxy in columns(proxy.size.width) }
        } else if let companion {
            GeometryReader { proxy in
                let width = proxy.size.width
                let split = width >= 580
                HStack(spacing: 0) {
                    if split && !listHidden {
                        let available = width - 16
                        let lower = min(260 / available, 0.5)
                        let position = min(1 - lower, max(lower, fraction + drag / available))
                        rendered(companion, queue: companion.queue)
                            .frame(width: available * position)
                        divider(available: available, lower: lower, position: position)
                    }
                    pane(detail, adjustable: split).id(detail.address)
                }
            }
        } else { detail }
    }

    private func pane(_ screen: ScreenView, adjustable: Bool) -> ScreenView {
        var view = screen
        if adjustable {
            view.listHidden = listHidden
            view.toggleList = { withAnimation(reduceMotion ? nil : .snappy) { listHidden.toggle() } }
        }
        return view
    }

    private func subject(_ address: String?) -> String? {
        guard let address else { return nil }
        let parts = URLComponents(string: address)
        if let epic = parts?.queryItems?.first(where: { $0.name == "epic" })?.value {
            return "epic:" + epic
        }
        if let ticket = parts?.queryItems?.first(where: { $0.name == "ticket" })?.value, !ticket.isEmpty {
            return ticket.uppercased()
        }
        if let path = parts?.path, path.hasPrefix("/runs/") {
            let id = String(path.dropFirst(6))
            return id.isEmpty ? nil : id
        }
        return nil
    }

    private func rendered(_ screen: ScreenView, queue: Bool) -> ScreenView {
        var view = screen
        view.offline = live.connection == .offline
        view.recovery = live.recovery
        view.queue = queue
        if queue { view.epicProjectOrder = live.epicProjectOrder }
        if screen.companion { view.activeDetailID = subject(self.screen.address) }
        view.operations = queue || screen.start != nil || ["/", "/controls"].contains(screen.dashboardRoute ?? "") ? live.starts : []
        let sections = ["models", "upNext", "plans", "ticketKeyRevision"] +
            (queue ? ["jobs", "epics", "pinnedEpics", "sessionTickets", "triageResults", "triageReports", "triageMatches", "triageDecision", "epicDetailsRevision"] : [])
        let overview = screen.dashboardRoute != nil
        if overview || screen.standalone {
            view.snapshot = live.state
            view.jobs = live.jobsByID
        }
        else { view.catalog = live.state.stamp(for: sections) }
        if screen.standalone && screen.address?.hasPrefix("/cleanup") == true {
            view.revision = live.cleanups.sorted { $0.id.uuidString < $1.id.uuidString }.reduce(live.queuedCleanup) { value, item in
                var key = Hasher()
                key.combine(value)
                key.combine(item.id)
                key.combine(item.state.rawValue)
                return key.finalize()
            }
        }
        return view
    }

    var body: some View {
        let overview = screen.dashboardRoute != nil
        layout(rendered(screen, queue: queue))
            .onAppear { if !screen.standalone { live.select(.init(sections: queue || overview ? [.upNext, .epics, .sessionTickets] : [.upNext])) } }
            .onChange(of: phase) { _, next in if !screen.standalone && next == .active { live.foreground() } }
            .onChange(of: live.connection) { _, next in if !screen.standalone && next == .signedOut { screen.close() } }
            .onDisappear { if !screen.standalone { live.leaveStart() } }
    }
}

extension View {
    @ViewBuilder func screenMenu<Actions: View>(_ menu: [Screen.Command], includeLinks: Bool = false,
        @ViewBuilder buttons: @escaping ([Screen.Command], Bool) -> Actions) -> some View {
        if menu.isEmpty && !includeLinks { self }
        else {
            contentShape(Rectangle())
                .contextMenu { buttons(menu, false) }
                // SwiftUI prepends each action to UIKit's custom actions.
                .accessibilityActions { buttons(Array(menu.reversed()), true) }
        }
    }
}

extension View {
    func forgeList() -> some View {
        listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Color(uiColor: FactoryScene.canvas))
            .listSectionSpacing(6)
            .contentMargins(.top, 0, for: .scrollContent)
            .environment(\.defaultMinListHeaderHeight, 0)
            .environment(\.defaultMinListRowHeight, 44)
            .textCase(nil)
    }
}

// PlainButtonStyle dims the entire label when disabled, including the
// cached data people still need to read. Leave commands disabled separately.
private struct ReadableRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.65 : 1)
    }
}

// Destinations within a page are direct controls, independent of the app's
// tab stacks. Fit the whole set when possible, including in a split pane.
struct ForgeSections<Item: Identifiable>: View where Item.ID == String {
    let items: [Item]
    let selected: String
    let title: (Item) -> String
    var count: (Item) -> Int? = { _ in nil }
    let choose: (Item) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @Namespace private var selection
    @ScaledMetric(relativeTo: .caption2) private var sectionWidth = 86.0

    private func label(_ item: Item) -> String {
        title(item) + (count(item).map { " · " + String($0) } ?? "")
    }

    private func shortName(_ item: Item) -> String {
        switch item.id {
        case "sessions": items.contains { $0.id == "discovery" } ? "Imports" : "Sessions"
        case "triage": "Inbox"
        case "inbox": "Inbox"
        case "upstream": "Upstream"
        case "sources": "Sources"
        default: title(item)
        }
    }

    private func button(_ item: Item) -> some View {
        let active = item.id == selected
        return Button {
            if !active { choose(item) }
        } label: {
            VStack(spacing: 2) {
                if let number = count(item) {
                    Text(String(number)).font(.subheadline.bold().monospacedDigit())
                } else {
                    Image(systemName: Self.symbol(item.id)).font(.body)
                        .accessibilityHidden(true)
                }
                Text(verbatim: shortName(item)).font(.caption2.weight(.semibold))
                    .lineLimit(1).minimumScaleFactor(0.85)
            }
            .foregroundStyle(active ? Color.primary : Color.primary.opacity(0.75))
            .padding(.horizontal, 2)
            .frame(minWidth: 44, maxWidth: .infinity, minHeight: 46)
            .background {
                if active {
                    Capsule().fill(Color.accentColor.opacity(0.36))
                        .matchedGeometryEffect(id: "active", in: selection)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label(item)).accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityActions {
            if active {
                ForEach(items.filter { $0.id != selected }) { item in Button(label(item)) { choose(item) } }
            }
        }
        .help(label(item))
    }

    static func symbol(_ id: String) -> String {
        switch id {
        case "projects": "folder"
        case "models": "cpu"
        case "limits": "gauge.with.dots.needle.67percent"
        case "notifications": "bell"
        case "sources": "slider.horizontal.3"
        case "triage", "inbox": "tray"
        case "discovery": "magnifyingglass"
        case "sessions": "bubble.left.and.bubble.right"
        case "upstream": "shippingbox"
        case "repair": "wrench"
        case "tokens": "key"
        case "epics": "square.stack.3d.up"
        case "reports": "doc.text"
        default: "checklist"
        }
    }

    var body: some View {
        if items.count > 1 {
            ViewThatFits(in: .horizontal) {
                if !typeSize.isAccessibilitySize && items.count <= 5 {
                    HStack(spacing: 0) {
                        ForEach(items) { item in button(item) }
                    }.frame(minWidth: CGFloat(items.count) * 46)
                }
                HStack(spacing: 0) {
                    scrollingSections
                    Divider().frame(height: 26)
                    Menu {
                        ForEach(items) { item in
                            Button(label(item), systemImage: item.id == selected ? "checkmark" : Self.symbol(item.id)) {
                                if item.id != selected { choose(item) }
                            }
                        }
                    } label: {
                        Image(systemName: "list.bullet").frame(width: 44, height: 46).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("All sections").help("All sections")
                }
            }
            .animation(reduceMotion ? nil : .snappy, value: selected)
            .frame(maxWidth: 560)
            .padding(5)
            .glassEffect(.regular, in: Capsule())
            .padding(.horizontal, 10).padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .background(LinearGradient(colors: [.clear, Color(uiColor: FactoryScene.canvas).opacity(0.72)],
                                       startPoint: .top, endPoint: .bottom).allowsHitTesting(false))
        }
    }

    private var scrollingSections: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 2) {
                    // Centering an odd number of whole buttons keeps the
                    // labels at both edges clear of the section menu.
                    ForEach(items) { item in
                        button(item)
                            .containerRelativeFrame(.horizontal) { width, _ in
                                let count: CGFloat = width >= sectionWidth * 5 ? 5 : width >= sectionWidth * 3 ? 3 : 1
                                return (width - (count - 1) * 2) / count
                            }
                            .id(item.id)
                    }
                }.scrollTargetLayout()
            }
            .scrollIndicators(.hidden)
            .scrollTargetBehavior(.viewAligned)
            .onAppear { proxy.scrollTo(selected, anchor: .center) }
            .onChange(of: selected) { _, new in
                withAnimation(reduceMotion ? nil : .snappy) { proxy.scrollTo(new, anchor: .center) }
            }
        }
    }
}

struct ScreenHeader<Heading: View, Actions: View>: View {
    let heading: Heading
    let actions: Actions
    var scene = ""
    var commands: [UIBarButtonItem]?
    var companion = false
    var showsArtwork = true
    var title = ""
    var section: String?
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.toolbarPosture) private var posture

    var body: some View {
        if let commands {
            let artworkVisible = showsArtwork && !companion && height != .compact && !typeSize.isAccessibilitySize
            // With the tabs along the bottom, the navigation bar shows this
            // page's title and commands. A second header below it
            // would repeat them. The list beside a detail keeps its own.
            let merged = !companion && posture?.above == true
            VStack(spacing: 0) {
                if !merged {
                    HStack(alignment: .center, spacing: 12) {
                        VStack(alignment: .leading, spacing: 1) {
                            heading
                            if let section {
                                Text(verbatim: section).font(.footnote.weight(.medium))
                                    .foregroundStyle(Color.primary.opacity(0.76))
                            }
                        }
                        .padding(.vertical, artworkVisible ? 2 : 8)
                        .fixedSize(horizontal: false, vertical: true)
                        .layoutPriority(1)
                        Spacer(minLength: 0)
                        if companion { actions }
                        if artworkVisible {
                            ViewThatFits(in: .horizontal) {
                                let skyline = Image(artwork).interpolation(.none).resizable().scaledToFit()
                                skyline.frame(width: 210, height: 48, alignment: .bottomTrailing)
                                skyline.frame(width: 120, height: 40, alignment: .bottomTrailing)
                                Color.clear.frame(width: 0, height: 0)
                            }.accessibilityHidden(true)
                        }
                    }
                    .padding(.leading, 16).padding(.trailing, 8)
                    .frame(minHeight: 44)
                    .background(Color(uiColor: FactoryScene.canvas))
                    .overlay(alignment: .bottom) { Divider() }
                }
            }
            .background {
                PageToolbar(items: commands, companion: companion, heading: title).frame(width: 0, height: 0)
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack { heading.fixedSize(); Spacer(); actions }
                VStack(alignment: .leading) { heading; actions }
            }
            .padding(.horizontal, 16).padding(.vertical, 8)
        }
    }

    private var artwork: String {
        switch scene {
        case "/queue", "/ticket": "ForgeQueue"
        case "/start", "/start/new", "/runs", "/runs/:id", "/run-summary": "ForgeRuns"
        case "/sources", "/controls": "ForgeSources"
        case "/settings": "ForgeSettings"
        case "/activity": "ForgeLog"
        case "/cleanup": "ForgeStorage"
        default: "ForgeNow"
        }
    }
}
