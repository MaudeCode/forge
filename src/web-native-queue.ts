import { mobileFacts } from "./web-mobile.ts";
import { z } from "zod";
import { providerName, ticketLink as trackerTicket, DIFFICULTIES, ORDERS, PRIORITIES, matchesRunFilters, matchEpic, epicFilterRows, epicProjects, orderBy, safeLink, stateLabel, isOpen } from "../web/lib/format.js";
import { planTickets, type Plan, type PlanTicket } from "./store.ts";
import { dispatchProviderSchema } from "./config.ts";
import { command, copyKey, fold, ticketLink, pagedSection, section, filterFields, groups, textChunks, modelId, previewEnabled, versioned } from "./web-native-offers.ts";
import { inboxScreen, relatedReport } from "./web-native-inbox.ts";
import { origin, originRows, composeScreen, limits, memberAccess, receiptRows, startFields, type Context } from "./web-native-start.ts";

const id = z.string().regex(/^\w[\w-]{0,63}$/);
const inputSchema = z.strictObject({
  address: z.string().max(4096).default(""), offset: z.coerce.number().int().nonnegative().default(0),
  receipts: z.string().max(3700), pending: z.string().max(4096), numbering: z.string().max(256),
  model: modelId, provider: z.string().max(64), limits: z.string().max(128),
  project: z.string().max(32), tickets: z.string().max(2048), investigate: z.string(), source: z.uuid(), choice: z.string(), plan: id,
  review: z.literal("yes"), answer: z.string().max(4000), hold: z.string().max(64), restore: z.uuid(),
  expanded: z.string().max(4096), epic: id, afterPlanId: z.union([id, z.literal("none")]),
  edit: id, field: z.enum(["provider", "overrides"]),
}).partial().prefault({});
const mutation = z.strictObject({
  action: z.enum(["remove", "pin", "unpin", "pause", "resume", "move", "cancel", "dismiss", "provider", "overrides"]),
  revision: z.string().length(64), plan: id.optional(), target: id.optional(),
  model: modelId.optional(), provider: z.string().optional(), limits: z.string().optional(),
});

const planChoice = (ctx: Context, plan: Plan) => plan.provider ? providerName(plan.provider) :
  ctx.data.models.find(model => model.id === plan.model)?.name ?? (plan.model === "auto" ? "Auto" : plan.model);
const enabled = (ctx: Context) => ctx.config.queue?.enabled ?? true;
const order = (ctx: Context) => ctx.plans.map(p => p.id);
const stamp = (binding: object) => versioned(binding).revision;
const planStamp = (p: Plan) => stamp([p.id, p.model, p.provider, p.overrideLimits, p.dismissed, p.epic?.id, p.target?.id]);
const asLimits = (value: Plan["overrideLimits"]) => value === true ? limits : value || [];

// Reconstruct a typed scheduler command from current state, never from a client URL or CLI arguments.
export function queueChange(ctx: Context, raw: unknown) {
  const { action, revision, plan, target, model, provider, limits: selection } = mutation.parse(raw);
  if (!previewEnabled("/queue")) return;
  if (action === "pause" || action === "resume") {
    if (revision === stamp([enabled(ctx)]) && enabled(ctx) === (action === "pause"))
      return { type: "queue-switch", enabled: action === "resume" } as const;
    return;
  }
  if (action === "remove" && target) {
    const row = originRows(ctx, "sessions").find(t => t.id === target);
    if (!row || revision !== stamp([row.id, row.key, ctx.revision])) return;
    return { type: "session-dismiss", taskId: row.id } as const;
  }
  if ((action === "pin" || action === "unpin") && target) {
    const pinned = ctx.status.pinnedEpics?.includes(target) ?? false;
    if (revision !== stamp([target, pinned]) || pinned !== (action === "unpin") ||
        !epicItems(ctx).some(e => e.id === target && (!e.finished || pinned))) return;
    return { type: "epic-pin", id: target, pinned: !pinned } as const;
  }
  const p = ctx.plans.find(p => p.id === plan);
  if (!p) return;
  if (action === "move") {
    const expected = order(ctx), planIds = [...expected];
    const to = target ? expected.indexOf(target) : -1;
    if (to < 0 || revision !== stamp(expected)) return;
    planIds.splice(to, 0, ...planIds.splice(expected.indexOf(p.id), 1));
    return { type: "plan-move" as const, expected, planIds };
  }
  if (revision !== planStamp(p)) return;
  const planId = p.id;
  if (action === "cancel") return { type: "plan-cancel", planId } as const;
  if (action === "dismiss") {
    const member = planTickets(p).find(t => t.id === target);
    if (member && memberAccess(ctx, p, member).dismiss)
      return { type: "plan-dismiss", planId, taskId: member.id } as const;
  }
  if (action === "provider" && model) {
    if (model !== "auto" && (!ctx.data.models.some(m => m.id === model) || provider && provider !== "auto")) return;
    return { type: "plan-provider", planId, model,
      provider: provider && provider !== "auto" ? dispatchProviderSchema.parse(provider) : undefined } as const;
  }
  if (action === "overrides" && selection !== undefined) {
    const overrideLimits = limits.filter(key => selection.split(",").includes(key));
    if (!selection || selection.split(",").length === overrideLimits.length)
      return { type: "plan-override" as const, planId, overrideLimits };
  }
}

