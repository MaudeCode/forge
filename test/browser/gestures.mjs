// One long-press implementation (shell/lists, FORGE-399). The route member
// supplies the actions. A swipe reveals only the indicated subset. ! = disabled.
// A nested link adds its own new-tab and copy actions to its enclosing menu.
const link = ["Open in new tab", "Copy link"];
const ticket = ["Open ticket", "Copy ticket key", ...link];
const run = ["Open ticket :key", "PR", "Open :key in T3 Code", "Stop run :key"];
const decision = ["Make a ticket of :key", "Triage :key again", "Close :key"];
const request = ["Retry saved request", "Choose how to run it", "Investigate and fix in T3", "Dismiss :key"];
const force = "Start :key now: every limit overridden";
const fix = ["Investigate and fix in T3", "Dismiss :key from plan"];
const start = "Run :key now";
const pin = ["Pin Epic", "Unpin Epic"];
const epic = ["Open Epic", ...pin, "Show tickets", "Hide tickets", ...link];
const member = [...ticket, force, ...fix];
const reorder = ["Edit", "Move up", "Move down"];
const queue = ["Change provider for :key", "Change overrides for :key", "Move :key to the top", "Cancel queued run"];
const chain = ["Change provider for chain to :key", "Change overrides for chain to :key", "Move chain to :key to the top", "Cancel chain"];
const edit = ["Change provider for Epic Moving", "Change overrides for Epic Moving"];
const moving = [...edit, "Move Epic Moving to the top", "Cancel Epic"];
const sessions = [start, "!" + start, "Open the session that reported :key in T3 Code", "Remove :key from Session tickets"];
const reports = [start, "!" + start, "Open the report :key"];
const model = ["Enable automatic runs", "Disable automatic runs", "Remove model", "!Keep at least one model"];
const project = ["Open on GitHub", "Open in Ledger", "Open in Kanvil", "Enable automatic work", "Disable automatic work",
  "Remove project", "!Remove project", "!Runs are still open for this project"];
const triage = [...decision, "Confirm :key is spam", ":key is not spam: triage it again", "Undo :key: not a duplicate"];
const selection = ["Clear selection", "Run selected tickets", "!Run selected tickets"];
const history = ["Open run", ...run, "Open ci.yml run 812 in T3 Code", "Copy ticket key", ...link];
const inspect = ["Show details", "Hide details", "Select worktree", "Deselect worktree", "!Select worktree",
  "Open run :key", "Open run details", "Open ticket", "Open thread", "Open PR", "Open the thread using :folder in T3 Code",
  "Open the ticket for :folder", "Check :folder", "Check: :folder", "Check again: :folder", "Cancel the check",
  "Delete anyway…", "Delete worktree", "Retry cleanup of :folder", "!Checking… :folder", "!Deleting… :folder", "!Queued :folder", "Copy path"];
const panel = ["Open in tracker", "Run now", "!Run now", "Open in T3 Code", ...fix, ...sessions, "Copy link"];
const runBar = ["Open in T3 Code", "PR", "Ticket", "Cleanup review", "Stop run"];
const log = ["Copy entry", "Open run", ...link];
const account = ["Appearance", "Sign out", "Disconnect"];
const automation = ["Pause automation", "Resume automation", "Start a run"];

