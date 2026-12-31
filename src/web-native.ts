import { mobileFacts } from "./web-mobile.ts";
import { settingsDraft, settings, type Catalog } from "./web-native-settings.ts";
import { z } from "zod";
import { boundedTicketKeyPattern, planLaunchBlock, evidenceLines, TICKET_STATUSES, DIFFICULTIES, PRIORITIES, PROVIDERS, ORDERS, matchesRunFilters, safeLink, prLabel, ticketLink, ticketKey, isActive, isOpen, openTickets, runsList, waitingReason, stateLabel, toneOf } from "../web/lib/format.js";
import { match, MORE_PAGES, TABS, tabBadge } from "../web/lib/router.js";
import { storage, storageScreen, type StorageRead } from "./web-native-storage.ts";
import { filterFields, groups, textChunks, nativeJobs, previewEnabled, startOffer, stopOffer, subjectId, versioned } from "./web-native-offers.ts";
import { historyRows, inspectRun } from "./web-native-runs.ts";
import { relatedReport } from "./web-native-inbox.ts";
import { dashboardScreen } from "./web-native-dashboard.ts";
import { queueScreen, sessionLink, sessionRemoval } from "./web-native-queue.ts";
import { composeScreen, startContext } from "./web-native-start.ts";
import type { WebStreamOptions } from "./web-stream.ts";

// A client advertises its installed vocabulary. Only the server can opt a
// surface in. A link to a rolled-back surface still opens the dashboard.
export const summary = { route: "/run-summary", text: "Run summary", symbol: "chart.bar" } as const;
export const dashboardEntries = [
  { route: "/", text: "Now", symbol: "house" },
  { route: "/controls", text: "Controls", symbol: "slider.horizontal.3" },
  { route: "/sources", text: "Inbox", symbol: "tray" },
  { route: "/activity", text: "Log", symbol: "waveform.path.ecg" },
];
export const destinations = { route: "/controls", text: "Destinations", symbol: "list.bullet" } as const;
export const ticketPanel = { route: "/ticket", text: "Ticket" } as const;
export const detail = { route: "/runs/:id", text: "Run" } as const;
export const queueEntry = { route: "/queue", text: "Manage queue", symbol: "list.number" } as const;
export const composer = ["/start/new", "/start"].map(route => ({ route, text: "Start a run", symbol: "play.fill" }));
const startRequirements = ["rail", "controls", "screen.v1", "start.v1"];
const requirements = {
  "/sources": ["rail", "controls", "screen.v1", "listActions", "triage", "inbox"],
  "/": [...startRequirements, "listActions", "now", "triage", "actions", "queue.v1"],
  "/activity": ["controls", "screen.v1", "journal", "segment"],
  "/queue": [...startRequirements, "listActions", "queue.v1"],
  "/start/new": startRequirements,
  [destinations.route]: ["rail", "controls", "listActions"],
  [summary.route]: ["controls", "screen.v1"],
  "/start": ["rail", "controls", "composer", "actions", "picker"],
  "/runs": ["rail", "controls", "lists", "runs", "segment"],
  [storage.route]: ["rail", "controls", "storage", "listActions", "filterPages", "search"],
  [ticketPanel.route]: ["rail", "controls", "ticket", "segment", "listActions"],
  [detail.route]: ["rail", "controls", "lists", "runDetail"],
};
type Surface = keyof typeof requirements;
const route = z.string().max(128).regex(/^\/(?:[a-z][a-z0-9-]*(?:\/(?:[a-z][a-z0-9-]*|:id))*)?$/);
export const screenRequest = z.strictObject({
  versions: z.array(z.int().nonnegative()).max(16),
  capabilities: z.array(z.string().regex(/^[a-zA-Z][\w.-]{0,63}$/)).max(128),
  route,
  input: z.unknown().optional(),
});
const detailInput = z.strictObject({ id: subjectId });
const states = ["open", "waiting", "all"] as const;
const maxLength = 120;
const summaryStates = ["open", "waiting", "running", "all"] as const;
const summaryFilters = z.strictObject({
  state: z.enum(summaryStates).default("open"),
  query: z.string().max(maxLength).default(""),
});
const filters = summaryFilters.extend({
  state: z.enum(states).default("open"),
  offset: z.int().nonnegative().default(0),
  limit: z.int().min(1).max(100).default(25),
}).prefault({});