export const sessionRemoval = "Only the session list changes. Removed entries stay off the list even if reported again.";
const queueStatus = (text: string) => ({ text, tone: "neutral" });
const open = command("open", "Open ticket", "arrow.right");
const select = { ...command("select", "Select", "checkmark.circle"), alternate: { text: "Deselect", symbol: "minus.circle" } };
const review = (key: string, text: string, plan?: string, investigate = false) =>
  command(investigate ? "investigate" : "review", text, investigate ? "magnifyingglass" : "play.fill",
    { ...investigate ? { investigate: key } : { tickets: key }, ...plan && { plan }, review: "yes" });
const change = (text: string, symbol: string, values: Record<string, string>, message?: string) =>
  ({ ...command("queueChange", text, symbol, values), ...message && {
    destructive: true, dialog: { title: text + "?", message, confirm: text },
  } });

// Now has no edit form or drag order. Its `review` command opens Queue with these values.
function planCommands(ctx: Context, plan: Plan, overview = false) {
  const ids = order(ctx), index = ids.indexOf(plan.id), revision = stamp(ids);
  const move = (text: string, symbol: string, to: number) => ({
    ...change(text, symbol, { action: "move", revision, plan: plan.id, target: ids[to] }), target: text,
  });
  const cancel = plan.epic ? "Cancel Epic" : plan.queued ? "Cancel queued run" : "Cancel chain";
  const edit = (text: string, symbol: string, field: string) =>
    command(overview ? "review" : "editPlan", text, symbol, { edit: plan.id, field, ...overview && { plan: plan.id } });
  return [
    ...!overview && index > 0 ? [move("Move up", "arrow.up", index - 1), { ...move("Move to the top", "arrow.up.to.line", 0), swipe: true }] : [],
    ...!overview && index < ids.length - 1 ? [move("Move down", "arrow.down", index + 1)] : [],
    edit("Change provider", "cpu", "provider"),
    edit("Change overrides", "slider.horizontal.3", "overrides"),
    change(cancel, "xmark", { action: "cancel", plan: plan.id, revision: planStamp(plan) },
      (plan.epic?.title ?? plan.target?.key) + " · Running tickets will finish."),
  ];
}

export function memberRow(ctx: Context, plan: Plan, member: PlanTicket, pending: Set<string>) {
  const { key } = member, access = memberAccess(ctx, plan, member);
  const job = ctx.data.jobs.find(j => j.taskId === member.id && isOpen(j));
  const status = member.done ? "Done" : plan.dismissed?.includes(member.id) ? "Dismissed" : job ? stateLabel(job.state)
    : access.blocked?.reason ?? (access.ahead.length ? "After " + access.ahead.map(t => t.key).join(", ") : member.note);
  const detail = [status, member.outside && "Outside this Epic", member.runnable === false && "Project not included",
    member.hold, member.automationReady === false && (member.readiness?.reasons.map(r => r.message).join(", ") || "Automation off"),
    pending.has(key) && "Request pending"].filter(Boolean).join(" · ");
  const menu = [open,
    ...access.start && !pending.has(key) ? [review(key, "Start now", plan.id)] : [],
    ...access.investigate && !pending.has(key) ? [review(key, "Investigate", plan.id, true)] : [],
    ...access.dismiss ? [change("Dismiss from plan", "minus.circle",
      { action: "dismiss", plan: plan.id, target: member.id, revision: planStamp(plan) },
      "Skip " + key + " in this plan. The ticket stays unchanged.")] : [],
    copyKey];
  const state = member.done || plan.dismissed?.includes(member.id) || job ? status!
    : pending.has(key) ? "Request pending" : access.blocked || access.ahead.length ? "Blocked"
    : member.hold || member.runnable === false || member.automationReady === false ? "Held"
    : member.note || plan.epic?.after || member.umbrella ? "Waiting" : "Ready";
  // Tickets of one project need no icon each; their plan's row has it.
  const mixed = new Set(planTickets(plan).map(t => t.projectId)).size > 1;
  return { id: plan.id + ":" + member.id, [mobileFacts]: mixed ? { projects: [member.projectId] } : undefined, status: queueStatus(state), key, text: key + " · " + member.title, detail, link: ticketLink(key), menu };
}

