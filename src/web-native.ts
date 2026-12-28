import { z } from "zod";
import { runsList, stateLabel, toneOf } from "../web/lib/format.js";
import { match, TABS, tabBadge } from "../web/lib/router.js";
import { nativeJobs, previewEnabled, startOffer, stopOffer, subjectId, versioned } from "./web-native-actions.ts";
import type { WebStreamOptions } from "./web-stream.ts";

// A client advertises its installed vocabulary. Only the server can opt a
// surface in. A link to a rolled-back surface still opens the dashboard.
const requirements = {
  "/start": ["rail", "controls", "composer", "actions", "picker"],
  "/runs": ["rail", "controls", "lists", "runs", "segment"],
  "/runs/:id": ["rail", "controls", "lists", "runDetail"],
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
const filters = z.strictObject({
  state: z.enum(states).default("open"),
  query: z.string().max(maxLength).default(""),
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

export function nativeScreen(body: unknown, readState: WebStreamOptions["readState"]) {
  const client = request.parse(body);
  if (!client.versions.includes(1)) return legacy("version");
  const supports = (capability: string) => client.capabilities.includes(capability);
  function fallback(path: string) {
    if (!Object.hasOwn(requirements, path)) return legacy("unavailable");
    if (!previewEnabled(path)) return legacy("disabled");
    if (!requirements[path as Surface].every(supports)) return legacy("capability");
  }
  const blocked = fallback(client.route);
  if (blocked) return blocked;
  const surface = client.route as Surface;
  const input = surface === "/runs" ? filters.parse(client.input) : detailInput.parse(client.input);
  const hasQuery = "query" in input && input.query;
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
      ...common, layout: "detail", input,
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
          options: states.map(value => ({ value, text: value === "open" ? "Open" : value === "all" ? "All" : stateLabel(value), badge: counts[value] })) },
        ...(supports("search") ? [{ id: "query", control: "search", text: "Search runs", required: false, value: query, maxLength }] : []),
      ],
    },
    pagination: { offset, limit, total: list.length, next: offset + limit < list.length ? offset + limit : null },
    sections: [{ id: "runs", heading: { text: panel.text, ...commands(["refresh"]) }, rows }],
  });
}
