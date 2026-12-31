import { nativeDefault } from "../../src/web-native-offers.ts";

// FORGE-390. IDs survive copy changes. Each operation expands to one contract
// per state. The owner names the affected native tests, not a shipped feature.
const surface = (member, fixture, capability, operations, tier = "hosted") => ({
  member: "FORGE-" + member, fixture, capability, owner: tier + "/" + capability, operations,
});
export const surfaces = {
  "shell/session": surface(395, "test/web-sign-in.test.ts", "session", {
    signIn: "oidc system-sheet passkey verifier one-use-code cookie pairing invalid-fragment cancelled denied expired",
    return: "validated-local-path query-preserved reject-api reject-callback reauthenticate",
    logout: "disconnect discard-or-stay clear-private-state isolate-host-and-account",
  }, "package"),
  "shell/links": surface(398, "ios/FactoryUITests/RailNavigationTests.swift", "navigation", {
    open: "cold warm https factory explicit-over-restored last-page-with-query skip-composer offline-latest-link",
    launch: "system-canvas saved-palette foreground-retry",
  }, "ui/cold-relaunch"),
  "shell/rail": surface(398, "test/browser/ticket.js", "rail", {
    back: "panel-stack run-parent composer-parent split folded related-ticket restore-anchor offset-fallback",
    navigate: "tabs sidebar collapsed controls more badges selected-tab-scroll-top keyboard-skip modified-click",
    toolbar: "filter select done thread start scope-change modal-suppressed split-detail fallback-symbol",
    detail: "native legacy rollback resize reset",
    layout: "phone duo standalone landscape pull-to-refresh reduced-motion dynamic-type voiceover",
  }),
  "shell/data": surface(396, "test/web-reconnect.test.ts", "liveState", {
    refresh: "bootstrap lazy-sections stream delta gap polling retry foreground offline stale-read-only",
    restore: "account-cache history-cursor cancellation ignore-late-response sign-out",
  }, "package"),
  "shell/controls": surface(397, "test/browser/select.js", "controls", {
    summary: "discover open filter confirm cancel refresh independent-rollback",
    render: "page section row text markdown facts timeline meter badge icon link disabled unknown-symbol",
    edit: "toggle segment switch slots unlimited stepper range date-time chips picker search keyboard focus dialog",
    recover: "lazy-load-error reload missing-required-control ignore-optional-control malformed-size unsafe-link",
  }),
  "shell/lists": surface(399, "test/browser/queue.js", "lists", {
    filter: "query ime project provider difficulty priority labels-and labels-or exclude missing sessions epic-members",
    draft: "apply cancel reset clear-search remove-chip sort recent-projects explicit-url-over-saved",
    persist: "tab-address query folds pages positions reload transient-selection prune-removed-ids",
    select: "individual visible clear done disabled",
    menu: "long-press right-click keyboard escape disabled nested-link copy denial new-tab toolbar-alias swipe-reveal selection-suppressed",
  }),
  "/": surface(406, "test/browser/now.js", "now", {
    inspect: "last-decision counts needs-you working ci-review queued waiting blocked requests reports problems empty expand collapse",
    capacity: "host slots quota windows stale provider-held override-next",
    open: "ticket run latest-pr thread epic queue attention",
  }),
  "/controls": surface(406, "test/browser/start.js", "controlsPage", {
    toggle: "automation queue upstream repair triage pause resume schedule next-check denied rollback",
    issues: "connection details copy retry dismiss persistent-error expiring-success",
    account: "version light dark system palette save-preference dirty-leave sign-out",
  }),
  "/activity": surface(406, "test/browser/now.js", "journal", {
    filter: "all runs decision cleanup triage saved-kind empty", entry: "copy known-run unknown-run",
  }),
  "/start": surface(400, "test/browser/start.js", "start.v1", {
    compose: "prefilled parsed pasted repeated-ticket invalid signed-out no-auto-submit override-confirm decline",
  }),
  "/start/new": surface(400, "test/browser/start.js", "start.v1", {
    compose: "global rail next-eligible named project provider model preset saved-defaults overrides labels draft cancel",
    dispatch: "single bulk captured-order answer-hold investigate excluded refused partial-failure duplicate",
    chain: "first all cancel blocked excluded waiting no-runnable",
  }),
  "shell/actions": surface(394, "test/web.test.ts", "actions", {
    submit: "confirm cancel denied typed-parameters stale-target stale-catalog hold revoked expired duplicate recover",
  }, "package"),
  "shell/requests": surface(400, "test/web-ui.test.ts", "start.v1", {
    restore: "queued running poll uncertain interrupted revision-mismatch no-replay",
    retry: "not-received same-id denied", dismissOperation: "failed refused uncertain choice-handled pending-denied",
  }, "package"),
  "?ticket=:key": surface(401, "test/browser/ticket.js", "ticket", {
    open: "direct stacked related blocks blocked-by epic tracker source-report split resized close return-position",
    ticket: "facets position readiness hold description acceptance markdown comments evidence attachments restricted missing stale retry",
    runs: "current earlier empty thread start answer investigate dismiss planned session-remove triage-only",
  }),
  "/runs": surface(401, "test/browser/runs.js", "runs", {
    list: "open waiting complete dismissed all filter sort cursor paging restore live-deduplicate untitled empty",
    open: "ticket pr session detail selected split",
  }),
  "/runs/:id": surface(401, "test/browser/runs.js", "runDetail", {
    inspect: "waiting owner model provider project timeline journal activity ci review human-input timing partial-error missing stale cleanup",
    stopJob: "open confirm cancel busy refused finished-denied",
  }),
  "/queue": surface(403, "test/browser/queue.js", "queue", {
    next: "counts pause scheduled ready manual-only held-only folds predicted filtered empty include-epic pending answer investigate",
    start: "single bulk override denied", orderPlans: "drag keyboard move-top optimistic conflict-rollback",
    planProvider: "queued chain active-epic several future-only", planOverrides: "change preserve-running",
    cancelPlan: "queued chain epic confirm decline", dismissPlanTicket: "blocked excluded multiple-plans",
  }),
  "/queue?view=epics": surface(403, "test/browser/queue.js", "epics", {
    group: "pinned running queued ready blocked finished cancelled project-order folds filter open-once",
    pinEpic: "pin unpin shared denied", importEpicPins: "legacy retry remove-after-success",
    members: "expand collapse done outside excluded restricted waiting dismissed launch-blocked",
  }),
  "?epic=:id": surface(403, "test/browser/queue.js", "epicDetail", {
    open: "direct ticket-over-epic return tracker canonical-state plan notes discussion missing restricted retry",
    start: "eligible resume now after-plan stale pending predecessor-cancelled blocked provider overrides cancel",
  }),
  "/queue?origin=sessions": surface(403, "test/browser/session-tickets.js", "sessionTickets", {
    list: "count sort provenance latest-thread consumed stale unread unavailable held excluded",
    run: "single selected captured-provider overrides partial-success restore-selection unanswered-chain",
    dismissSessionTicket: "single bulk confirm cancel partial-failure",
  }),
  "/queue?origin=reports": surface(403, "test/browser/triage.js", "promotedReports", {
    list: "promoted source-link missing-provenance held excluded", run: "single selected disabled pending refused recover",
  }),
  "/queue?origin=inbox": surface(406, "test/browser/triage.js", "inbox", {
    run: "waiting checking triaging blocked-by-match override no-ticket-launch",
  }),
  "/sources": surface(406, "test/browser/triage.js", "triage", {
    list: "configured no-inbox-discovery-fallback pause counts needs-owner working matched history provider-reasons",
    triageNow: "waiting override running disabled", triageReport: "run retry promote approve create-anyway close-reason spam not-spam duplicate confirm undo already-exists feedback stale-denied",
  }),
  "/sources?view=discovery": surface(411, "test/browser/sources.js", "discovery", {
    inspect: "included excluded cooldown never latest-run project settings",
  }),
  "/sources?view=sessions": surface(411, "test/browser/sources.js", "sessionSource", {
    open: "queue count unread error stale",
  }),
  "/sources?view=upstream": surface(411, "test/browser/upstream.js", "upstream", {
    review: "paused due current pending stale refused history repository latest reviewed",
    addUpstream: "project repo baseline prerelease custom-interval", setUpstream: "edit validate cancel", removeUpstream: "confirm cancel",
  }),
  "/settings": surface(407, "test/browser/settings.js", "settings", {
    edit: "default-projects cross-tab draft conditional catalog-missing immediate-toggle unknown-field",
    save: "change-count keyboard validated normalized field-error conflict retain-draft", revert: "discard reload leave-guard",
  }),
  "/settings/projects": surface(407, "test/browser/projects.js", "projects", {
    addProject: "empty select rename enable repository branch", moveProject: "drag keyboard",
    removeProject: "confirmed last-denied in-use-denied", ensureSources: "load unavailable",
    linkRuntime: "project path-mismatch adopt", linkTracker: "workspace reset-project prefix ready-columns done-columns",
    scheduling: "rank add-label remove-label reorder limits legacy full running remove", releases: "discovery watch-links",
  }),
  "/settings/models": surface(407, "test/browser/capacity.js", "models", {
    catalog: "refresh failed stale", ensureCatalog: "cold cached", addModel: "instance slug options automatic manual ceiling unavailable",
    moveModel: "priority retained-selection next busy", removeModel: "selected last-denied",
  }),
  "/settings/limits": surface(407, "test/browser/capacity.js", "capacity", {
    limits: "quota-windows reserve concurrency waiting off unlimited idle recovery polling allowance-freshness hold-epic",
    schedule: "on off custom-time weekly-reset early-reset local-date server-decision",
  }),
  "/settings/notifications": surface(407, "test/browser/capacity.js", "notifications", {
    delivery: "needsYou failed providerAuth quotaHold noPr finished epicCompleted intake intakeProblems intakePromoted intakeHeld intakeNeedsYou",
    configure: "absent disabled event-level quiet repeat unknown-event defaults",
    testNotification: "sent off failed denied expired authenticated-return",
  }),
  "/settings/sources": surface(411, "test/browser/settings.js", "sourceSettings", {
    inspect: "milestone-feeds unhealthy disabled last-run inbox", edit: "promotion-cap prompt discovery-cooldown upstream-interval unconfigured",
  }),
  "/settings/repair": surface(411, "test/browser/settings.js", "repair", {
    configure: "absent immediate-switch prompt cooldown poll project-workflows removed",
    inspect: "branch finished following suppressed last-repair history",
  }),
  "/settings/tokens": surface(407, "test/browser/settings.js", "tokens", {
    list: "empty configured error retry permissions", create: "invalid denied empty-permissions one-time-copy clear-on-dismiss",
    edit: "rename permissions cancel", regenerate: "confirm stale cancel transient-secret", revoke: "confirm cancel refused",
  }),
  "/cleanup": surface(401, "test/browser/cleanup.js", "storage", {
    inventory: "groups counts stale failed-scan refresh query repository ownership view sort paging linked restore",
    inspect: "expand collapse path copy owners files branch links checks cancel history",
    delete: "one selected all-unused review confirm cancel force retry changed-owner denied queued stop mixed-results uncertain dismiss",
  }),
};