function pinCommand(id: string, pinned: boolean) {
  return change(pinned ? "Unpin" : "Pin", pinned ? "pin.slash" : "pin",
    { action: pinned ? "unpin" : "pin", target: id, revision: stamp([id, pinned]) });
}

export function personalQueue(ctx: Context, pending: Set<string>, overview = false) {
  return ctx.plans.flatMap(plan => {
    const members = planTickets(plan), target = plan.target, key = target?.key;
    const projects = plan.epic ? epicProjects(plan, ctx.config.projects) : [];
    const menu = [
      ...plan.epic ? [openEpic, pinCommand(plan.epic.id, ctx.status.pinnedEpics?.includes(plan.epic.id) ?? false)] : [],
      ...key ? [open] : [],
      ...plan.queued && target && memberAccess(ctx, plan, target).start && !pending.has(target.key)
        ? [review(target.key, "Start now", plan.id)] : [],
      ...planCommands(ctx, plan, overview), ...key ? [copyKey] : [],
    ];
    const row = { id: "plan:" + plan.id, key, [mobileFacts]: { ...!plan.queued && { completed: members.filter(t => t.done).length, total: members.length },
      projects: plan.epic ? projects.map(p => p.trackerProjectId) : [target?.projectId] },
      status: queueStatus(key && pending.has(key) ? "Request pending" : plan.epic?.after?.cancelled ? "Blocked"
        : plan.queued || plan.epic?.after ? "Queued" : "Running"),
      link: plan.epic ? epicLink(plan.epic.id) : key ? ticketLink(key) : undefined, menu,
      drag: !overview && ctx.plans.length > 1 ? { plan: plan.id, revision: stamp(order(ctx)) } : undefined,
      text: plan.epic?.title ?? (plan.queued ? key + " · " + target?.title : "Chain to " + key),
      detail: [planChoice(ctx, plan), plan.queued ? target?.note : members.filter(t => t.done).length + " of " + members.length + " done",
        plan.epic?.after && "After " + plan.epic.after.title,
        ...plan.epic ? [projects[0]?.name, ...!overview && plan.epic.labels || []] : [], key && pending.has(key) && "Request pending"].filter(Boolean).join(" · ") };
    return [row, ...overview || plan.queued || plan.epic ? [] : members.map(m => memberRow(ctx, plan, m, pending))];
  });
}

