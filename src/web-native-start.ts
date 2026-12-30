import { z } from "zod";
import { providerName, reportRows, ticketLink, safeLink, planLaunchBlock, OVERRIDES, PROVIDERS, boundedTicketKeyPattern, openTickets, operationText, parseTicketInput,
  queueTickets, ticketKey, ticketRefusal } from "../web/lib/format.js";
import { holdAnswerSchema } from "./hold-answer.ts";
import { readOperation } from "./operations.ts";
import { modelId, nativeJobs, startState, ticket, versioned } from "./web-native-offers.ts";
import { dispatchProviderSchema, type Config } from "./config.ts";
import type { readStatus } from "./status.ts";
import { planTickets, type Plan } from "./store.ts";
import type { WebStreamOptions } from "./web-stream.ts";

const key = z.string().regex(boundedTicketKeyPattern);
const facets = {
  title: z.string().optional(), priority: z.string().optional(), difficulty: z.string().optional(),
  labels: z.array(z.string()).optional(), epicId: z.string().nullish(), createdAt: z.string().optional(),
  model: z.string().nullish(),
};
const held = z.object({
  ...facets,
  key, id: z.string().optional(), reason: z.string(), holdReason: z.string().nullish(),
  automationReady: z.boolean().optional(), conflict: z.string().optional(), projectId: z.string().optional(),
});
const holds = z.object({ tickets: z.array(ticket.extend({ ...facets, title: ticket.shape.title })), held: z.array(held).default([]), onHold: z.array(held).default([]) });
const catalog = startState.extend({
  upNext: holds.extend({ manual: holds.optional() }).nullish(),
}).merge(nativeJobs);
const projects = z.object({ projects: z.array(z.object({ key: z.string().regex(/^[A-Z0-9]{1,32}$/) })) });
const previousInput = z.object({
  ticket: key, answer: holdAnswerSchema.optional(), model: modelId, provider: z.string().optional(), ticketKeyRevision: z.string().optional(),
  overrideLimits: z.union([z.boolean(), z.array(z.string())]), chain: z.string().optional(), reconcile: z.boolean().optional(),
});
const blockers = z.array(z.object({
  id: z.string(), key, title: z.string(), projectId: z.string().optional(), blockedBy: z.array(z.string()), runnable: z.boolean(),
}));

export function startContext(state: ReturnType<WebStreamOptions["readState"]>, dataDir: string) {
  const data = catalog.safeParse(state.status).data, config = projects.safeParse(state.config).data;
  if (!data || !config) return;
  const rows = data.upNext ? queueTickets(data.upNext) : [];
  const waiting = [data.upNext, data.upNext?.manual].flatMap(list => list ? [...list.held, ...list.onHold] : []);
  // Never offer a choice if the same key would select more than one target.
  if (new Set([...rows, ...waiting].map(row => row.key)).size !== rows.length + waiting.length) return;
  const keys = config.projects.map(project => project.key);
  const active = openTickets(data.jobs, data.plans), running = openTickets(data.jobs);
  const revision = data.ticketKeyRevision ?? undefined;
  function receipt(id: string) {
    const op = readOperation(dataDir, id);
    if (!op || op.id !== id) return;
    const input = previousInput.safeParse(op.input).data;
    const result = op.result?.data;
    const current = input && op.state === "done" && input.ticketKeyRevision === revision && !input.reconcile;
    const refusal = current && ticketRefusal({ ...op, input });
    const tree = current && !input.chain && result?.reason === "blocked-ticket-plan-required"
      ? blockers.safeParse(result.tree?.tickets).data : undefined;
    const hold = current && input.answer && result?.answerProgress ? waiting.find(row => row.key === input.ticket) : undefined;
    const saved = hold && input?.answer && (hold.holdReason ?? null) === input.answer.holdReason
      && !!hold.automationReady === input.answer.automationReady ? input.answer : undefined;
    return { op, input, refusal, tree, saved };
  }
  const status = state.status as ReturnType<typeof readStatus> & { pinnedEpics?: string[] };
  const plans = (status.plans ?? []).filter(plan => plan.state === "active");
  return { data, keys, rows, waiting, revision, active, running, receipt, plans, status, config: state.config as Config };
}
export type Context = NonNullable<ReturnType<typeof startContext>>;
export const origin = z.enum(["sessions", "reports"]);
const reportRow = z.object({
  key, id: z.string(), title: z.string(), projectId: z.string(), priority: z.string().optional(),
  difficulty: z.string().nullish(), labels: z.array(z.string()).optional(), epicId: z.string().nullish(),
  createdAt: z.string().optional(), automationReady: z.boolean().optional(), unavailable: z.string().nullish(),
  event: z.object({ data: z.object({ ticket: key.optional(), ticketId: z.string().optional(), inboxId: z.string().optional() }) }).optional(),
});

