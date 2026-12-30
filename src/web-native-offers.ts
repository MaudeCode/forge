import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { z } from "zod";
import { boundedTicketKeyPattern, githubRepoPattern, isOpen, openTickets, queueTickets, STATES } from "../web/lib/format.js";

// Carry the installed presentation version across asynchronous reads and
// confirmations without changing the preview list for concurrent legacy sessions.
export const nativeDefault = true;
const standalone = new AsyncLocalStorage<boolean>();
export function withDashboardVersion<T>(version: string | string[] | undefined, serve: () => T) {
  return standalone.run(version === "1", serve);
}

export function previewEnabled(route: string) {
  if (process.env.FORGE_NATIVE_ROLLBACK === "1") return false;
  const preview = process.env.FORGE_NATIVE_PREVIEW;
  if (preview !== undefined) return preview.split(",").includes(route);
  return standalone.getStore() === true && nativeDefault;
}

export const subjectId = z.string().regex(/^[\w-]{1,128}$/);
const jobSchema = z.object({
  id: subjectId, label: z.string().min(1).max(1024), title: z.string().max(4096).nullish().transform(value => value ?? undefined),
  state: z.enum(STATES), createdAt: z.iso.datetime({ offset: true }), historyOnly: z.boolean().optional(),
  projectId: z.string().nullish().transform(value => value ?? undefined),
  difficulty: z.string().nullish().transform(value => value ?? undefined),
  priority: z.string().nullish().transform(value => value ?? undefined),
  providerDriver: z.string().nullish().transform(value => value ?? undefined),
  modelSelection: z.object({ model: z.string().nullish(), instanceId: z.string().nullish() }).nullish(),
  labels: z.array(z.string()).nullish().transform(value => value ?? undefined),
  prUrls: z.array(z.string()).nullish(),
  reason: z.string().nullish(), modelReason: z.string().nullish(), completedAt: z.string().nullish(), dismissedAt: z.string().nullish(),
  lastExecutionAt: z.string().nullish(), lastPersonalActivity: z.string().nullish(),
  // Never project private thread IDs, pending IDs or session payloads as run links.
  threadId: z.string().nullish(), taskId: z.string().nullish(), ticketKey: z.string().nullish(),
  thread: z.object({ pendingId: z.string().nullish(), pending: z.string().nullish(), branch: z.string().nullish(),
    worktreePath: z.string().nullish(), title: z.string().nullish(), status: z.string().nullish(), background: z.array(z.string()).nullish() }).nullish(),
});
export const nativeJobs = z.object({ jobs: z.array(jobSchema).refine(rows => new Set(rows.map(row => row.id)).size === rows.length) });
export const modelId = z.string().regex(/^[a-z][a-z0-9-]{0,127}$/);
export const ticket = z.object({
  id: z.string(), key: z.string().regex(boundedTicketKeyPattern), projectId: z.string().min(1),
  title: z.string().max(4096), automationReady: z.boolean(), holdReason: z.string().nullish(), after: z.array(z.string()),
});
const queue = z.object({ tickets: z.array(ticket) });
export const startState = z.object({
  upNext: queue.extend({ manual: queue.optional() }),
  ticketKeyRevision: z.string().min(1).nullish(),
  models: z.array(z.object({ id: modelId, name: z.string().min(1).max(256) }).passthrough()).min(1).max(256),
  plans: z.array(z.object({ state: z.string(), target: ticket.pick({ id: true, key: true }).optional() })).optional(),
});

// Only action revisions need a private binding in addition to the visible content.
export function versioned<const T extends object>(document: T, binding?: unknown) {
  const content = binding === undefined ? document : [document, binding];
  return { ...document, revision: createHash("sha256").update(JSON.stringify(content)).digest("hex") };
}

// A revision covers the rendered offer and its binding, including changes
// behind an unchanged ticket key, model preset name or run label.
function offer<const T extends object>(fields: T, denial: string | undefined, binding: unknown) {
  return versioned({ ...fields, verb: "submit", available: !denial, denial, confirmation: "required", result: { kind: "operation" } }, binding);
}

export const releases = z.array(z.object({
  repo: z.string().regex(githubRepoPattern), reviewed: z.string(), latest: z.string().nullish(),
  reviewId: z.uuid().optional(), pending: z.boolean(), reviewing: z.boolean(), checkedAt: z.string().nullish(),
  checkError: z.string().nullish(),
}));

export function reviewOffer(row: z.infer<typeof releases>[number]) {
  if (!row.pending || row.reviewing || !row.reviewId || !row.latest) return;
  return offer({
    intent: "reviewRelease", subjectId: row.reviewId, target: row.repo, text: "Review now", symbol: "play",
    title: "Review " + row.latest + "?",
    consequence: `Review ${row.repo} from ${row.reviewed} to ${row.latest} once, even while paused. This overrides the usual automatic limits.`,
    parameters: [],
  }, undefined, row.reviewId);
}