// Shared toolbar menus forward to their mounted buttons. A new button still
// needs a mapping on its page, even if another page already offers the action.
export const shared = {
  "shell/rail": {
    navigation: ["Open Now", "Open Queue", "Open Runs", "Open Sources", "Open Controls", "Open Log", "Open Storage", "Open Settings", ...link],
    "side-head": ["Collapse sidebar", "Expand sidebar"],
  },
  "/controls": { top: automation, "side-run": automation, "side-foot": account, "factory-control-row": automation },
  "shell/lists": { section: ["Expand section", "Collapse section"], "view-bar": ["Filter runs"] },
  "/settings": { "save-bar": ["Discard changes", "Save changes"] },
};
const page = (...actions) => ({ "page-head": ["Copy page link", ...actions] });
const queuePage = page("Pause queued runs", "Resume queued runs", "Start options", "Select tickets", "Done selecting tickets");
const reportList = (picked, commands, extra) => ({
  ...queuePage, next: [...ticket, ...commands, picked ? "Deselect :key" : "Select :key"],
  "swipe:next": picked ? [] : commands, ...extra,
});
const epicActions = ["Run Epic", "!Run Epic", "Cancel Epic"];
const projects = { ...page("Add project"), "detail-head": project, "sortable-row": [...reorder, ...project] };
const models = { ...page("Refresh catalog", "Add model"), "detail-head": model, "sortable-row": [...reorder, ...model] };
const storage = { ...page("Filter worktrees", "Select worktrees", "Done selecting worktrees", "Refresh cleanup inventory", "Delete unused worktrees"), "cleanup-row": inspect };
const now = {
  machine: ["Provider limits", "Models", "Start the next eligible ticket on Codex anyway, overriding its limits"],
  "now-row": ["Open", "Open run", ...run, "Open queue", "Change provider for :key", "Change overrides for :key", "Cancel queued run",
    "Change provider for chain to :key", "Change overrides for chain to :key", "Cancel chain", "Open Epic", ...pin,
    "Change provider for Epic Billing v2", "Change overrides for Epic Billing v2", "Cancel Epic", "Open ticket", ...fix, ...request, ...decision, ...link],
};
const triageMenus = {
  ...page("Pause inbox triage", "Resume inbox triage", "Start options"),
  header: ["Triage waiting reports now", "!Triage waiting reports now", "Triage settings"],
  "triage-inbox": ["Open inbox", "Triage settings", "Copy link"],
  next: [...ticket, ...triage], "swipe:next": triage,
};
const ticketMenus = { "panel-bar": panel, related: ["Open ticket", "Open report", "Open Epic", ...pin, ...link] };

