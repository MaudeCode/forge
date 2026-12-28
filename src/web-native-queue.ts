import { z } from "zod";
import { DIFFICULTIES, ORDERS, PRIORITIES, matchesRunFilters, orderBy, stateLabel, isOpen } from "../web/lib/format.js";
import { planTickets, type Plan, type PlanTicket } from "./store.ts";
import { dispatchProviderSchema } from "./config.ts";
import { filterFields, groups, modelId, previewEnabled, versioned } from "./web-native-offers.ts";
import { composeScreen, limits, memberAccess, receiptRows, startFields, type Context } from "./web-native-start.ts";

const id = z.string().regex(/^\w[\w-]{0,63}$/);
const inputSchema = z.strictObject({
  address: z.string().max(4096).default(""), offset: z.coerce.number().int().nonnegative().default(0),
  receipts: z.string().max(3700), pending: z.string().max(4096), numbering: z.string().max(256),
  model: modelId, provider: z.string().max(64), limits: z.string().max(128),
  project: z.string().max(32), tickets: z.string().max(2048), investigate: z.string(), source: z.uuid(), choice: z.string(), plan: id,
  review: z.literal("yes"), answer: z.string().max(4000), hold: z.string().max(64), restore: z.uuid(),
  edit: id, field: z.enum(["provider", "overrides"]),
}).partial().prefault({});
const mutation = z.strictObject({
  action: z.enum(["pause", "resume", "move", "cancel", "dismiss", "provider", "overrides"]),
  revision: z.string().length(64), plan: id.optional(), target: id.optional(),
  model: modelId.optional(), provider: z.string().optional(), limits: z.string().optional(),
});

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
    if (overrideLimits.join(",") === selection || new Set(selection.split(",")).size === overrideLimits.length)
      return { type: "plan-override" as const, planId, overrideLimits };
  }
}

const command = (intent: string, text: string, symbol: string, values?: Record<string, string>) =>
  ({ intent, text, symbol, values, target: values?.action ?? values?.field });
const copyKey = command("copyKey", "Copy ticket key", "doc.on.doc");
const open = command("open", "Open ticket", "arrow.right");
const select = { ...command("select", "Select", "checkmark.circle"), alternate: { text: "Deselect", symbol: "minus.circle" } };
const fold = { ...command("collapse", "Collapse", "chevron.up"), alternate: { text: "Expand", symbol: "chevron.down" } };
const section = (id: string, text: string, rows: object[]) =>
  ({ id, heading: { text: text + " · " + rows.length, menu: [fold] }, rows });
const review = (key: string, text: string, plan?: string, investigate = false) =>
  command("review", text, investigate ? "magnifyingglass" : "play.fill",
    { ...investigate ? { investigate: key } : { tickets: key }, ...plan && { plan }, review: "yes" });
const ticketLink = (ticket: string) => ({ route: "/ticket", presentation: "legacy", input: { id: ticket } });
const change = (text: string, symbol: string, values: Record<string, string>, message?: string) =>
  ({ ...command("queueChange", text, symbol, values), ...message && {
    destructive: true, dialog: { title: text + "?", message, confirm: text },
  } });

function planCommands(ctx: Context, plan: Plan) {
  const ids = order(ctx), index = ids.indexOf(plan.id), revision = stamp(ids);
  const move = (text: string, symbol: string, to: number) => ({
    ...change(text, symbol, { action: "move", revision, plan: plan.id, target: ids[to] }), target: text,
  });
  const cancel = plan.epic ? "Cancel Epic" : plan.queued ? "Cancel queued run" : "Cancel chain";
  return [
    ...index > 0 ? [move("Move up", "arrow.up", index - 1), move("Move to the top", "arrow.up.to.line", 0)] : [],
    ...index < ids.length - 1 ? [move("Move down", "arrow.down", index + 1)] : [],
    command("editPlan", "Change provider", "cpu", { edit: plan.id, field: "provider" }),
    command("editPlan", "Change overrides", "slider.horizontal.3", { edit: plan.id, field: "overrides" }),
    change(cancel, "xmark", { action: "cancel", plan: plan.id, revision: planStamp(plan) },
      (plan.epic?.title ?? plan.target?.key) + " · Running tickets will finish."),
  ];
}

function memberRow(ctx: Context, plan: Plan, member: PlanTicket, pending: Set<string>) {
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
  return { id: plan.id + ":" + member.id, key, text: key + " · " + member.title, detail, link: ticketLink(key), menu };
}

function personalQueue(ctx: Context, pending: Set<string>) {
  return ctx.plans.flatMap(plan => {
    const members = planTickets(plan), target = plan.target, key = target?.key;
    const menu = [
      ...key ? [open] : [],
      ...plan.queued && target && memberAccess(ctx, plan, target).start && !pending.has(target.key)
        ? [review(target.key, "Start now", plan.id)] : [],
      ...planCommands(ctx, plan), ...key ? [copyKey] : [],
    ];
    const row = { id: "plan:" + plan.id, key, link: key ? ticketLink(key) : undefined, menu,
      drag: ctx.plans.length > 1 ? { plan: plan.id, revision: stamp(order(ctx)) } : undefined,
      text: plan.epic?.title ?? (plan.queued ? key + " · " + target?.title : "Chain to " + key),
      detail: [plan.provider ?? plan.model, plan.queued ? target?.note : members.filter(t => t.done).length + " of " + members.length + " done",
        plan.epic?.after && "After " + plan.epic.after.title, key && pending.has(key) && "Request pending"].filter(Boolean).join(" · ") };
    return [row, ...plan.queued || plan.epic ? [] : members.map(m => memberRow(ctx, plan, m, pending))];
  });
}

