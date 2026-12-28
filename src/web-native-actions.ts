import { createHash, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { boundedTicketKeyPattern, isOpen, openTickets, queueTickets, STATES } from "../web/lib/format.js";
import { equalSecret } from "./oidc.ts";
import type { WebStreamOptions } from "./web-stream.ts";

export const previewEnabled = (route: string) => process.env.FORGE_NATIVE_PREVIEW?.split(",").includes(route);
export const subjectId = z.string().regex(/^[\w-]{1,128}$/);
const jobSchema = z.object({
  id: subjectId, label: z.string().min(1).max(1024), title: z.string().max(4096).nullish().transform(value => value ?? undefined),
  state: z.enum(STATES), createdAt: z.iso.datetime({ offset: true }), historyOnly: z.boolean().optional(),
  // Binding and admission only. These fields never appear in a descriptor.
  threadId: z.string().nullish(), taskId: z.string().nullish(), ticketKey: z.string().nullish(),
  thread: z.object({ pendingId: z.string().nullish() }).nullish(),
});
export const nativeJobs = z.object({ jobs: z.array(jobSchema).refine(rows => new Set(rows.map(row => row.id)).size === rows.length) });
const modelId = z.string().regex(/^[a-z][a-z0-9-]{0,127}$/);
const ticket = z.object({
  id: z.string(), key: z.string().regex(boundedTicketKeyPattern), projectId: z.string().min(1),
  title: z.string().max(4096), automationReady: z.boolean(), holdReason: z.string().nullish(), after: z.array(z.string()),
});
const queue = z.object({ tickets: z.array(ticket) });
const startState = z.object({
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

const confirmation = z.strictObject({ token: z.string().length(43), expiresAt: z.iso.datetime() });
const envelope = z.strictObject({
  subjectId, revision: z.string().regex(/^[a-f0-9]{64}$/),
  confirmation: confirmation.optional(),
});
const submission = z.discriminatedUnion("intent", [
  envelope.extend({ route: z.literal("/start"), intent: z.literal("startRun"), parameters: z.strictObject({ model: modelId }) }),
  envelope.extend({ route: z.enum(["/runs", "/runs/:id"]), intent: z.literal("stopJob"), parameters: z.strictObject({}) }),
]);

// No pending-action store. A restart invalidates outstanding prompts but
// leaves accepted operations recoverable by their original request IDs.
export function createNativeActions(readState: WebStreamOptions["readState"], now: () => number) {
  const key = randomBytes(32);
  return (body: unknown, id: string, operator: string) => {
    const request = submission.parse(body);
    const { route, subjectId, confirmation } = request;
    const status = readState().status;
    const jobs = nativeJobs.safeParse(status).data?.jobs;
    const start = jobs && request.intent === "startRun" ? startOffer(status, jobs, subjectId) : undefined;
    const job = request.intent === "stopJob" ? jobs?.find(job => job.id === subjectId) : undefined;
    const action = job ? stopOffer(job) : start?.action;
    const conflict = (reason: string, message: string) => ({ status: 409, data: { reason, message, recovery: "refresh" } } as const);
    if (!previewEnabled(route) || !action?.available)
      return conflict("action-unavailable", action?.denial ?? "Action unavailable. Refresh the screen.");
    if (action.revision !== request.revision)
      return conflict("action-changed", "The action changed. Refresh and review it again.");
    const model = request.parameters.model;
    const choice = start?.action.parameters[0].options.find(option => option.value === model);
    if (start && !choice) return { status: 400, data: { reason: "invalid-model", message: "Select a listed model." } } as const;

    const expiresAt = confirmation?.expiresAt ?? new Date(now() + 120_000).toISOString();
    const token = createHmac("sha256", key).update(JSON.stringify([operator, id, route, action.revision, request.parameters, expiresAt])).digest("base64url");
    if (!confirmation) return { status: 200, data: {
      title: action.title, consequence: action.consequence, choice: choice?.text, confirmation: { token, expiresAt },
    } } as const;
    if (!equalSecret(token, confirmation.token)) return conflict("confirmation-invalid", "Review this action again.");
    if (Date.parse(expiresAt) <= now()) return conflict("confirmation-expired", "The confirmation expired. Review this action again.");
    return start
      ? { dispatch: { ticket: start.target.key, ticketKeyRevision: start.ticketKeyRevision, model, overrideLimits: false } }
      : { stop: { type: "job-stop" as const, jobId: subjectId } };
  };
}