// The required observation makes a missing mount, closed menu or skipped
// gesture fail independently of the unknown-action check.
export const scenarios = [
  // state, route, fixture, required observation, row actions, optional fixture setup
  ["home", "/", "now", "menu|machine|Provider limits", now],
  ["desktop", "/", "now", "menu|side-head|Collapse sidebar", now],
  ["blocked", "/", "now", "Investigate and fix in T3", now, "showBlockedTicket"],
  ["controls", "/controls", "now", "menu|factory-control-row", page(...account)],
  ["activity", "/activity", "now", "menu|event|Open run", { ...page(), event: log }],
  ["issues", "/controls", "now", "Copy issue", { issue: [...request, "Copy issue"] }],
  ["requests", "/start/new", "start", "Choose how to run it", { ...page(), operation: request }, "show", "/start/new"],
  ["chain", "/start/new", "start", "menu|chain-row", { "chain-row": ["Open in tracker", "Copy ticket key", "Copy link"] }, "show", "/start/new"],
  ["queue", "/queue", "queue", "swipe|queued-item|Move", {
    ...queuePage, next: [...ticket, start, ...epic, ...moving], held: ticket, "chain-row": member,
    "queued-run": ["Open ticket", force, ...queue, ...chain, ...link],
    "swipe:next": [start, ...moving], "swipe:queued-item": [...queue, ...chain],
  }, "showOrder"],
  ["conflict", "/queue", "queue", "Investigate and fix in T3", { ...queuePage, next: [...ticket, start], held: [...ticket, ...fix], "swipe:next": [start] }, "showProjects"],
  ["holds", "/queue", "queue", "menu|held", { ...queuePage, next: [...ticket, start], held: [...ticket, start, ...fix], "swipe:next": [start] }, "showHolds"],
  ...["epics", "expanded"].map(state => [state, "/queue?view=epics", "queue", state === "epics" ? "!Run Epic" : "Unpin Epic",
    { ...queuePage, next: [...epic, ...edit, ...epicActions], "chain-row": member, "swipe:next": epicActions }, "showEpics", { pinnedEpics: state === "expanded" ? ["launch"] : [] }]),
  ["epicPanel", "?epic=:id", "queue", "menu|panel-bar", {
    "panel-bar": [...pin, "Open in tracker", "Run Epic", "Queue Epic", "Cancel Epic", "Copy link"], "chain-row": member,
  }, "showEpics"],
  ["sessions", "/queue?origin=sessions", "session-tickets", "swipe|next|Run", reportList(false, sessions)],
  ["selected", "/queue?origin=sessions", "session-tickets", "Remove selected tickets",
    reportList(true, sessions, { "selection-bar": [...selection, "Select visible tickets", "Remove selected tickets"] })],
  ["reports", "/queue?origin=reports", "triage", "Open the report", reportList(false, reports), "showReady"],
  ["bulk", "/queue?origin=reports", "triage", "Run selected tickets",
    reportList(true, reports, { "selection-bar": [...selection, "Select visible report tickets"] }), "showReady"],
  ["inbox", "/queue?origin=inbox", "triage", "!Run :key now", { ...queuePage, next: [...ticket, start, "!" + start], "swipe:next": [start] }, "showInbox"],
  ["triage", "/sources", "triage", "menu|triage-inbox", triageMenus],
  ["matches", "/sources", "triage", "Undo :key", triageMenus, "showMatches"],
  ["feedback", "/sources", "triage", "Confirm :key is spam", triageMenus, "showFeedback"],
  ["discovery", "/sources?view=discovery", "sources", "Latest discovery run", { ...page(), next: ["Latest discovery run", "Open project", "Discovery settings", ...link] }, "show", "/sources?view=discovery"],
  ["handoff", "/sources?view=sessions", "sources", "Open in Queue", { ...page(), next: ["Open in Queue", ...link] }, "show", "/sources?view=sessions"],
  ["upstream", "/sources?view=upstream", "upstream", "Review now", {
    ...page("Resume upstream reviews", "Pause upstream reviews"), header: ["Upstream settings", "Watch a repository"],
    release: ["Open repository", "Open latest release", "Open reviewed release", "Review now", "Edit watch", "Copy link"],
  }],
  ["runList", "/runs", "runs", "swipe|next|Open ticket", { ...page("Filter runs"), next: history, "swipe:next": [...run, "Open ci.yml run 812 in T3 Code"] }, "show", "/runs?state=all"],
  ["runs", "/runs/:id", "runs", "menu|run-actions", { ...page("Stop run"), "run-actions": runBar, event: log }, "show", "/runs/run-1?state=all"],
  ["ticket", "?ticket=:key", "ticket", "menu|related", ticketMenus, "show", "/queue?ticket=APP-1"],
  ["origins", "?ticket=:key", "ticket", "Open report", ticketMenus, "show", "/queue?ticket=APP-1"],
  ["decision", "?ticket=:key", "ticket", "Confirm duplicate", { ...ticketMenus, "panel-bar": ["Open in tracker", "Confirm duplicate", "Triage again", "Not a duplicate", "Copy link"] }, "show", "/queue?ticket=IN-1"],
  ["history", "?ticket=:key", "ticket", "menu|earlier", { ...ticketMenus, ...page(), earlier: history, "run-actions": runBar, event: log }, "show", "/queue?ticket=APP-1"],
  ["projects", "/settings/projects", "projects", "menu|label-limit", {
    ...projects, "sortable-row": [...projects["sortable-row"], "Remove label from rank"], "label-limit": ["Remove the app limit"],
  }],
  ["releases", "/settings/projects", "projects", "Manage watched releases", { ...projects, row: ["Open repository", "Manage watched releases", "Copy link"] }, "show", "Releases"],
  ["lastProject", "/settings/projects", "settings", "!Remove project", projects],
  ["models", "/settings/models", "capacity", "menu|detail-head", models, "showModels"],
  ["lastModel", "/settings/models", "settings", "!Keep at least one model", models, "show", "/settings/models"],
  ["limits", "/settings/limits", "capacity", "Copy page link", page()],
  ["notifications", "/settings/notifications", "capacity", "Send a test notification", { ...page(), header: ["Send a test notification"] }, "showNotifications"],
  ["dirty", "/settings/sources", "settings", "menu|save-bar", { ...page(), "triage-inbox-settings": ["Open inbox", "Copy link"], a: ["Open run", ...link] }, "show", "/settings/sources"],
  ["repair", "/settings/repair", "settings", "Open last repair", { ...page("Resume CI repairs", "Pause CI repairs"), release: ["Open workflow", "Open workflow run", "Open last repair", "Copy link"] }, "show", "/settings/repair"],
  ["tokens", "/settings/tokens", "settings", "Revoke fixture", { ...page("Create token"), release: ["Edit fixture", "Regenerate fixture", "Revoke fixture"] }],
  ["cleanup", "/cleanup", "cleanup", "Delete anyway…", storage],
  ["inspection", "/cleanup", "cleanup", "Check again: :folder", storage],
  ["storageSelection", "/cleanup", "cleanup", "Delete selected worktrees", { ...storage, "selection-bar": ["Clear selection", "Select visible worktrees", "Delete selected worktrees"] }],
  ["result", "/cleanup", "cleanup", "menu|cleanup-progress|Dismiss", { ...storage, "cleanup-progress": ["Dismiss"] }],
  ["deleting", "/cleanup", "cleanup", "Stop queued deletions", { ...storage, "cleanup-progress": ["Stop queued deletions"] }],
];