export const aliases = {
  "/session-tickets": "/queue?origin=sessions", "/runs?state=next": "/queue", "/runs?state=epics": "/queue?view=epics",
  "/triage": "/sources", "/upstream": "/sources?view=upstream", "/projects": "/settings/projects",
  "/models": "/settings/models", "/capacity": "/settings/limits",
};
export const rail = { "/": ["/start/new"], "/queue": ["filter", "select", "done"], "/runs": ["filter", "/start/new"],
  "/runs/:id": ["thread", "filter"], "/sources": ["filter"], "/cleanup": ["filter"] };

// The installed surface names are separate from the server's request vocabulary.
// A new surface must be exercised on the client before it can join the list.
const installed = "forge-dashboard-v1";
export const migration = {
  reviewed: "cc82f64ba9038f48e839a70eb97c08ccc419ef9e8ff6c7ba5508fe39408405bc",
  default: nativeDefault ? "native" : "legacy",
  installed,
  builds: { [installed]: { capabilities: [
    "session", "navigation", "rail", "liveState", "controls", "lists", "actions", "start.v1",
    "now", "controlsPage", "journal", "ticket", "runs", "runDetail", "storage",
    "queue", "epics", "epicDetail", "sessionTickets", "promotedReports", "inbox",
    "triage", "discovery", "sessionSource", "upstream", "settings", "projects", "models",
    "capacity", "notifications", "sourceSettings", "repair", "tokens",
  ] } },
  evidence: {
    "shell/session": { stage: "verified", receipt: "test/parity/shell-session.json" },
    "shell/links": { stage: "verified", receipt: "test/parity/shell-links.json" },
    "shell/rail": { stage: "verified", receipt: "test/parity/shell-rail.json" },
    "shell/data": { stage: "verified", receipt: "test/parity/shell-data.json" },
    "shell/controls": { stage: "verified", receipt: "test/parity/shell-controls.json" },
    "shell/lists": { stage: "verified", receipt: "test/parity/shell-lists.json" },
    "/": { stage: "verified", receipt: "test/parity/now.json" },
    "/controls": { stage: "verified", receipt: "test/parity/controls.json" },
    "/activity": { stage: "verified", receipt: "test/parity/activity.json" },
    "/start": { stage: "verified", receipt: "test/parity/start.json" },
    "/start/new": { stage: "verified", receipt: "test/parity/start-new.json" },
    "shell/actions": { stage: "verified", receipt: "test/parity/shell-actions.json" },
    "shell/requests": { stage: "verified", receipt: "test/parity/shell-requests.json" },
    "?ticket=:key": { stage: "verified", receipt: "test/parity/ticket-key.json" },
    "/runs": { stage: "verified", receipt: "test/parity/runs.json" },
    "/runs/:id": { stage: "verified", receipt: "test/parity/runs-id.json" },
    "/queue": { stage: "verified", receipt: "test/parity/queue.json" },
    "/queue?view=epics": { stage: "verified", receipt: "test/parity/queue-view-epics.json" },
    "?epic=:id": { stage: "verified", receipt: "test/parity/epic-id.json" },
    "/queue?origin=sessions": { stage: "verified", receipt: "test/parity/queue-origin-sessions.json" },
    "/queue?origin=reports": { stage: "verified", receipt: "test/parity/queue-origin-reports.json" },
    "/queue?origin=inbox": { stage: "verified", receipt: "test/parity/queue-origin-inbox.json" },
    "/sources": { stage: "verified", receipt: "test/parity/sources.json" },
    "/sources?view=discovery": { stage: "verified", receipt: "test/parity/sources-view-discovery.json" },
    "/sources?view=sessions": { stage: "verified", receipt: "test/parity/sources-view-sessions.json" },
    "/sources?view=upstream": { stage: "verified", receipt: "test/parity/sources-view-upstream.json" },
    "/settings": { stage: "verified", receipt: "test/parity/settings.json" },
    "/settings/projects": { stage: "verified", receipt: "test/parity/settings-projects.json" },
    "/settings/models": { stage: "verified", receipt: "test/parity/settings-models.json" },
    "/settings/limits": { stage: "verified", receipt: "test/parity/settings-limits.json" },
    "/settings/notifications": { stage: "verified", receipt: "test/parity/settings-notifications.json" },
    "/settings/sources": { stage: "verified", receipt: "test/parity/settings-sources.json" },
    "/settings/repair": { stage: "verified", receipt: "test/parity/settings-repair.json" },
    "/settings/tokens": { stage: "verified", receipt: "test/parity/settings-tokens.json" },
    "/cleanup": { stage: "verified", receipt: "test/parity/cleanup.json" },
  },
};
