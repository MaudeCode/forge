import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { equalSecret } from "./oidc.ts";
import type { WebStreamOptions } from "./web-stream.ts";
import { modelId, nativeJobs, previewEnabled, releases, reviewOffer, startOffer, stopOffer, subjectId } from "./web-native-offers.ts";
import { composeItem, composeParameters, startContext } from "./web-native-start.ts";

const confirmation = z.strictObject({ token: z.string().length(43), expiresAt: z.iso.datetime() });
const envelope = z.strictObject({
  subjectId, revision: z.string().regex(/^[a-f0-9]{64}$/),
  confirmation: confirmation.optional(),
});
const submission = z.discriminatedUnion("intent", [
  envelope.extend({ route: z.literal("/settings"), intent: z.literal("reviewRelease"), parameters: z.strictObject({}) }),
  envelope.extend({ route: z.enum(["/start", "/start/new", "/queue"]), intent: z.literal("compose"), parameters: composeParameters }),
  envelope.extend({ route: z.literal("/start"), intent: z.literal("startRun"), parameters: z.strictObject({ model: modelId }) }),
  envelope.extend({ route: z.enum(["/", "/runs", "/runs/:id", "/ticket"]), intent: z.literal("stopJob"), parameters: z.strictObject({}) }),
]);

// No pending-action store. A restart invalidates outstanding prompts but
// leaves accepted operations recoverable by their original request IDs.
export function createNativeActions(readState: WebStreamOptions["readState"], now: () => number, dataDir: string) {
  const key = randomBytes(32);
  return (body: unknown, id: string, operator: string) => {
    const request = submission.parse(body);
    const { route, subjectId, confirmation } = request;
    const state = readState(), { status } = state;
    const jobs = nativeJobs.safeParse(status).data?.jobs;
    const start = jobs && request.intent === "startRun" ? startOffer(status, jobs, subjectId) : undefined;
    const job = request.intent === "stopJob" ? jobs?.find(job => job.id === subjectId) : undefined;
    const context = request.intent === "compose" && startContext(state, dataDir);
    const composed = context && request.intent === "compose" ? composeItem(context, request.parameters) : undefined;
    if (request.intent === "compose" && request.route !== "/queue" && (request.parameters.plan || request.parameters.epic || request.parameters.origin))
      return { status: 400, data: { message: "Review this ticket in Queue." } } as const;
    const release = request.intent === "reviewRelease"
      ? z.object({ upstreams: releases }).safeParse(status).data?.upstreams.find(row => row.reviewId === subjectId) : undefined;
    const action = release ? reviewOffer(release) : job ? stopOffer(job) : start?.action ?? composed?.action;
    const conflict = (reason: string, message: string) => ({ status: 409, data: { reason, message, recovery: "refresh" } } as const);
    if (!previewEnabled(route) || !action?.available || action.subjectId !== subjectId)
      return conflict("action-unavailable", action?.denial ?? "Action unavailable. Refresh the screen.");
    if (action.revision !== request.revision)
      return conflict("action-changed", "The action changed. Refresh and review it again.");
    const model = request.intent === "startRun" ? request.parameters.model : undefined;
    const choice = start?.action.parameters[0].options.find(option => option.value === model);
    if (start && !choice) return { status: 400, data: { reason: "invalid-model", message: "Select a listed model." } } as const;

    const expiresAt = confirmation?.expiresAt ?? new Date(now() + 120_000).toISOString();
    const token = createHmac("sha256", key).update(JSON.stringify([operator, id, route, action.revision, request.parameters, expiresAt])).digest("base64url");
    if (!confirmation) return { status: 200, data: {
      title: action.title, consequence: action.consequence, choice: choice?.text, confirmation: { token, expiresAt },
    } } as const;
    if (!equalSecret(token, confirmation.token)) return conflict("confirmation-invalid", "Review this action again.");
    if (Date.parse(expiresAt) <= now()) return conflict("confirmation-expired", "The confirmation expired. Review this action again.");
    if (release) return { dispatch: { upstream: release.repo, reviewId: subjectId, model: "auto", overrideLimits: true } };
    if (composed) return { dispatch: composed.dispatch };
    return start
      ? { dispatch: { ticket: start.target.key, ticketKeyRevision: start.ticketKeyRevision, model, overrideLimits: false } }
      : { stop: { type: "job-stop" as const, jobId: subjectId } };
  };
}