export function queueScreen(ctx: Context, raw: unknown) {
  const input = inputSchema.parse(raw ?? {}), params = new URLSearchParams(input.address);
  const pending = new Set(input.pending?.split(","));
  const receipts = receiptRows(ctx, z.array(z.uuid()).max(100).parse(input.receipts?.split(",") ?? []));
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
  const up = ctx.data.upNext, all = [...ctx.rows, ...ctx.waiting];
  const names = new Map(ctx.config.projects.map(p => [p.trackerProjectId, p.name ?? p.key]));
  const projects = [...new Set(all.map(t => t.projectId).filter((p): p is string => !!p))];
  const tags = [...new Set(all.flatMap(t => t.labels ?? []))].sort().map(tag => [tag, tag]);
  const [sort] = field("order", "Order", (["queue","priority","newest","oldest"] as const).map(k => [k, ORDERS[k][0]]), "queue");
  const filters = {
    projects: field("projects", "Project", projects.map(p => [p, names.get(p) ?? p])),
    tags: field("tags", "Tags", tags), tagsNot: field("tagsNot", "Without tags", tags),
    tagMode: field("tagMode", "Match tags", [["or","Any"],["and","All"]], "or")[0] === "and" ? "and" as const : "or" as const,
    difficulties: field("difficulties", "Difficulty", DIFFICULTIES), priorities: field("priorities", "Priority", PRIORITIES),
    epicTickets: field("epicTickets", "Epic tickets", [["show","Include Epic members"]]),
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
      t.holdReason, t.model && "Predicted " + t.model, t.priority, t.difficulty].filter(Boolean).join(" · ");
    return { id: key, key, text: [key, t.title].filter(Boolean).join(" · "), detail, link: ticketLink(key),
      menu: [open, ...busy ? [] : start, ...!held && !busy ? [select] : [], copyKey], buttons: busy ? [] : start.slice(-1) };
  });
  const mine = personalQueue(ctx, pending);
  const next = rows(up?.tickets ?? []), manual = rows(up?.manual?.tickets ?? []), held = rows(ctx.waiting);
  const sections = [{ ...section("mine", "Your queue", mine), heading: { text: "Your queue · " + ctx.plans.length, menu: [fold] } }, requests, section("next", "Up next", next),
    section("manual", "Manual only", manual), section("held", "Held back", held)];
  const active = enabled(ctx), schedule = ctx.config.schedule;
  const toggle = change(active ? "Pause queue" : "Resume queue", active ? "pause" : "play",
    { action: active ? "pause" : "resume", revision: stamp([active]) }, "Running work will be unchanged.");
  const form = { id: "options", trigger: "submit", buttons: [],
    fields: startFields(ctx, input.model ?? "auto", input.provider ?? "auto", input.limits ?? limits.join(",")) };
  const page = { ...base, sections, state: sections.some(s => s.rows.length) ? "ready" : "empty",
    message: !up ? "The queue has not been read yet." : !next.length && !manual.length ? "No ready tickets match." : undefined,
    panel: { text: "Queue", buttons: [toggle], menu: [command("filter", "Filter queue", "line.3.horizontal.decrease")] },
    head: { id: "summary", text: [active ? "Queue on" : "Queue held", schedule?.offAt && "Holds " + schedule.offAt,
      schedule?.onAt && "Starts " + schedule.onAt].filter(Boolean).join(" · "),
      detail: ctx.plans.length + " queued · " + (next.length + manual.length) + " ready · " + held.length + " held" },
    filters: { fields, text: query, searchLabel: "Find a ticket", maxLength: 120 }, form,
    selection: { matches: groups(selected), menu: [
      { ...command("selectAll", "Select all", "checklist"), alternate: { text: "Clear selection", symbol: "checklist" } },
      command("runSelected", "Run selected", "play.fill"), command("done", "Done", "checkmark"),
    ] },
  };
  if (!input.review && !input.restore) return page;
  const { address, offset, edit, field: editing, ...draft } = input;
  if (!draft.source && !draft.restore && !draft.investigate && !draft.tickets?.trim()) return page;
  if (!draft.plan && !draft.source && draft.tickets && draft.tickets.split(",").some(key => !all.some(t => t.key === key)))
    return { ...page, message: "A ticket left the queue. Refresh the selection." };
  const reviewPage = composeScreen(ctx, draft, false);
  if ("hold" in reviewPage && reviewPage.hold && !("decision" in reviewPage))
    return { ...reviewPage, panel: { text: "Answer and start" }, sections: [] };
  return { ...page, state: "ready", decision: "decision" in reviewPage ? reviewPage.decision : undefined,
    message: "message" in reviewPage ? reviewPage.message : page.message };
}