export function originRows(ctx: Context, name: z.infer<typeof origin>) {
  if (name === "sessions") return (ctx.status.sessionTickets?.rows ?? []).flatMap(t =>
    t.sources?.length ? [{ ...t, id: t.taskId, event: undefined }] : []);
  return reportRows(ctx.rows, ctx.status.triageResults ?? [], ctx.active).flatMap(row => {
    const t = reportRow.safeParse(row).data;
    return t ? [{ ...t, difficulty: t.difficulty ?? undefined, sources: [], refreshError: undefined }] : [];
  });
}

const choice = z.enum(["first", "all", "investigate"]);
const options = {
  model: modelId, provider: z.string().max(64), limits: z.string().max(128),
};
export const composeParameters = z.strictObject({
  ...options, origin: origin.optional(), epic: z.string().regex(/^[\w-]{1,64}$/).optional(), afterPlanId: z.string().regex(/^[\w-]{1,64}$/).optional(),
  plan: z.string().regex(/^[\w-]{1,64}$/).optional(), ticket: z.union([key, z.literal("")]), answer: z.string().max(4000).optional(),
  choice: choice.optional(), source: z.uuid().optional(),
});
type Parameters = z.infer<typeof composeParameters>;

export function memberAccess(context: Context, plan: Plan, member: Plan["tickets"][number]) {
  const settled = (t: typeof member) => t.done || plan.dismissed?.includes(t.id);
  const waiting = plan.state === "active" && !settled(member) && !context.running(member);
  const blocked = planLaunchBlock(member, plan);
  const ahead = plan.tickets.filter(t => !settled(t) && (member === plan.target || member.blockedBy.includes(t.id)));
  return { blocked, ahead, dismiss: waiting, investigate: waiting && blocked && member.runnable !== false,
    start: waiting && !blocked && !ahead.length && !plan.epic?.after && !member.umbrella
      && member.runnable !== false && member.automationReady !== false && !member.hold };
}
export const limits = OVERRIDES.map(([id]) => id);
function captured(input: z.infer<typeof previousInput>) {
  const selected = input.overrideLimits;
  return { model: input.model, provider: input.provider ?? "auto",
    limits: (selected === true ? limits : selected || []).join(",") };
}

function target(context: Context, ticket: string) {
  const row = context.rows.find(t => t.key === ticket);
  const hold = context.waiting.find(t => t.key === ticket);
  const subject = { key: ticket, id: row?.id ?? hold?.id ?? "" };
  const answerable = hold && (hold.holdReason || hold.automationReady === false) ? hold : undefined;
  return { row, hold, subject, answerable };
}

