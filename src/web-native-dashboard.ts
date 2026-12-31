import { mobileFacts } from "./web-mobile.ts";
import { z } from "zod";
import { decisionSentence, nowSections, milestoneFeeds, modelStatus, providerOf, PROVIDERS, QUOTA_HOLDS, streamReason,
  WINDOW_NAMES } from "../web/lib/format.js";
import { APPEARANCES, THEMES } from "../web/lib/theme.js";
import { MORE_PAGES, TABS, tabBadge } from "../web/lib/router.js";
import { currentReports, inboxChange, inboxMutation, inboxScreen, reportRow } from "./web-native-inbox.ts";
import { allowance, sourceViews, statusSchema } from "./web-native-settings.ts";
import { memberRow, personalQueue } from "./web-native-queue.ts";
import { limits, receiptRows, type Context } from "./web-native-start.ts";
import { command, eventActions, pagedSection, section, previewEnabled, versioned } from "./web-native-offers.ts";

export const dashboardAccents = Object.fromEntries(THEMES.map(({ id, light, dark }) =>
  [id, { light: light.accent, dark: dark.accent }]));

type Job = Context["data"]["jobs"][number];
const refresh = command("refresh", "Refresh", "arrow.clockwise");
const panel = (text: string) => ({ text, buttons: [refresh] });
const link = (route: string) => ({ route, presentation: "legacy" });
const go = (text: string, route: string, symbol: string) => ({ ...command("navigate", text, symbol, { route }), target: route });
const copy = (text: string) => command("copyText", text, "doc.on.doc");
const inputSchema = z.strictObject({
  address: z.string().max(4096), offset: z.string().max(6),
  dismissed: z.string().max(6500), failures: z.string().max(3700), queued: z.string().max(3700),
  receipts: z.string().max(3700), pending: z.string().max(4096), kind: z.string().max(32),
  reserve: z.enum(["true", "false"]), appearance: z.string().max(32), palette: z.string().max(64),
}).partial().prefault({});
const kinds = [["all", "Everything"], ["runs", "Runs"], ["decision", "Checks"], ["cleanup", "Cleanup"], ["triage", "Triage"]];

function log(ctx: Context, kind: string, archive: Job[]) {
  const known = new Set([...ctx.data.jobs, ...archive].map(j => j.id));
  const rows = (ctx.status.journal ?? []).filter(e => kind === "all" || (kind === "runs" ? e.kind.startsWith("job.")
    : kind === "cleanup" ? e.kind.startsWith("cleanup.") : e.kind === kind)).map(e => {
    const run = e.jobId && known.has(e.jobId) ? e.jobId : undefined;
    return { id: String(e.id), text: e.text.slice(0, 4096), kind: "timeline", detail: e.kind, metadata: e.time,
      ...eventActions(run) };
  });
  return { panel: panel("Log"), state: rows.length ? "ready" : "empty", invalidateOn: ["journal", "jobs"],
    message: rows.length ? undefined : "Nothing recorded yet.", sections: [section("events", "Log", rows)],
    form: { id: "journal", trigger: "submit", buttons: [], fields: [{ id: "kind", control: "segment", text: "Kind",
      value: kind, options: kinds.map(([value, text]) => ({ value, text })) }] } };
}

const switches = ["enabled", "queue", "repair", "upstream", "triage"] as const;
function switchRows(ctx: Context, route: string) {
  const c = ctx.config;
  return switches.flatMap(id => {
    if (id !== "enabled" && id !== "queue" && !c[id]) return [];
    const enabled = id === "enabled" ? c.enabled : c[id]?.enabled ?? id === "queue";
    const title = { enabled: "Automation", queue: "Queue", repair: "CI repairs", upstream: "Upstream", triage: "Triage" }[id];
    const values = { route, action: id, revision: versioned([route, id, enabled]).revision };
    const toggle = command("operate", (enabled ? "Pause " : "Resume ") + title.toLowerCase(), enabled ? "pause.fill" : "play.fill", values);
    return [{ id, text: title, enabled, status: { text: enabled ? "On" : "Paused", tone: enabled ? "ok" : "attention" },
      menu: [toggle], buttons: [toggle] }];
  });
}