export async function queueScreen(ctx: Context, raw: unknown, readEpic: (id: string) => Promise<unknown>, inbox = false) {
  const input = inputSchema.parse(raw ?? {}), params = new URLSearchParams(input.address);
  const pending = new Set(input.pending?.split(","));
  const receipts = receiptRows(ctx, z.array(z.uuid()).max(100).parse(input.receipts ? input.receipts.split(",") : []));
  const requests = { id: "requests", heading: { text: "Requests" }, rows: receipts };
  const numbering = ctx.revision ?? "";
  const base = { numbering, panel: { text: "Queue", buttons: [command("refresh", "Refresh", "arrow.clockwise")] } };
  if (input.edit) {
    const p = ctx.plans.find(plan => plan.id === input.edit);
    if (!p) return { ...base, state: "error", sections: [], message: "This plan is no longer active." };
    const fields = startFields(ctx, p.model, p.provider ?? "auto", asLimits(p.overrideLimits).join(","));
    return { ...base, panel: { text: p.epic?.title ?? p.target?.key ?? "Plan" }, state: "ready", sections: [],
      message: "Only future starts change. Running tickets keep their current settings.",
      form: { id: "plan", trigger: "submit", fields: fields.filter(f => (f.id === "limits") === (input.field === "overrides")),
        buttons: [command("apply", "Save", "checkmark", { action: input.field!, plan: p.id, revision: planStamp(p) })] } };
  }
  const { field, fields } = filterFields(params);
  const epicId = id.safeParse(params.get("epic")).data;
  const epicView = params.get("view") === "epics" || !!epicId;
  const up = ctx.data.upNext, all = [...ctx.rows, ...ctx.waiting];
  const inboxView = params.get("origin") === "inbox" && !epicView;
  if (inboxView && !inbox) return;
  const source = epicView ? undefined : origin.safeParse(params.get("origin")).data;
  const origins = source ? originRows(ctx, source) : [];
  const candidates = source ? origins : epicView ? epicItems(ctx).flatMap(epicFilterRows) : all;
  const names = new Map(ctx.config.projects.map(p => [p.trackerProjectId, p.name ?? p.key]));
  const projects = [...new Set(candidates.map(t => t.projectId).filter((p): p is string => !!p))];
  const tags = [...new Set(candidates.flatMap(t => t.labels ?? []))].sort().map(tag => [tag, tag]);
  const defaultOrder = source ? "newest" : epicView ? "project" : "queue";
  const orders: (keyof typeof ORDERS)[] = ["priority","newest","oldest"];
  if (!source) orders.unshift(defaultOrder);
  const [sort] = field("order", "Order", orders.map(k => [k, ORDERS[k][0]]), defaultOrder);
  const filters = {
    projects: field("projects", "Project", projects.map(p => [p, names.get(p) ?? p])),
    tags: field("tags", "Tags", tags), tagsNot: field("tagsNot", "Without tags", tags),
    tagMode: field("tagMode", "Match tags", [["or","Any"],["and","All"]], "or")[0] === "and" ? "and" as const : "or" as const,
    difficulties: field("difficulties", "Difficulty", DIFFICULTIES), priorities: field("priorities", "Priority", PRIORITIES),
    sessions: source === "sessions" ? field("sessions", "Session",
      origins.flatMap(t => t.sources.map(s => [s.threadId, s.title || "Session"]))) : [],
    epicTickets: epicView ? [] : field("epicTickets", "Epic tickets", [["show","Include Epic members"]]),
  };
  const query = params.get("q") ?? "";
  const matches = (t: typeof all[number]) => !ctx.active({ id: t.id ?? "", key: t.key }) && matchesRunFilters(t, filters, query);
  const selected: string[] = [];
  const rows = (tickets: typeof all) => tickets.filter(matches).toSorted(orderBy(sort)).map(t => {
    const { key } = t, held = "reason" in t, busy = pending.has(key);
    const start = held ? [review(key, "Investigate", undefined, true),
      ...t.conflict !== "artifacts" && (t.holdReason || t.automationReady === false) ? [review(key, "Answer and start")] : []]
      : [review(key, "Start")];
    if (!held && !busy) selected.push(key);
    const detail = [busy && "Request pending", held ? t.reason : t.after.length ? "After " + t.after.join(", ") : "Ready",
      t.holdReason, t.model && "Predicted " + t.model, t.priority && t.priority !== "none" && t.priority + " priority",
      t.difficulty && t.difficulty + " difficulty"].filter(Boolean).join(" · ");
    return { id: key, key, [mobileFacts]: { title: t.title, priority: t.priority, difficulty: t.difficulty, projects: [t.projectId] }, status: queueStatus(busy ? "Request pending" : held ? "Held" : t.after.length ? "Blocked" : "Ready"), text: [key, t.title].filter(Boolean).join(" · "), detail, link: ticketLink(key),
      menu: [open, ...busy ? [] : start, ...!held && !busy ? [select] : [], copyKey], buttons: busy ? [] : start.slice(-1) };
  });
  const mine = personalQueue(ctx, pending);
  const next = rows(up?.tickets ?? []), manual = rows(up?.manual?.tickets ?? []), held = rows(ctx.waiting);
  const sections = [section("mine", "Your queue", mine, ctx.plans.length), requests, section("next", "Up next", next),
    section("manual", "Manual only", manual), section("held", "Held back", held)];
  const active = enabled(ctx), schedule = ctx.config.schedule;
  const toggle = { ...change(active ? "Pause queue" : "Resume queue", active ? "pause" : "play",
    { action: active ? "pause" : "resume", revision: stamp([active]) }, "Running work will be unchanged."), destructive: active };
  const form = { id: "options", trigger: "submit", buttons: [],
    fields: startFields(ctx, input.model ?? "auto", input.provider ?? "auto", input.limits ?? limits.join(",")) };
  const views = [
    { id: "next", text: "Up next", address: "", count: ctx.status.queueCounts?.next },
    { id: "epics", text: "Epics", address: "view=epics", count: ctx.status.queueCounts?.epics },
    { id: "sessions", text: "Sessions", address: "origin=sessions", count: ctx.status.queueCounts?.sessions },
    { id: "reports", text: "Reports", address: "origin=reports", count: ctx.status.queueCounts?.reports },
  ];
  if (inbox) views.push({ id: "inbox", text: "Inbox", address: "origin=inbox", count: ctx.status.queueCounts?.inbox });
  const options = command("startOptions", "Start options", "slider.horizontal.3");
  const selectionMode = { ...command("selectionMode", "Select tickets", "checkmark.circle"),
    alternate: { text: "Done selecting tickets", symbol: "checkmark" } };
  if (inboxView) {
    const reports = inboxScreen(ctx, params, true);
    return { ...base, views, ...reports,
      panel: { ...reports.panel, buttons: [toggle], menu: [...reports.panel.menu, toggle] } };
  }
  const normal = { ...base, views, sections, state: sections.some(s => s.rows.length) ? "ready" : "empty",
    message: !up ? "The queue has not been read yet." : !next.length && !manual.length ? "No ready tickets match." : undefined,
    panel: { text: "Queue", buttons: [toggle], menu: [command("filter", "Filter queue", "line.3.horizontal.decrease"), toggle, options, selectionMode, ...base.panel.buttons] },
    head: { id: "summary", [mobileFacts]: { queued: ctx.plans.length, readyCount: next.length + manual.length, held: held.length },
      text: [active ? "Queue on" : "Queue held", schedule?.offAt && "Holds " + schedule.offAt,
      schedule?.onAt && "Starts " + schedule.onAt].filter(Boolean).join(" · "),
      detail: ctx.plans.length + " queued · " + (next.length + manual.length) + " ready · " + held.length + " held" },
    filters: { fields, text: query, searchLabel: "Find a ticket", maxLength: 120 }, form,
    selection: { matches: groups(selected), menu: [
      { ...command("selectAll", "Select all", "checklist"), alternate: { text: "Clear selection", symbol: "checklist" } },
      command("runSelected", "Run selected", "play.fill"), command("done", "Done", "checkmark"),
    ] },
  };
  const sourceRows = origins.filter(t => matchesRunFilters(t, filters, query))
    .toSorted((a,b) => Number(pending.has(b.key)) - Number(pending.has(a.key)) || orderBy(sort)(a,b));
  const view = source ? { ...normal, ...originPage(ctx, source, sourceRows, pending, normal.selection.menu, inbox) } : epicView ? { ...normal,
    ...await epicPage(ctx, input, params, pending, filters, query, sort, epicId, readEpic),
  } : normal;
  const visible = view.sections.some(s => s.id === "requests") || !receipts.length
    ? view.sections : [requests, ...view.sections];
  const page = { ...view, sections: visible.map(pagedSection) };
  if (!input.review && !input.restore) return page;
  const { address, offset, edit, expanded, field: editing, ...draft } = input;
  if (draft.epic && draft.afterPlanId && draft.afterPlanId !== "none" && !ctx.plans.some(p => p.id === draft.afterPlanId && p.epic))
    return { ...page, message: "The selected plan is no longer active. Choose when to start again." };
  if (draft.afterPlanId === "none" || !draft.epic) delete draft.afterPlanId;
  if (draft.epic && (draft.epic !== epicId && draft.afterPlanId || draft.tickets || draft.plan || draft.source)) return page;
  if (!draft.epic && !draft.source && !draft.restore && !draft.investigate && !draft.tickets?.trim()) return page;
  if (source && !draft.source && !draft.restore && !draft.investigate) Object.assign(draft, { origin: source });
  if (!draft.plan && !draft.source && draft.tickets && draft.tickets.split(",").some(key => !(source ? sourceRows : all).some(t => t.key === key)))
    return { ...page, message: "A ticket left the queue. Refresh the selection." };
  const reviewPage = composeScreen(ctx, draft, false);
  if ("hold" in reviewPage && reviewPage.hold && !("decision" in reviewPage))
    return { ...reviewPage, panel: { text: "Answer and start" }, sections: [] };
  return { ...page, state: "ready", decision: "decision" in reviewPage ? reviewPage.decision : undefined,
    message: "message" in reviewPage ? reviewPage.message : page.message };
}