// Both the review and the two action requests derive the identical, single-ticket offer.
// In particular a client can neither invent a blocker tree nor turn a missing ticket into an investigation.
export function composeItem(context: Context, parameters: Parameters) {
  const { ticket, model, provider, limits: selection, source, choice, answer } = parameters;
  if (parameters.afterPlanId && !parameters.epic) return;
  if (ticket && !context.keys.includes(ticket.split("-")[0]!)) return;
  const { row, hold, subject, answerable } = target(context, ticket);
  const original = parameters.origin && originRows(context, parameters.origin).filter(t => t.key === ticket);
  if (original && (original.length !== 1 || original[0].unavailable || context.active(original[0]) ||
      parameters.plan || parameters.epic || row && original[0].id !== row.id)) return;
  const prior = source ? context.receipt(source) : undefined;
  const investigating = choice === "investigate";
  const chain = choice === "first" || choice === "all" ? choice : undefined;
  if (source && (!prior || prior.input?.ticket !== ticket || !choice)) return;
  const plan = parameters.plan ? context.plans.find(p => p.id === parameters.plan) : undefined;
  const member = plan && planTickets(plan).find(t => t.key === ticket);
  const access = plan && member && memberAccess(context, plan, member);
  if (parameters.plan && (!access || source || chain || selection !== limits.join(",")
      || !(investigating ? access.investigate : access.start))) return;
  if (investigating && !plan) {
    if (context.running(subject) || !(prior ? prior.refusal : hold) || selection !== limits.join(",")) return;
  } else if (!plan && context.active(subject)) return;
  if (chain) {
    if (!prior || !prior.tree || !prior.input || (chain === "first" && !prior.tree.some(t => t.runnable && !t.blockedBy.length))) return;
    const original = captured(prior.input);
    if (original.model !== model || original.provider !== provider || original.limits !== selection) return;
  }
  const answering = !plan && !choice && answerable;
  if (!!answering !== (answer !== undefined) || (answering && answering.holdReason && !answer?.trim())) return;
  const preset = context.data.models.find(m => m.id === model);
  const drivers = provider === "auto" ? undefined : dispatchProviderSchema.safeParse(provider).data;
  if ((model !== "auto" && !preset) || (provider !== "auto" && (!drivers || model !== "auto"))) return;
  const selected = selection ? selection.split(",") : [];
  const overrideLimits = limits.filter(id => selected.includes(id));
  if (overrideLimits.length !== selected.length) return;
  const dispatch = {
    ticket, ticketKeyRevision: context.revision, model, provider: drivers, overrideLimits, chain,
    reconcile: investigating ? true as const : undefined,
    answer: answering && answer !== undefined ? { text: answer.trim(), holdReason: answering.holdReason ?? null, automationReady: !!answering.automationReady } : undefined,
  };
  if (parameters.epic) {
    const { epic, afterPlanId } = parameters;
    const entry = context.status.epics?.find(e => e.id === epic);
    const before = context.plans.find(p => p.id === afterPlanId && p.epic);
    if (!entry || entry.startBlock || context.plans.some(p => p.epic?.id === epic)
        || ticket || source || choice || answer !== undefined || parameters.plan || afterPlanId && !before) return;
    const title = (before ? "Queue " : "Run ") + entry.title + "?";
    const consequence = before ? "Wait until " + before.epic!.title + " finishes. No ticket starts before then."
      : "Run eligible members and outside blockers as they become ready.";
    const action = versioned({ subjectId: "epic-" + epic, available: true, denial: undefined, title, consequence, parameters },
      [entry, preset, before?.epic, dispatch]);
    return { action, dispatch: { ...dispatch, epic, afterPlanId }, name: preset?.name ?? (drivers ? providerName(drivers) : "Auto") };
  }
  const title = investigating ? `Investigate ${ticket}?` : chain === "first" ? `Run the first blocker of ${ticket}?`
    : chain ? `Run the chain to ${ticket}?` : answering ? `Answer and start ${ticket}?` : `Start ${ticket || "the next eligible ticket"}?`;
  const conflict = access?.blocked?.conflict ?? (prior && prior.refusal || hold)?.conflict;
  const consequence = investigating ? (conflict === "artifacts"
    ? "A new run can close merged work, deliver unmerged work or remove clean abandoned branches, worktrees and threads. Active sessions stay untouched."
    : "A new run checks why this ticket cannot start and asks you about any decisions.")
    : chain ? [chain === "all" ? "Run eligible blockers as they unblock, then the target last." : "Run only the first available blocker.",
      prior?.tree?.map(t => t.key + (t.runnable ? "" : " (not included)")).join(", ")].join(" ")
    : answering ? "Save the answer as a ticket comment, clear the hold and start work." : "";
  const action = versioned({ subjectId: ticket || "next", available: true, denial: undefined, title, consequence, parameters },
    [context.revision, row, hold, original?.[0].id, parameters.plan, member, preset, prior?.tree, prior?.refusal, dispatch]);
  return { action, dispatch, name: preset?.name ?? (drivers ? providerName(drivers) : "Auto") };
}