const mutation = z.union([inboxMutation,
  z.strictObject({ route: z.literal("/controls"), action: z.enum(switches), revision: z.string().length(64) }),
  z.strictObject({ route: z.literal("/sources"), action: z.literal("triage"), revision: z.string().length(64) }),
]);
export function dashboardChange(ctx: Context, raw: unknown) {
  const input = mutation.parse(raw);
  if (input.action === "report") return inboxChange(ctx, input);
  const { route, action, revision } = input;
  if (!previewEnabled(route)) return;
  const row = switchRows(ctx, route).find(r => r.id === action);
  if (row?.buttons[0].values?.revision === revision)
    return { type: "switch", path: action === "enabled" ? "/api/enabled" : "/api/" + action + "/enabled", enabled: !row.enabled } as const;
}

const displayTime = (at: string) => new Date(at).toLocaleString("en-US", {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
});

function capacity(ctx: Context, active: Job[]) {
  const c = ctx.config, status = statusSchema.parse(ctx.status);
  const slots = (key: typeof PROVIDERS[number]["concurrency"]) => c.concurrency?.[key] ?? 1;
  const meter = (id: string, text: string, value: number, total: number) =>
    ({ id, text: value > total ? text + " · limit " + total : text, kind: "meter", value, total: Math.max(total, value) });
  const rows: object[] = [meter("host", "Host slots", active.length, PROVIDERS.reduce((n, p) => n + slots(p.concurrency), 0))];
  for (const { name, driver, concurrency } of PROVIDERS) {
    const stream = status.streams.find(s => s.driver === driver), quota = allowance(status, driver);
    const used = active.filter(job => providerOf(job) === driver).length;
    const held = c.enabled && QUOTA_HOLDS.some(value => stream?.reason === value);
    const start = command("review", "Start anyway on " + name, "play.fill",
      { model: "auto", provider: driver, limits: limits.join(","), tickets: "", review: "yes" });
    const models = (stream?.models ?? []).flatMap(m => {
      const preset = c.models?.find(p => p.id === m.id);
      return preset ? [preset.name + " · " + modelStatus(preset, quota, m.reason).text] : [];
    });
    const reason = !c.enabled && !used ? "Paused" : streamReason(stream?.reason);
    rows.push({ id: driver, text: name + " · " + used + " of " + slots(concurrency) + " slots",
      detail: [reason, quota?.capturedAt && "Read " + displayTime(quota.capturedAt), stream?.quotaError,
        !quota && !stream?.quotaError && "No allowance reading yet.", ...models].filter(Boolean).join("\n"),
      menu: [go("Provider limits", "/settings/limits", "gauge"), go("Models", "/settings/models", "cpu"), ...held ? [start] : []],
      buttons: held ? [start] : [] });
    const windows = [...quota?.windows ?? []];
    const fable = quota?.factoryRouting?.fableRemainingPercent;
    if (fable != null && !windows.some(w => w.name === "fable")) windows.push({ name: "fable", remaining: fable });
    for (const w of windows) {
      const label = [(WINDOW_NAMES as Record<string, string>)[w.name] ?? w.name, w.reserved != null && "Reserve " + w.reserved + "%",
        w.resetsAt && "Resets " + displayTime(w.resetsAt)].filter(Boolean).join(" · ");
      const id = driver + "-" + w.name;
      rows.push(w.remaining == null ? { id, text: label, detail: "Unavailable" } : meter(id, label, Math.max(0, Math.round(w.remaining)), 100));
    }
  }
  return section("capacity", "Capacity", rows, PROVIDERS.length);
}