export function stopOffer(job: z.infer<typeof jobSchema>) {
  const denial = !isOpen(job) ? "This run is no longer active." : !job.threadId || job.id.length > 64 ? "Run unavailable." : undefined;
  return offer({
    intent: "stopJob", subjectId: job.id, text: "Stop run", symbol: "stop", parameters: [],
    title: `Stop ${job.label}?`, consequence: "The run ends. The worktree and any open PR stay as they are.",
  }, denial, job);
}

export function startOffer(status: unknown, jobs: z.infer<typeof jobSchema>[], subjectId: string) {
  const parsed = startState.safeParse(status);
  if (!parsed.success) return;
  const { upNext, models, plans, ticketKeyRevision } = parsed.data;
  const rows = queueTickets(upNext);
  const target = rows.find(row => row.id === subjectId);
  if (!target || rows.some(row => row !== target && (row.id === target.id || row.key === target.key))) return;
  const denial = !target.automationReady || target.holdReason ? "This ticket is on hold."
    : target.after.length ? "This ticket is blocked."
    : openTickets(jobs, plans)(target) ? "This ticket already has an open run or active chain." : undefined;
  const options = [{ value: "auto", text: "Auto" }, ...models.map(model => ({ value: model.id, text: model.name }))];
  if (new Set(options.map(option => option.value)).size !== options.length) return;
  const action = offer({
    intent: "startRun", subjectId, text: "Start run", symbol: "play", title: `Start ${target.key}?`,
    consequence: "Forge starts this ticket with all limits in effect.",
    parameters: [{ id: "model", control: "picker", text: "Model", required: true, value: "auto", options }],
  }, denial, [target, models, ticketKeyRevision]);
  return { action, target, ticketKeyRevision: ticketKeyRevision ?? undefined };
}

// The screen grammar bounds every array, including nested arrays, at 100.
// Native strings have a 4096 UTF-16 unit limit. Keep supplementary
// characters intact across ticket, Epic and comment continuations.
export const textChunks = (body?: string | null) => body?.match(/[\s\S]{1,2048}/gu) ?? [];

export function groups<T>(items: T[]) {
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += 100) pages.push(items.slice(i, i + 100));
  return pages;
}

export function filterFields(params: URLSearchParams) {
  const fields: object[] = [];
  let paged = false, tooLarge = false;
  function field(key: string, label: string, values: readonly (readonly string[])[], fallback?: string) {
    const choices = new Map(values.map(([id, title]) => [id, title]));
    const requested = [...new Set(params.getAll(key).filter(Boolean))];
    const selected = fallback ? [choices.has(requested[0]) ? requested[0] : fallback] : requested;
    for (const id of selected) if (!choices.has(id)) choices.set(id, id + " (missing)");
    const [options = [], ...optionPages] = groups([...choices].map(([id, title]) => ({ id, title })));
    const [initial = [], ...selectedPages] = groups(selected);
    paged ||= optionPages.length > 0 || selectedPages.length > 0;
    tooLarge ||= optionPages.length > 100 || selectedPages.length > 100;
    fields.push({ key, label, multiple: !fallback, selected: initial, reset: fallback ? [fallback] : [], options,
      ...(optionPages.length && { optionPages }), ...(selectedPages.length && { selectedPages }) });
    return selected;
  }
  return { field, fields, get paged() { return paged; }, get tooLarge() { return tooLarge; } };
}

// Swipe exposes the same reviewed command as the menu. Never synthesize a
// second payload or let a gesture bypass a disabled choice or confirmation.
export function command(intent: string, text: string, symbol: string, values?: Record<string, string>) {
  const swipe = intent === "review" && !values?.plan || intent === "thread" ||
    intent === "editPlan" && values?.field === "provider" ||
    intent === "queueChange" && ["cancel", "remove"].includes(values?.action ?? "") ||
    intent === "operate" && values?.action === "report" && (values.route === "/sources" || values.route === "/queue");
  return { intent, text, symbol, values, target: values?.action ?? values?.field, swipe: swipe || undefined };
}
export function eventActions(id?: string) {
  return {
    link: id ? { route: "/runs/:id", presentation: "native", input: { id } } : undefined,
    menu: [...id ? [command("open", "Open run", "arrow.right")] : [], command("copyText", "Copy entry", "doc.on.doc")],
  };
}
export const copyKey = command("copyKey", "Copy ticket key", "doc.on.doc");
export const fold = { ...command("collapse", "Collapse", "chevron.up"), alternate: { text: "Expand", symbol: "chevron.down" } };
export const section = (id: string, text: string, rows: object[], count = rows.length) =>
  ({ id, heading: { text: text + " · " + count, menu: [fold] }, rows });
export const ticketLink = (ticket: string) => ({ route: "/ticket", presentation: "legacy", input: { id: ticket } });
export function pagedSection<T extends { rows: object[] }>(section: T) {
  const [rows = [], ...rowPages] = groups(section.rows);
  return { ...section, rows, ...rowPages.length && { rowPages } };
}