const draft = z.strictObject({
  project: z.string().max(32), tickets: z.string().max(2048), ...options,
  answer: z.string().max(4000), hold: z.string().max(64), link: z.string().max(128),
  review: z.literal("yes"), source: z.uuid(), choice, investigate: key,
  origin: origin.optional(), epic: composeParameters.shape.epic, afterPlanId: composeParameters.shape.afterPlanId,
  plan: composeParameters.shape.plan, restore: z.uuid(), pending: z.string().max(4096), receipts: z.string().max(3700), numbering: z.string().max(256),
}).partial();
const auto = { value: "auto", text: "Auto" };
const choose = (text: string, symbol: string, values: Record<string, string>, available = true) =>
  ({ intent: "choose", text, symbol, values, available });

export function receiptRows(context: Context, ids: string[]) {
  return ids.flatMap(id => {
    const receipt = context.receipt(id);
    if (!receipt) return [];
    const { op, input, tree, refusal } = receipt;
    const buttons = [];
    const entries = tree?.map(t => {
      const ahead = t.blockedBy.map(other => tree.find(row => row.id === other)?.key ?? other);
      return `${t.key} · ${ahead.length ? "after " + ahead.join(", ") : t.runnable ? "can start" : "not included"} · ${t.title}`;
    });
    if (receipt.saved) buttons.push(choose("Review saved answer", "text.bubble", { restore: id }));
    if (tree && input) {
      const available = !context.active(target(context, input.ticket).subject);
      buttons.push(choose("Run the first blocker", "play", { source: id, choice: "first" },
        available && tree.some(t => t.runnable && !t.blockedBy.length)));
      buttons.push({ ...choose("Run the whole chain", "link", { source: id, choice: "all" }, available), intent: "chain" });
    } else if (refusal && !context.running({ key: refusal.key, id: refusal.id ?? "" })) {
      buttons.push({ ...choose("Investigate held work", "magnifyingglass", { source: id, choice: "investigate" }), intent: "investigate" });
    }
    const links = tree?.flatMap(t => {
      const href = context.config.tracker && t.projectId && safeLink(ticketLink(context.config, { taskId: t.id, projectId: t.projectId }));
      return href ? [{ id: t.id, href, key: t.key, text: t.key, symbol: "tag", menu: [
        { intent: "openNew", text: "Open in tracker", symbol: "safari" },
        { intent: "copyKey", text: "Copy ticket key", symbol: "doc.on.doc", values: { key: t.key } },
      ] }] : [];
    });
    const epic = z.object({ epic: z.string() }).safeParse(op.input).data;
    return [{ id, links, menu: buttons, text: epic ? context.status.epics?.find(e => e.id === epic.epic)?.title ?? "Epic" : input?.ticket || "Next eligible ticket",
      detail: [operationText(op), ...entries ?? []].join("\n").slice(0, 4096), buttons }];
  });
}