function issues(ctx: Context) {
  const feeds = (ctx.status as { milestones?: { feeds?: Record<string, { error?: string }> } }).milestones?.feeds;
  const names: Record<string, string> = milestoneFeeds;
  const errors = Object.entries(feeds ?? {}).flatMap(([id, feed]) => feed.error ? [{ title: names[id] ?? id, cause: feed.error }] : []);
  return [
    { source: "T3 session milestones", href: "/settings/sources", error: errors.length ? { problems: errors } : null },
    { source: "Session tickets", href: "/queue?origin=sessions", error: ctx.status.sessionTickets?.error },
    { source: "Epics", href: "/queue?view=epics", error: ctx.status.epicsError },
  ].filter(i => i.error);
}

export function dashboardScreen(ctx: Context, route: string, raw: unknown, version: unknown, archive: () => Job[],
                                run: (job: Job) => object) {
  const input = inputSchema.parse(raw);
  if (route === "/activity") return log(ctx, kinds.find(([id]) => id === input.kind)?.[0] ?? "all", archive());
  if (route === "/sources") {
    const params = new URLSearchParams(input.address);
    if (params.has("view") && params.get("view") !== "triage") return;
    if (input.reserve === "true") params.set("reserve", "yes");
    else params.delete("reserve");
    const inbox = ctx.config.triage || ctx.status.triageStreams?.length || currentReports(ctx.status).length ||
      ctx.status.triageMatches?.length || ctx.status.triageResults?.length;
    const views = Object.values(sourceViews).filter(view => view.id !== "triage" || inbox);
    return { views, ...inboxScreen(ctx, params, false, switchRows(ctx, route).find(r => r.id === "triage")),
      form: { id: "triage", trigger: "submit", buttons: [], fields: [{ id: "reserve", text: "Override triage pause and reserve",
        control: "toggle", value: input.reserve ?? "false" }] },
      invalidateOn: ["triageReports", "triageMatches", "triageResults", "triageStreams", "triageDecision"] };
  }
  const { config, status, data } = ctx;
  const ids = z.array(z.uuid()).max(100).parse(input.receipts ? input.receipts.split(",") : []);
  const requests = receiptRows(ctx, ids);
  const failures = new Set(input.failures?.split(",").filter(id => ids.includes(id)));
  const queued = new Set(input.queued?.split(",").filter(id => ids.includes(id) && !failures.has(id)));
  const dismissed = new Set(input.dismissed?.split(","));
  const pending = new Set(input.pending?.split(","));
  const reports = currentReports(status);
  const reportsById = new Map(reports.map(event => [event.data.ticketId, event]));
  const groups = nowSections({ jobs: data.jobs, plans: ctx.plans, reports, issues: issues(ctx) });
  const jobs = new Map(data.jobs.map(job => [job.id, job]));
  const problems = groups.needs.flatMap(item => item.kind === "problem" ? [{
    id: versioned([item.source, item.problem]).revision, text: item.problem.title, metadata: item.source,
    detail: [item.problem.cause, ...item.problem.subjects ?? []].filter(Boolean).join("\n").slice(0, 4096),
    menu: [copy("Copy issue"), go("Open " + item.source, item.href, "arrow.right"), refresh,
      command("dismissIssue", "Dismiss", "xmark")],
  }] : []).filter(row => !dismissed.has(row.id));
  const problemRows = [...new Map(problems.map(row => [row.id, row])).values()];
  const waitingCount = data.jobs.filter(j => j.state === "waiting").length;
  const issueCount = problemRows.length + failures.size;
  const counts = { needsCount: groups.needs.filter(i => i.kind !== "problem").length + issueCount, waitingCount, issueCount };
  const badges = Object.fromEntries(TABS.map(([path]) => [path, tabBadge(path, counts)]));
  const common = { state: "ready", badges, invalidateOn: ["jobs", "plans", "streams", "decision", "models", "pinnedEpics",
    "sessionTickets", "epicsError", "milestones", "triageReports", "ticketKeyRevision"] };
  const start = go("Start a run", "/start/new", "plus");
  const receipts = { id: "requests", rows: requests };
  if (route === "/controls") {
    const schedule = config.schedule, at = status.decision?.at;
    const timing = [schedule?.offAt && "Pauses " + displayTime(schedule.offAt), schedule?.onAt && "Resumes " + displayTime(schedule.onAt),
      at && (config.enabled ? "Next check " + displayTime(new Date(Date.parse(at) + (config.pollSeconds ?? 60) * 1000).toISOString()) : "Last check " + displayTime(at))];
    const logout = { ...command("signOut", "Sign out", "rectangle.portrait.and.arrow.right"), destructive: true,
      dialog: { title: "Sign out?", message: "Any unsaved settings will be discarded.", confirm: "Sign out" } };
    return { ...common, panel: { text: "Controls", buttons: [start, refresh, logout] },
      head: { id: "connection", text: typeof version === "string" ? "Forge " + version : "Forge",
        detail: timing.filter(Boolean).join("\n"), menu: [go("Schedule", "/settings/limits", "clock")] },
      form: { id: "appearance", trigger: "submit", buttons: [], fields: [
        { id: "appearance", text: "Appearance", control: "segment", value: input.appearance ?? "system",
          options: APPEARANCES.map(([value, text]) => ({ value, text })) },
        { id: "palette", text: "Palette", control: "picker", value: input.palette ?? "factory",
          options: THEMES.map(({ id, label }) => ({ value: id, text: label })) },
      ] },
      sections: [section("automation", "Automation", switchRows(ctx, route)), receipts,
        pagedSection(section("issues", "Issues", problemRows, issueCount)), section("destinations", "Upkeep", MORE_PAGES.map(([route, text, , symbol]) =>
          ({ id: route, text, symbol, link: link(route), menu: [command("open", "Open " + text, "arrow.right")] })))] };
  }
  const active = [...groups.working, ...groups.ci].map(item => jobs.get(item.id)!);
  const needs: object[] = [...problemRows];
  for (const item of groups.needs) {
    if (item.kind === "run") needs.push(run(jobs.get(item.id)!));
    if (item.kind === "report") {
      const event = reportsById.get(item.event.data.ticketId);
      if (event) needs.push(reportRow(status, event, route));
    }
    if (item.kind === "blocked-ticket") {
      const plans = ctx.plans.filter(p => item.planIds.includes(p.id));
      const rows = plans.flatMap(plan => {
        const ticket = [...plan.tickets, plan.target].find(t => t?.id === item.ticket.id);
        return ticket ? [memberRow(ctx, plan, ticket, pending)] : [];
      });
      if (rows.length) needs.push({ ...rows[0], [mobileFacts]: { projects: [item.ticket.projectId] }, id: item.id, detail: item.hold.reason,
        menu: [...rows[0].menu.filter(c => c.values?.action !== "dismiss"),
          ...rows.flatMap(r => r.menu.filter(c => c.values?.action === "dismiss").map(c => ({
            ...c, target: c.values?.plan, text: rows.length > 1 ? c.text + " · " + c.values?.plan : c.text,
          })))] });
    }
  }
  const plans = personalQueue(ctx, pending, true);
  const group = (id: string, text: string, rows: object[], empty: string, count = rows.length) =>
    section(id, text, count ? rows : [{ id: id + "-empty", kind: "notice", text: empty }], count);
  return { ...common, panel: { text: "Now", buttons: [start, refresh] },
    head: { id: "summary", [mobileFacts]: { running: active.length, attention: counts.needsCount, queued: plans.length + queued.size },
      text: active.length + " running · " + counts.needsCount + (counts.needsCount === 1 ? " needs you · " : " need you · ") + (plans.length + queued.size) + " queued",
      detail: decisionSentence(status.decision), menu: [go("Runs", "/runs", "play"), go("Queue", "/queue", "list.number")] },
    sections: [receipts, group("needs", "Needs you", needs, "Nothing needs you.", counts.needsCount),
      group("working", "Working", groups.working.map(r => run(jobs.get(r.id)!)), "Nothing is working."),
      group("ci", "CI and review", groups.ci.map(r => run(jobs.get(r.id)!)), "No runs in review."),
      group("mine", "Your queue", plans, "Nothing queued.", plans.length + queued.size), capacity(ctx, active)].map(pagedSection) };
}