const openEpic = command("open", "Open Epic", "arrow.right");
const epicLink = (epic: string) => ({ route: "/epic", presentation: "native", input: { id: epic } });
const detailSchema = z.object({
  id, title: z.string(), status: z.string().nullish(), priority: z.string().nullish(), assignee: z.string().nullish(),
  archived: z.boolean().optional(), description: z.string().nullish(), acceptanceCriteria: z.string().nullish(),
  url: z.string().optional(), comments: z.array(z.object({ id, author: z.string(), body: z.string(), createdAt: z.string() })).default([]),
});

// An active plan replaces its catalog row. Only the latest run of an absent Epic is history.
function epicItems(ctx: Context) {
  const rows = new Map<string, { id: string; title: string; labels?: string[]; tickets: PlanTicket[]; restrictedCount?: number;
    plan?: Plan; finished?: boolean; denial?: string }>();
  for (const entry of ctx.status.epics ?? []) rows.set(entry.id, { ...entry, denial: entry.startBlock?.message });
  for (const plan of ctx.status.plans ?? []) {
    if (!plan.epic) continue;
    const { id, title, labels, restrictedCount } = plan.epic;
    const finished = plan.state !== "active", previous = rows.get(id);
    if (finished && previous && (!previous.finished || previous.plan!.createdAt >= plan.createdAt)) continue;
    rows.set(id, { id, title, labels, tickets: plan.tickets, restrictedCount, plan, finished, denial: plan.epic.error });
  }
  return [...rows.values()];
}

