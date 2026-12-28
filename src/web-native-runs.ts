import { z } from "zod";
import { DIFFICULTIES, isOpen, providerName, providerOf, STOPS, stopOf, waitingReason } from "../web/lib/format.js";
import { eventActions, nativeJobs } from "./web-native-offers.ts";

type Job = z.infer<typeof nativeJobs>["jobs"][number];
export function historyRows(value: unknown) {
  return Array.isArray(value) ? value.flatMap(row => {
    const job = nativeJobs.shape.jobs.element.safeParse(row);
    return job.success ? [job.data] : [];
  }) : [];
}

// The same inclusive cursor as GET /api/history. Scope this index to one
// server, not the module. Only live status can authorize a stop.
export function nativeHistory(read?: (after?: number) => unknown) {
  const rows = new Map<string, Job>();
  let after = 0;
  return () => {
    const delta = z.object({ jobs: z.array(z.unknown()), cursor: z.iso.datetime({ offset: true }) }).safeParse(read?.(after));
    if (!delta.success) return historyRows(read?.());
    for (const job of historyRows(delta.data.jobs)) rows.set(job.id, job);
    after = Date.parse(delta.data.cursor);
    return [...rows.values()];
  };
}

const string = z.string().nullish();
const counts = z.object({ runs: z.number(), failures: z.number() });
const activity = z.object({
  ci: z.array(counts.extend({ check: z.string() })).catch([]),
  localTests: counts.optional(), humanRequests: z.number().optional(),
  reviews: z.array(z.object({ reviewer: z.string(), rounds: z.number(), completed: z.number(),
    timedOut: z.number(), rateLimited: z.number() })).catch([]),
});
const timing = z.object({
  rows: z.array(z.object({ label: z.string(), duration: z.string(), share: z.string() })).catch([]),
  errors: z.array(z.string()).catch([]), activity: activity.nullish().catch(null),
});
const report = z.object({
  job: nativeJobs.shape.jobs.element, resolvedInputId: string,
  events: z.array(z.object({ kind: string, text: z.string(), time: string })).catch([]),
  report: z.object({ status: string, reason: string }).nullish().catch(null),
  timing: timing.nullish().catch(null),
});

export function inspectRun(id: string, live: Job | undefined, read?: (id: string) => unknown) {
  const sections: object[] = [];
  let detail: z.infer<typeof report> | undefined;
  try {
    const result = report.safeParse(read?.(id)).data;
    if (result?.job.id === id) detail = result;
  } catch { /* Keep the live job visible if the report file cannot be read. */ }
  const job = live ?? detail?.job;
  if (!job) return;
  const resolved = detail?.resolvedInputId && detail.resolvedInputId === job.thread?.pendingId;
  const info: object[] = [];
  const fact = (text: string, value?: string | number | null) => {
    if (value != null && value !== "") info.push({ id: "fact-" + info.length, text, detail: String(value) });
  };
  fact("Stage", STOPS[stopOf(job.state) - 1]);
  if (!resolved || !job.reason?.endsWith("is awaiting human input")) {
    fact(job.state === "waiting" ? "Waiting for" : "Scheduler note",
      [...new Set([job.state === "waiting" && waitingReason(job), job.reason].filter(Boolean))].join(" · "));
  }
  fact("Provider", providerName(providerOf(job)));
  fact("Model", job.modelSelection?.model ?? "Forge");
  fact("Why this model", job.modelReason);
  fact("Difficulty", DIFFICULTIES.find(([id]) => id === job.difficulty)?.[1] ?? job.difficulty);
  for (const [text, metadata] of [["Started", job.createdAt], ["Last activity", job.lastExecutionAt],
    ["Your last reply", job.lastPersonalActivity], ["Finished", job.completedAt ?? job.dismissedAt]]) {
    if (metadata) info.push({ id: "fact-" + info.length, kind: "timeline", text, metadata });
  }
  fact("Branch", job.thread?.branch);
  fact("Worktree", job.thread?.worktreePath);
  fact("Session", [job.thread?.title, job.thread?.status, ...job.thread?.background ?? []].filter(Boolean).join(" · "));
  if (detail?.report) fact(detail.report.status ?? "Report", detail.report.reason);
  if (!detail) info.push({ id: "missing", kind: "notice", tone: "attention", text: "Run report unavailable." });
  sections.push({ id: "progress", heading: { text: isOpen(job) ? "Current run" : "Run" }, rows: info });
  const time = detail?.timing;
  if (time) {
    const rows: object[] = [];
    function add(text: string, detail: string) { rows.push({ id: "time-" + rows.length, text, detail }); }
    for (const row of time.rows) add(row.label, row.duration + " · " + row.share);
    const a = time.activity;
    if (a?.localTests) add("Local tests", a.localTests.runs + " runs · " + a.localTests.failures + " failed");
    for (const check of a?.ci ?? []) add("CI · " + check.check, check.runs + " runs · " + check.failures + " failed");
    for (const review of a?.reviews ?? []) add("Review · " + review.reviewer,
      [review.rounds + " rounds", review.completed + " completed", review.timedOut + " timed out", review.rateLimited + " rate limited"].join(" · "));
    if (a?.humanRequests != null) add("Human requests", String(a.humanRequests));
    for (const error of time.errors) add("Partial timing", error);
    sections.push({ id: "timing", heading: { text: "Time" }, rows });
  }
  const events = detail?.events.toReversed() ?? [];
  for (let i = 0; i < events.length; i += 100) sections.push({
    id: "events-" + i, heading: { text: "Timeline" },
    rows: events.slice(i, i + 100).map((event, n) => ({ id: "event-" + (i + n), kind: "timeline",
      text: event.text, detail: event.kind, metadata: event.time, ...eventActions(job.id) })),
  });
  return { job, sections };
}