// Strip everything outside the projection, including configuration, raw
// diagnostics and thread metadata. Only explicit HTTPS link fields are navigable.
const text = z.string().min(1).max(1024);
const tabRoute = route.refine(path => match(path).path === path);
const tabs = z.array(z.tuple([tabRoute, text, z.string(), z.string().regex(/^[\w.]{1,80}$/)]));
// A partial preview still needs its legacy navigation. Offer a standalone
// shell only when the entire set of destinations can be negotiated.
export function dashboardTabs() {
  if (!previewEnabled("shell/native") ||
      ![...Object.keys(requirements), settings.route].every(path => path === summary.route || previewEnabled(path))) return;
  return tabs.parse(TABS).map(([route, text, , symbol]) => ({ route, text, symbol }));
}

const actions = {
  open: { text: "Open run", symbol: "arrow.right" },
  openNew: { text: "Open in new tab", symbol: "plus.square" },
  copyLink: { text: "Copy link", symbol: "link" },
  refresh: { text: "Refresh", symbol: "arrow.clockwise" },
  apply: { text: "Apply filters", symbol: "checkmark" },
};
type Intent = keyof typeof actions;
// Rows, links, headings, detail heads and panel bars all use this contract.
// Menu order is independent of the visible controls.
function commands<T extends { available: boolean }>(menu: Intent[], buttons?: Intent[], action?: T) {
  const describe = (intent: Intent) => ({ intent, ...actions[intent] });
  return {
    menu: [...menu.map(describe), ...(action?.available ? [action] : [])],
    buttons: buttons && [...buttons.map(describe), ...(action ? [action] : [])],
  };
}
const legacy = (reason: "disabled" | "capability" | "version" | "unavailable") => ({ presentation: "legacy", reason } as const);

export const runList = { route: "/runs", text: "Browse runs", symbol: "list.bullet" } as const;
const listInput = z.strictObject({
  address: z.string().max(4096).default(""),
  offset: z.string().regex(/^\d{1,6}$/).default("0").transform(Number),
}).prefault({});
const listConfig = z.object({
  tracker: z.object({ url: z.string() }).optional(),
  projects: z.array(z.object({ name: text, trackerProjectId: text })).optional(),
});
type NativeJob = z.infer<typeof nativeJobs>["jobs"][number];
const browser = { intent: "openNew", text: "Open in browser", symbol: "safari" };
const webMenu = [browser, { intent: "copyLink", ...actions.copyLink }];
const collapse = { intent: "collapse", text: "Collapse section", symbol: "chevron.up",
  alternate: { text: "Expand section", symbol: "chevron.down" } };

function runCommands(job: NativeJob, config: z.infer<typeof listConfig>, canStop: boolean,
                     { head = false, selectable = true, panels = false } = {}) {
  const links: { id: string; text: string; href: string; symbol: string; menu: typeof webMenu }[] = [];
  function add(id: string, raw: string, text: string, symbol: string) {
    const href = safeLink(raw);
    if (!href || new URL(href).username || new URL(href).password || links.some(item => item.href === href)) return;
    links.push({ id, text, href, symbol, menu: webMenu });
  }
  const key = ticketKey(job.ticketKey ?? job.label);
  const internal = panels && key && boundedTicketKeyPattern.test(key) && job.taskId &&
    config.projects?.some(project => project.trackerProjectId === job.projectId);
  if (!internal && config.tracker && job.taskId && job.projectId)
    add("ticket", ticketLink({ tracker: config.tracker }, { taskId: job.taskId, projectId: job.projectId }),
      head ? "Ticket" : "Open ticket " + job.label, "tag");
  for (const url of job.prUrls ?? []) add("pr-" + links.length, url, prLabel(url), "arrow.triangle.pull");
  const secondary: object[] = links.map(({ id, text, symbol }) => ({ intent: "external", target: id, text, symbol, swipe: true }));
  if (internal) secondary.unshift({ intent: "ticketPanel", text: "Open ticket " + key, symbol: "tag", subjectId: key, swipe: true });
  if (job.threadId) secondary.push({ intent: "session", text: head ? "Open in T3 Code" : "Open " + job.label + " in T3 Code",
    symbol: "bubble.left.and.bubble.right", swipe: true });
  const stop = canStop ? stopOffer(job) : undefined;
  if (stop && isOpen(job)) secondary.push({ ...stop, text: head ? stop.text : "Stop run " + job.label,
    symbol: "nosign", destructive: true, swipe: true });
  const menu = head ? secondary : [
    { intent: "open", ...actions.open }, ...secondary,
    ...selectable ? [{ intent: "select", text: "Select " + job.label, symbol: "checkmark", alternate: { text: "Deselect " + job.label, symbol: "minus" } }] : [],
    ...(key ? [{ intent: "copyKey", text: "Copy ticket key", symbol: "doc.on.doc" }] : []),
  ];
  return { links, key, menu: [...menu, ...webMenu] };
}