async function epicPage(ctx: Context, input: z.infer<typeof inputSchema>, params: URLSearchParams, pending: Set<string>,
  filters: NonNullable<Parameters<typeof matchesRunFilters>[1]>, query: string, sort: string, selected: string | undefined,
  readEpic: (id: string) => Promise<unknown>) {
  const expanded = new Set(params.has("open") ? params.getAll("open").slice(0, 1) : input.expanded?.split(","));
  const catalog = epicItems(ctx);
  const items = catalog.flatMap(e => {
    if (selected && selected !== e.id) return [];
    const { id, title, tickets, plan, finished } = e;
    const { show, listed } = matchEpic(e, filters, query);
    if (!selected && !listed) return [];
    const shown = selected ? tickets : tickets.filter(show);
    const pinned = ctx.status.pinnedEpics?.includes(id) ?? false;
    const after = plan?.epic?.after;
    const state = finished ? plan?.state === "done" ? "Finished" : "Cancelled" : after ? after.cancelled ? "Blocked" : "Queued"
      : plan ? "Running" : e.denial ? "Can’t start" : "Ready";
    const label = pinned ? "Pinned" : state;
    const rank = ["Pinned", "Running", "Queued", "Ready", "Can’t start", "Blocked"].indexOf(label);
    const spans = epicProjects(e, ctx.config.projects), main = spans[0], project = main ? ctx.config.projects.indexOf(main) : ctx.config.projects.length;
    const byProject = !finished && sort === "project";
    const group = finished ? "Finished" : byProject ? main?.name ?? "No project" : label;
    const progress = tickets.filter(t => t.done || plan?.dismissed?.includes(t.id)).length;
    const detail = [pinned && "Pinned", state, progress + " of " + tickets.length + " complete",
      shown.length < tickets.length && shown.length + " matching", plan && planChoice(ctx, plan),
      after && (after.cancelled ? after.title + " was cancelled. Cancel this Epic and queue it again." : "After " + after.title),
      e.restrictedCount && e.restrictedCount + " restricted", e.denial, pending.has("epic-" + id) && "Request pending",
      !selected && !byProject && main?.name, ...e.labels ?? []]
      .filter(Boolean).join(" · ");
    const visible = expanded.has(id);
    const menu = [
      ...selected ? [command("copyLink", "Copy link", "link")] : [openEpic],
      ...!finished || pinned ? [pinCommand(id, pinned)] : [],
      ...selected ? [] : [command("expand", visible ? "Hide tickets" : "Show tickets", visible ? "chevron.up" : "chevron.down", { id })],
      ...!plan && !e.denial && !pending.has("epic-" + id) ? [command("review", "Run Epic", "play.fill", { epic: id, review: "yes" })] : [],
      ...plan && !finished ? planCommands(ctx, plan) : [],
    ];
    const row = { id: "epic:" + id, [mobileFacts]: { completed: progress, total: tickets.length, pinned, state, projects: spans.map(p => p.trackerProjectId) }, status: queueStatus(state), text: title, detail, link: epicLink(id), menu };
    const members = (selected || visible) ? shown.map(t => memberRow(ctx, plan ?? {
      id, tickets, state: "done", createdAt: "", model: "auto", overrideLimits: [],
    }, t, pending)) : [];
    const priority = tickets.toSorted(orderBy("priority"))[0]?.priority;
    const createdAt = tickets.map(t => t.createdAt).sort().at(-1);
    return [{ project, group, rank, row, members, finished, priority, createdAt, number: Number(title.match(/^\s*\d+/)?.[0] ?? Infinity) }];
  });
  if (selected) {
    const data = detailSchema.safeParse(await readEpic(selected)).data;
    const item = items[0];
    if (!data || data.id !== selected)
      return { state: "error", message: "Epic unavailable. Refresh to try again.", sections: [], selection: undefined, filters: undefined,
        panel: { text: "Epic", buttons: [command("refresh", "Refresh", "arrow.clockwise")] }, form: undefined, head: undefined };
    const href = data.url && safeLink(data.url);
    const paragraphs = (id: string, text: string, body?: string | null, metadata?: string) =>
      textChunks(body).map((detail, index) =>
        ({ id: index ? id + ":" + index : id, text, metadata, detail }));
    const info = [data.description, data.acceptanceCriteria].flatMap((body, i) =>
      paragraphs("notes" + i, i ? "Acceptance" : "Description", body));
    const discussion = data.comments.flatMap(c => paragraphs(c.id, c.author, c.body, c.createdAt));
    const choices = ctx.plans.filter(p => p.epic && p.epic.id !== selected);
    const menu = item?.row.menu ?? [];
    const canStart = !data.archived && menu.some(c => c.intent === "review");
    const fields: object[] = startFields(ctx, input.model ?? "auto", input.provider ?? "auto", input.limits ?? limits.join(","));
    const stale = input.afterPlanId && input.afterPlanId !== "none" && !choices.some(p => p.id === input.afterPlanId);
    if (choices.length || stale) fields.unshift({ id: "afterPlanId", control: "picker", text: "Start after", value: input.afterPlanId ?? "none",
      required: true, options: [{ value: "none", text: "No wait" }, ...choices.map(p => ({ value: p.id, text: p.epic!.title })),
        ...stale ? [{ value: input.afterPlanId, text: "Plan no longer active", available: false }] : []] });
    return { state: "ready", filters: undefined, selection: undefined, message: undefined,
      panel: { text: data.title, menu: menu.filter(c => canStart || c.intent !== "review") },
      head: { id: selected, [mobileFacts]: item?.row[mobileFacts], status: item?.row.status, text: [data.status, data.priority, data.assignee, data.archived && "Archived"].filter(Boolean).join(" · ") || data.title,
        detail: item?.row.detail ?? "No plan available", links: href ? [{ id: "tracker", text: "Open in tracker", href, menu: [
          command("openNew", "Open in tracker", "safari"), command("copyLink", "Copy link", "link")] }] : [] },
      form: canStart ? { id: "epic", trigger: "submit", fields, buttons: menu.filter(c => c.intent === "review") } : undefined,
      sections: [section("members", "Tickets", item?.members ?? []), section("notes", "Notes", info, [data.description, data.acceptanceCriteria].filter(Boolean).length),
        section("discussion", "Discussion", discussion, data.comments.length)] };
  }
  items.sort((a,b) => Number(!!a.finished) - Number(!!b.finished) || (sort === "project"
    ? a.project - b.project || a.rank - b.rank || a.number - b.number
    : a.rank - b.rank || orderBy(sort)(a, b)));
  const grouped = Map.groupBy(items, item => item.group);
  const sections = [...grouped].map(([group, rows]) => ({
    id: "group-" + group, heading: { text: group + " · " + rows.length, menu: [fold] },
    rows: rows.flatMap(({ row, members }) => [row, ...members]),
  }));
  return { sections, state: sections.length ? "ready" : "empty", selection: undefined,
    message: ctx.status.epicsError ? "Epic list unavailable. Pull to refresh." : !sections.length ? "No matching Epics." : undefined };
}

