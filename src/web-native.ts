import { z } from "zod";
import { runsList, stateLabel, toneOf } from "../web/lib/format.js";
import { match, TABS, tabBadge } from "../web/lib/router.js";
import { nativeJobs, previewEnabled, startOffer, stopOffer, subjectId, versioned } from "./web-native-offers.ts";
import { composeScreen, startContext } from "./web-native-start.ts";
import type { WebStreamOptions } from "./web-stream.ts";

// A client advertises its installed vocabulary. Only the server can opt a
// surface in. A link to a rolled-back surface still opens the dashboard.
export const summary = { route: "/run-summary", text: "Run summary", symbol: "chart.bar" } as const;
export const detail = { route: "/runs/:id", text: "Run" } as const;
export const composer = ["/start/new", "/start"].map(route => ({ route, text: "Start a run", symbol: "play.fill" }));
const startRequirements = ["rail", "controls", "screen.v1", "start.v1"];
const requirements = {
  "/start/new": startRequirements,
  [summary.route]: ["controls", "screen.v1"],
  "/start": ["rail", "controls", "composer", "actions", "picker"],
  "/runs": ["rail", "controls", "lists", "runs", "segment"],
  [detail.route]: ["rail", "controls", "lists", "runDetail"],
};
type Surface = keyof typeof requirements;
const route = z.string().max(128).regex(/^\/(?:[a-z][a-z0-9-]*(?:\/(?:[a-z][a-z0-9-]*|:id))*)?$/);
const request = z.strictObject({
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
// diagnostics and thread metadata. No descriptor accepts a transport or URL.
const text = z.string().min(1).max(1024);
const tabRoute = route.refine(path => match(path).path === path);
const tabs = z.array(z.tuple([tabRoute, text, z.string(), z.string().regex(/^[\w.]{1,80}$/)]));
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

export function nativeScreen(body: unknown, readState: WebStreamOptions["readState"], dataDir: string) {
  const client = request.parse(body);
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
  const blocked = fallback(client.route);
  if (blocked) return blocked;
  const surface = client.route as Exclude<Surface, "/start/new">;
  const input = surface === summary.route ? { ...summaryFilters.parse(client.input === undefined ? {} : client.input), offset: 0, limit: 10 }
    : surface === "/runs" ? filters.parse(client.input) : detailInput.parse(client.input);
  const hasQuery = surface === "/runs" && "query" in input && input.query;
  if (hasQuery && !supports("search")) return legacy("capability");

  const rail = tabs.safeParse(TABS);
  const status = readState().status;
  const source = nativeJobs.safeParse(status);
  if (!rail.success || !source.success) return legacy("unavailable");
  const { all, list, counts } = runsList(null, source.data.jobs, "id" in input ? {} : input);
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
  function describe(job: typeof all[number]) {
    return {
      id: job.id, text: job.label, detail: job.title,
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
  const stop = (job: typeof all[number]) => supports("actions") ? stopOffer(job) : undefined;
  if ("id" in input) {
    const job = all.find(item => item.id === input.id);
    return versioned({
      ...common, layout: "detail", input, panel: { ...common.panel, text: detail.text },
      ...(job ? {
        state: "ready", head: { ...describe(job), ...commands(["copyLink", "refresh"], supports("actions") ? [] : undefined, stop(job)) },
        sections: [{
          id: "timing", heading: { text: "Timing", ...commands(["refresh"]) },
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