function parseTickets(text: string, project: string, keys: string[]) {
  const values = text.trim().split(/[\s,;]+/);
  if (!text.trim()) return [""];
  const tickets = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    const matches = [...value.matchAll(/(?:^|[^a-z0-9])([a-z0-9]{1,32}-\d{1,9})(?![a-z0-9])/gi)];
    if (matches.length > 1) return [];
    const match = matches[0];
    if (!match && !/^\d{1,9}$/.test(value)) return [];
    const key = match ? ticketKey(match[1]) : `${project}-${parseTicketInput(value, keys).number}`;
    if (!keys.includes(key.split("-")[0]!) || !boundedTicketKeyPattern.test(key)) return [];
    tickets.add(key);
  }
  return [...tickets];
}

export function startFields(context: Context, preset: string, provider: string, selection: string) {
  const { data } = context;
  return [
    // Chips hold several values joined by commas, as a provider choice does. None picked is Auto.
    { id: "provider", text: "Providers · Auto if none", control: "chips", value: provider === "auto" ? "" : provider, when: { field: "model", equals: "auto" },
      options: PROVIDERS.map(p => ({ value: p.driver, text: p.name })) },
    { id: "model", text: "Model preset", control: "picker", required: true, value: preset,
      options: [auto, ...data.models.map(m => ({ value: m.id, text: m.name }))] },
    { id: "limits", text: "Override limits", control: "chips", value: selection,
      options: OVERRIDES.map(([value, text]) => ({ value, text })) },
  ];
}