export function sessionLink(sources: readonly { at: string; threadId: string }[]) {
  const latest = sources.toSorted((a, b) => b.at.localeCompare(a.at))[0];
  return latest ? [{ ...command("thread", "Open session", "bubble.left"), subjectId: latest.threadId }] : [];
}

function originPage(ctx: Context, source: z.infer<typeof origin>, tickets: ReturnType<typeof originRows>[number][],
  pending: Set<string>, selection: object[], inbox: boolean) {
  const sessions = source === "sessions";
  const rows = tickets.map(t => {
    const { key } = t, event = t.event?.data;

    const job = ctx.data.jobs.find(j => j.taskId === t.id && isOpen(j));
    const hold = ctx.waiting.find(h => h.key === key);
    const busy = pending.has(key) || ctx.active(t);
    const reason = pending.has(key) ? "Request pending" : job ? stateLabel(job.state) : busy ? "Already queued"
      : t.unavailable ?? hold?.holdReason ?? hold?.reason ?? (t.automationReady === false ? "Automation off" : undefined);
    const run = !busy && !t.unavailable ? [review(key, "Run")] : [];
    const report = event?.ticketId && event.inboxId && ctx.config.tracker &&
      trackerTicket(ctx.config, { projectId: event.inboxId, taskId: event.ticketId });
    const links = report ? [{ id: "report", text: "Open report", href: report, symbol: "doc.text",
      menu: [command("openNew", "Open report", "safari"), command("copyLink", "Copy link", "link")] }] : [];
    const sourceReport = inbox && event?.ticketId && relatedReport(ctx.status, event.ticketId, "/queue");
    const menu = [open, ...run,
      ...sourceReport ? sourceReport.menu.filter(c => c.intent === "operate") : [],
      ...sessionLink(t.sources),
      ...report ? [{ ...command("external", "Open report", "doc.text"), target: "report", swipe: true }] : [],
      ...job ? [{ ...command("run", "Open run", "arrow.right"), subjectId: job.id }] : [],
      ...sessions ? [change("Remove", "minus.circle", {
        action: "remove", target: t.id, revision: stamp([t.id, key, ctx.revision]),
      }, key + " · " + sessionRemoval)] : [], select, copyKey];
    const project = ctx.config.projects.find(p => p.trackerProjectId === t.projectId)?.name ?? t.projectId;
    const priority = PRIORITIES.find(([value]) => value === t.priority)?.[1];
    const difficulty = DIFFICULTIES.find(([value]) => value === t.difficulty)?.[1];
    return { id: key, key, [mobileFacts]: { projects: [t.projectId] }, text: key + " · " + t.title, link: ticketLink(key), menu, buttons: run, links,
      kind: "timeline", metadata: t.createdAt,
      status: queueStatus(pending.has(key) ? "Request pending" : job ? stateLabel(job.state) : busy ? "Already queued"
        : t.unavailable ? "Blocked" : hold || t.automationReady === false ? "Held" : "Ready"),
      detail: [reason, t.refreshError && "Tracker read failed", ...new Set(t.sources.map(s => s.title || "Session")),
        event?.ticket && "From " + event.ticket, project, priority && priority + " priority", difficulty && difficulty + " difficulty"]
        .filter(Boolean).join(" · ").slice(0,4096) };
  });
  const menu = [...selection];
  if (sessions) menu.splice(2, 0, { ...command("removeSelected", "Remove selected", "minus.circle"), destructive: true,
    dialog: { title: "Remove selected tickets?", message: sessionRemoval, confirm: "Remove" } });
  return { state: rows.length ? "ready" : "empty", sections: [section(source, sessions ? "Sessions" : "Reports", rows)],
    message: (sessions && ctx.status.sessionTickets?.error?.message) || (rows.length ? undefined : "No matching tickets."),
    selection: { matches: groups(rows.map(row => row.id)), menu } };
}