function listProjection(jobs: NativeJob[], config: z.infer<typeof listConfig>, input: z.infer<typeof listInput>) {
  const params = new URLSearchParams(input.address);
  const facets = filterFields(params), { fields, field } = facets;
  const [state] = field("state", "State", [["open", "Open"], ["running", "Running"], ["waiting", "Needs you"], ["complete", "Finished"],
    ["dismissed", "Settled"], ["all", "All"]], "open");
  const [order] = field("order", "Start order", [["newest", ORDERS.newest[0]], ["oldest", ORDERS.oldest[0]]], "newest");
  const tags = params.getAll("tags"), tagsNot = params.getAll("tagsNot");
  const tagMode = params.get("tagMode") === "and" ? "and" : "or";
  const projects = new Map((config.projects ?? []).map(p => [p.trackerProjectId, p.name]));
  for (const job of jobs) if (job.projectId && !projects.has(job.projectId)) projects.set(job.projectId, job.projectId);
  const picked = field("projects", "Project", [...projects].filter(([id]) => !tags.length || params.getAll("projects").includes(id) ||
    jobs.some(job => job.projectId === id && matchesRunFilters(job, { tags, tagsNot, tagMode }))));
  const catalog = [...new Set(jobs.filter(job => matchesRunFilters(job, { projects: picked }))
    .flatMap(job => job.labels ?? []))].sort().map(tag => [tag, tag]);
  const filters = {
    projects: picked, tags: field("tags", "Tags", catalog), tagsNot: field("tagsNot", "Without tags", catalog),
    tagMode: field("tagMode", "Match tags", [["or", "ANY"], ["and", "ALL"]], "or")[0] === "and" ? "and" as const : "or" as const,
    difficulties: field("difficulties", "Difficulty", DIFFICULTIES), priorities: field("priorities", "Priority", PRIORITIES),
    providers: field("providers", "Provider", PROVIDERS.map(p => [p.driver, p.name])),
  };
  const query = z.string().max(maxLength).parse(params.get("q") ?? "");
  // Match Now, including jobs that have been dispatched but have yet to start.
  const active = state === "running";
  const { list } = runsList(null, active ? jobs.filter(isActive) : jobs, { state: active ? "open" : state, order, query, filters });
  const limit = 25, offset = Math.min(Math.floor(input.offset / limit), Math.max(0, Math.ceil(list.length / limit) - 1)) * limit;
  const matches = groups(list.map(job => job.id));
  return {
    paged: facets.paged, tooLarge: facets.tooLarge || matches.length > 100,
    rows: list.slice(offset, offset + limit),
    filters: { fields, text: query, searchLabel: "Search runs", maxLength },
    selection: { matches, menu: [
      { intent: "selectAll", text: "Select all matching runs", symbol: "checklist", alternate: { text: "Clear selection", symbol: "checklist" } },
      { intent: "copySelected", text: "Copy selected links", symbol: "link" },
      { intent: "done", text: "Done selecting runs", symbol: "checkmark" },
    ] },
    pagination: { offset, limit, total: list.length, next: offset + limit < list.length ? offset + limit : null },
  };
}