export function composeScreen(context: Context, raw: unknown, linked: boolean) {
  const input = draft.parse(raw ?? {});
  // A partial answer can be reopened as a draft only while the same hold is still displayed.
  if (input.restore) {
    const prior = context.receipt(input.restore);
    if (prior?.saved && prior.input) {
      const { ticket } = prior.input;
      Object.assign(input, captured(prior.input), { project: ticket.split("-")[0], tickets: ticket, answer: prior.saved.text,
        hold: versioned(target(context, ticket).answerable!, context.revision).revision });
    }
    delete input.review;
  }
  const ids = z.array(z.uuid()).max(100).parse(input.receipts ? input.receipts.split(",") : []);
  const receipts = receiptRows(context, ids);
  const pending = new Set(input.pending?.split(","));
  const { keys, data, revision } = context;
  const panel = { text: "Start a run", symbol: "play.fill",
    buttons: [{ intent: "refresh", text: "Refresh", symbol: "arrow.clockwise" }] };
  const sections = [
    { id: "requests", heading: { text: "Requests" }, rows: receipts },
    { id: "held", heading: { text: "Held work" }, rows: context.waiting.slice(0, 100).map(h => ({
      id: h.key, text: h.key, detail: h.holdReason ?? h.reason,
      buttons: [choose("Investigate " + h.key, "magnifyingglass", { investigate: h.key }, !context.running(target(context, h.key).subject))],
    })) },
  ];
  const base = { panel, sections, numbering: revision ?? "" };
  if (!keys.length) return { ...base, state: "empty", message: "No projects configured." };
  const link = linked && boundedTicketKeyPattern.test(input.link ?? "") ? ticketKey(input.link) : "";
  const project = input.project ?? (link.split("-")[0] || keys[0]!);
  const tickets = input.tickets ?? (link.split("-")[1] ?? "");
  const preset = input.model ?? "auto", provider = preset === "auto" && input.provider || "auto";
  const selection = input.limits ?? limits.join(",");
  const prior = input.source ? context.receipt(input.source) : undefined;
  const names = input.investigate ? [input.investigate] : prior?.input ? [prior.input.ticket] : parseTickets(tickets, project, keys);
  const single = names.length === 1 ? names[0] : undefined;
  const holding = !input.plan && single && !input.choice && !input.investigate ? target(context, single).answerable : undefined;
  const binding = holding ? versioned(holding, revision).revision : undefined;
  const answer = binding && binding === input.hold ? input.answer ?? "" : "";
  const result = {
    ...base, state: "ready", hold: binding,
    form: {
      id: "start", trigger: "submit", buttons: [{ intent: "apply", text: "Review start", symbol: "play.fill" }],
      fields: [
        { id: "project", text: "Project", control: "picker", value: project, required: true,
          options: keys.map(value => ({ value, text: value })) },
        { id: "tickets", text: linked ? "Ticket number or key" : "Numbers or keys · blank for next eligible",
          control: "text", required: linked, maxLength: 2048, value: tickets },
        ...holding ? [{ id: "answer", text: holding.holdReason ? "Answer" : "Answer (optional)", control: "text",
          value: answer, required: !!holding.holdReason, maxLength: 4000 }] : [],
        ...startFields(context, preset, provider, selection),
      ],
    },
    head: holding ? { id: holding.key, text: holding.holdReason ?? "Enable agent work",
      detail: "Your answer becomes a ticket comment. Leave out passwords and keys." } : undefined,
  };
  const warn = (message: string) => ({ ...result, message });
  if (input.numbering !== undefined && input.numbering !== base.numbering && tickets)
    return warn("Ticket numbers changed. Check the tickets again before starting.");
  if (!input.review) return linked && !link && !tickets ? warn("Invalid ticket link. Enter a ticket to continue.") : result;
  if (input.source && !prior?.input) return warn("This result is no longer available.");
  if (input.hold && !binding && !input.choice && !input.investigate)
    return warn("The ticket or hold changed. Review the new selection.");
  if (!names.length || names.length > 25 || (linked && names[0] === ""))
    return warn("Enter up to 25 valid ticket numbers or keys from configured projects.");
  if (holding && (input.hold !== binding || (holding.holdReason && !answer.trim()))) return result;
  const items = [], excluded = [];
  let first;
  for (const ticket of names) {
    const action = input.investigate ? "investigate" : input.choice;
    const chosen = prior?.input ? captured(prior.input) : { model: preset, provider, limits: selection };
    const parameters = composeParameters.parse({
      ticket, ...chosen, origin: input.origin, epic: input.epic, afterPlanId: input.afterPlanId, plan: input.plan, limits: input.plan || action === "investigate" ? limits.join(",") : chosen.limits,
      choice: action, source: input.source, answer: holding ? answer : undefined,
    });
    const offer = composeItem(context, parameters);
    if (!offer || pending.has(offer.action.subjectId) || (names.length > 1 && target(context, ticket).hold)) {
      const denied = input.origin && originRows(context, input.origin).find(t => t.key === ticket)?.unavailable;
      const reason = pending.has(ticket || "next") ? "pending" : denied ?? target(context, ticket).hold?.reason ?? "active or unavailable";
      excluded.push(`${ticket || "Next eligible"} excluded · ${reason.slice(0, 64)}`);
      continue;
    }
    first ??= offer;
    const { subjectId, revision } = offer.action;
    items.push({ subjectId, revision, parameters });
  }
  if (!first) return warn(excluded.join("\n"));
  const bypass = first.dispatch.overrideLimits;
  const message = [
    `${items.map(item => item.parameters.epic ? first!.action.title : item.parameters.ticket || "Next eligible ticket").join(", ")} · ${first.name}`,
    first.action.consequence,
    bypass.length === limits.length ? "Override all limits, including label limits and providers set to Off."
      : OVERRIDES.map(([id, text]) => bypass.includes(id)
        ? `Override ${text.toLowerCase()}${id === "providers" ? ", including providers set to Off" : ""}`
        : `${text} still apply`).join("\n"),
    ...excluded,
  ].filter(Boolean).join("\n");
  return { ...result, decision: { title: items.length === 1 ? first.action.title : `Start ${items.length} tickets?`,
    message, confirm: first.dispatch.reconcile ? "Investigate" : bypass.length ? "Override and start" : "Start", items } };
}