export async function nativeScreen(body: unknown, readState: WebStreamOptions["readState"], dataDir: string, reads: {
  catalog: Catalog;
  storage: StorageRead;
  archive: () => NativeJob[]; report?: (id: string) => unknown;
  epic: (id: string) => Promise<unknown>;
  ticket: (key: string) => Promise<{ code: number; data?: unknown }>;
  history?: (after?: number, taskId?: string) => unknown;
}) {
  const client = screenRequest.parse(body);
  if (!client.versions.includes(1)) return legacy("version");
  const supports = (capability: string) => client.capabilities.includes(capability);
  function fallback(path: string) {
    if (!Object.hasOwn(requirements, path)) return legacy("unavailable");
    if (!previewEnabled(path)) return legacy("disabled");
    if (!requirements[path as Surface].every(supports)) return legacy("capability");
  }
  if (client.route === "/start/new" || (client.route === "/start" && supports("start.v1"))) {
    if (!previewEnabled(client.route)) return legacy("disabled");
    if (!startRequirements.every(supports)) return legacy("capability");
    const context = startContext(readState(), dataDir);
    if (!context) return legacy("unavailable");
    return versioned({
      version: 1, presentation: "native", route: client.route, requires: startRequirements,
      layout: "list", invalidateOn: ["jobs", "plans", "models", "upNext", "ticketKeyRevision"],
      ...composeScreen(context, client.input, client.route === "/start"),
    });
  }
  if (client.route === settings.route) {
    if (!previewEnabled(client.route)) return legacy("disabled");
    return (await settingsDraft(client, readState, reads.catalog))?.screen ?? legacy("unavailable");
  }
  const blocked = fallback(client.route);
  if (blocked) return blocked;
  if (client.route === "/" || client.route === "/sources" || client.route === "/activity" || (client.route === "/controls" && supports("controlsPage"))) {
    const state = readState(), ctx = startContext(state, dataDir);
    if (!ctx) return legacy("unavailable");
    const route = client.route;
    const requires = route === "/controls" ? [...requirements[route], "controlsPage", "screen.v1"] : requirements[route];
    if (!requires.every(supports)) return legacy("capability");
    const config = listConfig.safeParse(state.config).data ?? {};
    const page = dashboardScreen(ctx, route, client.input, state.version, reads.archive, job => ({
      [mobileFacts]: { state: job.state, title: job.title, startedAt: job.createdAt, projects: [job.projectId] },
      id: job.id, text: job.label, detail: [job.title, waitingReason(job)].filter(Boolean).join(" · "),
      status: { text: stateLabel(job.state), tone: toneOf(job.state) || "neutral" },
      link: { route: detail.route, presentation: "native", input: { id: job.id } },
      ...runCommands(job, config, true, { selectable: false, panels: supports("ticket") }),
    }));
    if (!page) return legacy("unavailable");
    const result = versioned({ version: 1, presentation: "native", route, requires, layout: "list", ...page });
    return Buffer.byteLength(JSON.stringify(result)) <= 512 * 1024 ? result : legacy("unavailable");
  }
  if (client.route === "/queue") {
    const context = startContext(readState(), dataDir);
    if (!context) return legacy("unavailable");
    const inbox = supports("inbox") && supports("triage");
    const page = await queueScreen(context, client.input, reads.epic, inbox);
    if (!page) return legacy("unavailable");
    const document = versioned({ version: 1, presentation: "native", route: "/queue",
      requires: inbox ? [...requirements["/queue"], "inbox", "triage"] : requirements["/queue"],
      layout: "list", invalidateOn: ["jobs", "plans", "models", "upNext", "ticketKeyRevision", "epics", "epicsError", "pinnedEpics", "sessionTickets", "queueCounts", "triageStreams", "epicDetailsRevision", "triageReports", "triageMatches", "triageResults", "triageDecision"], ...page });
    return Buffer.byteLength(JSON.stringify(document)) <= 512 * 1024 ? document : legacy("unavailable");
  }
  const surface = client.route as Exclude<Surface, "/start/new" | "/queue" | "/" | "/activity" | "/sources">;
  const pageLink = { intent: "copyLink", text: "Copy page link", symbol: "link" };
  if (surface === storage.route) return storageScreen(client.input, requirements[surface], reads.storage);
  if (surface === ticketPanel.route) {
    const { id } = z.strictObject({ id: z.string().regex(boundedTicketKeyPattern).transform(key => key.toUpperCase()) }).parse(client.input);
    const record = await reads.ticket(id);
    const ticket = record.data as Awaited<ReturnType<typeof import("./ticket-detail.ts").ticketDetail>>;
    const { status, config } = readState();
    const page = {
      version: 1, presentation: "native", route: surface, layout: "detail", requires: requirements[surface],
      invalidateOn: ["jobs", "plans", "upNext", "recent", "pinnedEpics", "epics", "sessionTickets", "triageResults", "triageReports", "triageMatches", "ticketKeyRevision"],
      panel: { text: id, menu: [pageLink], buttons: [{ intent: "refresh", ...actions.refresh }] },
    };
    if (record.code || !ticket?.id || ticket.key !== id) return versioned({
      ...page, state: "error", sections: [], message: (record.data as { notFound?: boolean })?.notFound
        ? id + " is unavailable in the configured projects." : "Could not read " + id + ". Try again.",
    });
    const jobs = nativeJobs.safeParse(status).data?.jobs;
    if (!jobs) return legacy("unavailable");
    const history = historyRows(reads.history?.(undefined, ticket.id)).filter(job => job.taskId === ticket.id);
    const matching = jobs.filter(job => job.taskId === ticket.id);
    const runs = runsList(history, matching, { state: "all" }).list;
    const catalog = listConfig.safeParse(config).data ?? {};
    const current = runs.find(isOpen);
    const state = status as ReturnType<typeof import("./status.ts").readStatus> & { pinnedEpics?: string[] };
    const up = state.upNext, position = up?.tickets.findIndex((row: { id: string }) => row.id === ticket.id) ?? -1;
    const plans = (state.plans ?? []).filter(plan => plan.state === "active").flatMap(plan => {
      const row = [...plan.tickets, plan.target].find(row => row?.id === ticket.id);
      const block = row && planLaunchBlock(row, plan);
      return block ? [{ id: plan.id, block }] : [];
    });
    const held = [up, up?.manual].flatMap(list => [...list?.held ?? [], ...list?.onHold ?? []]).find(row => row.key === id);
    const block = plans[0]?.block ?? held;
    const queued = !current && openTickets([], state.plans ?? [])(ticket);
    const menu: object[] = [];
    if (current?.threadId) menu.push({ intent: "session", subjectId: current.id, text: "Open current session", symbol: "bubble.left" });
    if (!ticket.inbox && !current && !["done", "cancelled"].includes(ticket.status)) {
      if (previewEnabled("/start") && supports("start.v1")) {
        if (!queued) menu.push({ intent: "composeTicket", text: ticket.holdReason || !ticket.automationReady ? "Answer and start" : "Run now",
          symbol: "play.fill", subjectId: id });
        if (held || plans.length) menu.push({ intent: "investigateTicket", text: "Investigate", symbol: "magnifyingglass", subjectId: id });
      }
      if (plans.length) menu.push({ intent: "dismissPlan", text: "Dismiss from plan", symbol: "xmark", destructive: true,
        subjectId: ticket.id, values: { plans: plans.map(plan => plan.id).join(",") },
        dialog: { title: "Dismiss " + id + " from active plans?", message: "Plans skip this ticket. The tracker stays unchanged.", confirm: "Dismiss" } });
    }
    const sources = state.sessionTickets?.rows?.find(row => row.taskId === ticket.id)?.sources;
    if (sources?.length) menu.push(...sessionLink(sources), { intent: "dismissSession", text: "Remove from Session tickets", subjectId: ticket.id, symbol: "minus.circle",
      destructive: true, dialog: { title: "Remove " + id + " from Session tickets?", message: sessionRemoval, confirm: "Remove" } });
    menu.push(pageLink);
    const sections: object[] = [];
    function section(name: string, text: string, rows: object[], tab = "ticket") {
      groups(rows).forEach((items, index) => sections.push({ id: index ? name + "-" + index : name,
        heading: { text, menu: [collapse] }, when: { field: "tab", equals: tab }, rows: items }));
    }
    if (supports("triage")) {
      const original = state.triageResults?.find(e => "promotedTicket" in e && e.promotedTicket?.taskId === ticket.id);
      const sourceId = ticket.inbox ? ticket.id : original?.data.ticketId;
      const report = typeof sourceId === "string" && relatedReport(state, sourceId, surface);
      if (report) section("inbox", "Inbox", [ticket.inbox ? { ...report, link: undefined, menu: report.menu.filter(c => c.intent !== "open") } : report]);
    }
    const facts = [
      queued ? "Already queued" : undefined,
      position >= 0 ? "Up next · " + (position + 1) + " of " + up.tickets.length :
        up?.manual?.tickets.some((row: { id: string }) => row.id === ticket.id) ? "Manual start only" : undefined,
      ticket.inbox ? "Report · managed in Inbox" : ticket.automationReady ? "Automation ready" : "Automation off",
      ticket.holdReason, ...(ticket.readiness ?? []), block?.reason,
      ...evidenceLines(block?.evidence).map(parts => parts.join(" · ")),
      ...(sources ?? []).map(source => "From session · " + source.title),
    ].filter(Boolean);
    section("facts", "Status", [
      ...[...new Set(facts)].map((text, i) => ({ id: "fact-" + i, text, kind: "metadata" })),
      ...ticket.createdAt ? [{ id: "created", text: "Created", metadata: ticket.createdAt, kind: "timeline" }] : [],
    ]);
    function related(name: string, text: string, rows: NonNullable<typeof ticket>["blockedBy"]) {
      section(name, text, rows.map((row, i) => ({
        id: name + "-" + i, text: row.key, detail: row.title, status: { text: row.done ? "Done" : "Open", tone: row.done ? "ok" : "neutral" },
        ...boundedTicketKeyPattern.test(row.key) && { link: { route: "/ticket", presentation: "native", input: { id: row.key } },
          menu: [{ intent: "open", text: name === "source" ? "Open report" : "Open ticket", symbol: "arrow.right" }, { intent: "copyLink", ...actions.copyLink }] },
      })));
    }
    related("waits", "Waits on", ticket.blockedBy ?? []);
    related("blocks", "Blocks", ticket.blocks ?? []);
    const source = state.triageResults?.find(row => "promotedTicket" in row && row.promotedTicket?.taskId === ticket.id)?.data.ticket;
    if (typeof source === "string") related("source", "Source report", [{ key: source, title: "Open report", done: false }]);
    if (ticket.epic && ticket.epicId) {
      const pinned = state.pinnedEpics?.includes(ticket.epicId);
      const pin = pinned || state.epics?.some(row => row.id === ticket.epicId)
        || state.plans?.some(plan => plan.epic?.id === ticket.epicId && plan.state === "active");
      section("epic", "Epic", [{ id: "member", text: ticket.epic,
        link: { route: "/epic", presentation: "legacy", input: { id: ticket.epicId } },
        menu: [{ intent: "open", text: "Open Epic", symbol: "arrow.right" },
          ...pin ? [{ intent: pinned ? "unpinEpic" : "pinEpic", text: pinned ? "Unpin Epic" : "Pin Epic",
            symbol: pinned ? "pin.slash" : "pin", subjectId: ticket.epicId }] : []] }]);
    }
    for (const [name, text, value] of [["description", "Description", ticket.description], ["acceptance", "Acceptance", ticket.acceptanceCriteria]]) {
      section(name, text, textChunks(value).map((text, i) => ({ id: name + "-" + i, kind: "markdown", text })));
    }
    section("runs", "Runs", runs.length ? runs.map(job => ({
      ...describe(job), metadata: job.createdAt, kind: "timeline", link: { ...link(detail.route), input: { id: job.id } },
      ...runCommands(job, catalog, supports("actions") && matching.includes(job), { selectable: false, panels: true }),
    })) : [{ id: "none", text: ticket.inbox ? "Reports are triaged in Inbox." : "No runs yet.", kind: "notice" }], "runs");
    const tracker = ticket.url && safeLink(ticket.url);
    const result = versioned({ ...page, state: "ready", panel: { ...page.panel, menu },
      head: { id, text: ticket.title, [mobileFacts]: { key: id, priority: ticket.priority, difficulty: ticket.difficulty, ready: ticket.automationReady, projects: [ticket.projectId] }, detail: [catalog.projects?.find(p => p.trackerProjectId === ticket.projectId)?.name,
        ticket.kind, ticket.priority && ticket.priority !== "none" && ticket.priority + " priority",
        ticket.difficulty && (DIFFICULTIES.find(([key]) => key === ticket.difficulty)?.[1] ?? ticket.difficulty) + " difficulty",
        ...new Set([...ticket.labels ?? [], ...ticket.scopes ?? []])].filter(Boolean).join(" · "),
        status: { text: TICKET_STATUSES.find(([key]) => key === ticket.status)?.[1] ?? ticket.status, tone: "neutral" },
        links: tracker ? [{ id: "tracker", text: "Open in tracker", href: tracker, symbol: "arrow.up.right", menu: webMenu }] : [] },
      form: { id: "ticket", trigger: "submit", buttons: [], fields: [{ id: "tab", text: "Ticket view", control: "segment", value: "ticket",
        options: [{ value: "ticket", text: "Ticket" }, { value: "runs", text: "Runs" }] }] }, sections });
    return sections.length <= 32 && Buffer.byteLength(JSON.stringify(result)) <= 512 * 1024 ? result : legacy("unavailable");
  }
  if (surface === destinations.route) {
    z.strictObject({}).parse(client.input ?? {});
    const rows = tabs.parse(MORE_PAGES).map(([route, text, , symbol]) => ({
      id: route, text, symbol, link: { route, presentation: "legacy" },
      menu: [{ intent: "open", text: "Open " + text, symbol: "arrow.right" }, ...webMenu],
    }));
    return versioned({ version: 1, route: surface, presentation: "native", layout: "list", state: "ready",
      requires: requirements[surface], invalidateOn: [], panel: { text: "Controls", menu: [pageLink] },
      sections: [{ id: "destinations", rows }] });
  }
  const enhanced = supports("listActions");
  const browse = enhanced && surface === "/runs";
  if (browse && !supports("search")) return legacy("capability");
  const input = surface === summary.route ? { ...summaryFilters.parse(client.input === undefined ? {} : client.input), offset: 0, limit: 10 }
    : surface === "/runs" ? filters.parse(browse ? {} : client.input) : detailInput.parse(client.input);
  const hasQuery = surface === "/runs" && "query" in input && input.query;
  if (hasQuery && !supports("search")) return legacy("capability");

  const rail = tabs.safeParse(TABS);
  const { status, config } = readState();
  const catalog = listConfig.safeParse(config).data ?? {};
  const source = nativeJobs.safeParse(status);
  if (!rail.success || !source.success) return legacy("unavailable");
  const inspection = enhanced && supports("inspection");
  const { all, list, counts } = runsList(browse && inspection ? reads.archive() : null, source.data.jobs, "id" in input ? {} : input);
  function link(path: string) {
    return { route: path, presentation: fallback(path)?.presentation ?? "native", ...commands(["openNew", "copyLink"]) };
  }
  const navigation = rail.data.map(([path, name, , symbol]) => ({
    ...link(path), text: name, symbol,
    badge: path === "/runs" ? tabBadge(path, { waitingCount: counts.waiting }) : undefined,
  }));
  const panel = navigation.find(tab => tab.route === "/runs");
  if (!panel) return legacy("unavailable");
  const common = {
    version: 1, presentation: "native", route: surface,
    requires: hasQuery ? [...requirements[surface], "search"] : requirements[surface],
    invalidateOn: ["jobs"], theme: { background: "canvas", foreground: "primary", accent: "accent" },
    navigation, panel: { text: panel.text, symbol: panel.symbol, ...commands(["refresh"], ["refresh"]) },
  };
  function describe(job: NativeJob) {
    return {
      [mobileFacts]: { state: job.state, startedAt: job.createdAt, projects: [job.projectId] },
      id: job.id, text: job.label, detail: job.title, provider: job.providerDriver ?? undefined,
      ...job.state === "waiting" && job.thread?.pending && { attention: waitingReason(job) },
      status: { text: stateLabel(job.state), tone: toneOf(job.state) || "neutral" },
    };
  }
  const stateOption = (value: string) => ({
    value, text: value === "open" ? "Open" : value === "all" ? "All" : stateLabel(value),
  });
  const queryField = (value: string) => ({ id: "query", control: "search", text: "Search runs", required: false, value, maxLength });
  if (surface === summary.route && "query" in input) {
    // A read-only projection. The existing dashboard owns all run operations.
    const recent = list.slice(0, input.limit);
    return versioned({
      ...common, layout: "list", input: { state: input.state, query: input.query },
      invalidateOn: [], panel: { text: summary.text, symbol: summary.symbol, ...commands([], ["refresh"]) },
      ...(recent.length ? { state: "ready" } : { state: "empty", message: "No runs match." }),
      form: {
        id: "filters", trigger: "submit",
        fields: [
          queryField(input.query),
          { id: "state", control: "segment", text: "State", required: true, value: input.state,
            options: summaryStates.map(stateOption) },
        ],
        buttons: [{ intent: "apply", ...actions.apply, dialog: {
          title: "Apply filters?", message: "Only the recent runs in this summary will change.", confirm: "Apply",
        } }],
      },
      sections: [
        { id: "totals", heading: { text: "All runs" }, rows: [
          { id: "open", kind: "count", text: "Open", value: counts.open },
          { id: "waiting", kind: "meter", text: "Needs you", value: counts.waiting, total: counts.open },
        ] },
        { id: "recent", heading: { text: "Recent runs" }, rows: recent.map(job => ({
          ...describe(job), kind: "timeline", metadata: job.createdAt,
          link: { route: detail.route, presentation: supports("navigation") && !fallback(detail.route) ? "native" : "legacy", input: { id: job.id } }, ...commands(["open", "copyLink"]),
        })) },
        { id: "attention", when: { field: "state", equals: "waiting" }, rows: [
          { id: "review", kind: "notice", text: "Open a run to review its pending request.", tone: "attention" },
        ] },
      ],
    });
  }
  if (surface === "/start" && "id" in input) {
    const start = startOffer(status, source.data.jobs, input.id);
    if (!start) return legacy("unavailable");
    const { action, target } = start;
    return versioned({
      ...common, layout: "detail", input, state: "ready", invalidateOn: ["jobs", "plans", "models", "upNext", "ticketKeyRevision"],
      panel: { ...common.panel, text: "Start a run", symbol: "play" },
      head: { id: target.id, text: target.key, detail: target.title, ...commands([], [], action) }, sections: [],
    });
  }
  if (browse) {
    const input = listInput.parse(client.input);
    const { rows, paged, tooLarge, ...controls } = listProjection(all, catalog, input);
    if (tooLarge) return legacy("unavailable");
    if (paged && !supports("filterPages")) return legacy("capability");
    const menu = [pageLink,
      { intent: "filter", text: "Filter runs", symbol: "line.3.horizontal.decrease" }];
    const page = versioned({
      ...common, layout: "list", input, ...controls,
      requires: [...common.requires, "listActions", "search", ...(paged ? ["filterPages"] : [])],
      panel: { ...common.panel, menu },
      ...(rows.length ? { state: "ready" } : { state: "empty", message: "No runs match." }),
      sections: [{ id: "runs", heading: { text: panel.text, menu: [collapse] }, rows: rows.map(job => ({
        ...describe(job), metadata: job.completedAt ?? job.dismissedAt ?? job.createdAt, link: { ...link(detail.route), input: { id: job.id } },
        ...runCommands(job, catalog, supports("actions"), { panels: supports("ticket") }),
      })) }],
    });
    return Buffer.byteLength(JSON.stringify(page)) <= 512 * 1024 ? page : legacy("unavailable");
  }
  const stop = (job: typeof all[number]) => supports("actions") ? stopOffer(job) : undefined;
  if ("id" in input) {
    const active = source.data.jobs.find(item => item.id === input.id);
    const inspected = inspection && input.id.length <= 64 ? inspectRun(input.id, active, reads.report) : undefined;
    const job = active ?? inspected?.job;
    if (job && inspected) {
      const project = catalog.projects?.find(p => p.trackerProjectId === job.projectId);
      const actions = runCommands(job, catalog, !!active && supports("actions"), { head: true, panels: supports("ticket") });
      actions.menu.unshift({ intent: "cleanup", text: "Cleanup review", symbol: "externaldrive", subjectId: job.id });
      return versioned({ ...common, layout: "detail", input, state: "ready",
        requires: [...common.requires, "inspection"], invalidateOn: ["jobs", "journal", "recent"],
        panel: { ...common.panel, text: detail.text, menu: [pageLink, ...actions.menu.filter(c => "intent" in c && c.intent === "stopJob")] },
        head: { ...describe(job), metadata: project?.name ?? job.projectId, ...actions }, sections: inspected.sections });
    }
    return versioned({
      ...common, layout: "detail", input, panel: { ...common.panel, text: detail.text,
        ...(enhanced && { menu: [pageLink] }) },
      ...(job ? {
        state: "ready", head: { ...describe(job), ...(enhanced ? runCommands(job, catalog, supports("actions"), { head: true }) : commands(["copyLink", "refresh"], supports("actions") ? [] : undefined, stop(job))) },
        sections: [{
          id: "timing", heading: { text: "Timing", ...(enhanced ? { menu: [collapse] } : commands(["refresh"])) },
          rows: [{ id: "created", text: "Created", detail: job.createdAt, ...commands(["copyLink"]) }],
        }],
      } : { state: "error", message: "Run unavailable.", sections: [] }),
    });
  }

  const { offset, limit, state, query } = input;
  const rows = list.slice(offset, offset + limit).map(job => ({
    ...describe(job),
    link: { ...link("/runs/:id"), input: { id: job.id } },
    ...commands(["open", "copyLink"], [], stop(job)),
  }));
  return versioned({
    ...common, layout: "list", input,
    ...(rows.length ? { state: "ready" } : { state: "empty", message: "No runs match." }),
    form: {
      id: "filters", trigger: "submit", ...commands([], ["apply"]),
      fields: [
        { id: "state", control: "segment", text: "State", required: true, value: state,
          options: states.map(value => ({ ...stateOption(value), badge: counts[value] })) },
        ...(supports("search") ? [queryField(query)] : []),
      ],
    },
    pagination: { offset, limit, total: list.length, next: offset + limit < list.length ? offset + limit : null },
    sections: [{ id: "runs", heading: { text: panel.text, ...commands(["refresh"]) }, rows }],
  });
}
