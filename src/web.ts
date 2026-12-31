import { boundedTicketKeyPattern, cleanupOperationState, githubRepoPattern, ticketKey } from '../web/lib/format.js';
import { holdAnswerSchema } from "./hold-answer.ts";
import { readOperation, saveOperation, savedOperations, type Operation } from './operations.ts';
import { cleanupRequestSchema } from './cleanup.ts';
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { buildDispatchCommand, callControl, type ControlCommand } from "./control.ts";
import { overrideLimitsSchema, dispatchProviderSchema } from "./config.ts";
import { body, createWebAuth, json, type WebAuthOptions } from "./web-auth.ts";
import { nativeHistory } from "./web-native-runs.ts";
import { dashboardChange } from "./web-native-dashboard.ts";
import { queueChange } from "./web-native-queue.ts";
import { startContext } from "./web-native-start.ts";
import { settingsDraft } from "./web-native-settings.ts";
import { mobileData } from "./web-mobile.ts";
import { nativeScreen, screenRequest } from "./web-native.ts";
import { withDashboardVersion } from "./web-native-offers.ts";
import { createNativeActions } from "./web-native-actions.ts";
import { createStaticHandler, sendTagged } from "./web-static.ts";
import type { createProjectIcons } from "./project-icons.ts";
import { createWebStream, ON_DEMAND, sectionSet, shown, type WebStreamOptions } from "./web-stream.ts";
import { spawn } from "node:child_process";
import { z } from "zod";
import type { Store } from "./store.ts";
import { closeReasons } from "./tracker.ts";

export { webConfigSchema, webSettings } from "./web-auth.ts";

type Result = NonNullable<Operation["result"]>;
const epicId = z.string().regex(/^\w[\w-]{0,63}$/);
const epicPinSchema = z.union([
  z.strictObject({ id: epicId, pinned: z.boolean() }),
  z.strictObject({ import: z.array(epicId).max(1000) }),
]);
const dispatchSchema = z
  .object({
    ticket: z
      .string()
      .trim()
      .refine((value) => !value || ticketKey(value), "Enter a ticket key such as APP-123")
      .default(""),
    model: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .default("auto"),
    overrideLimits: overrideLimitsSchema.default(true),
    provider: dispatchProviderSchema.optional(),
    chain: z.enum(["first", "all"]).optional(),
    // The owner's answer to this ticket's hold, with the hold the dialog showed.
    answer: holdAnswerSchema.required({ holdReason: true, automationReady: true }).optional(),
    ticketKeyRevision: z.string().min(1).optional(),
    reviewId: z.uuid().optional(),
    upstream: z.string().trim().regex(githubRepoPattern).transform(repo => repo.toLowerCase()).optional(),
    epic: epicId.optional(),
    afterPlanId: epicId.optional(),
    // Set by POST /api/tickets/:key/reconcile, which names the ticket in its address.
    reconcile: z.literal(true).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    try { webDispatch(input); } catch (error) { context.addIssue({ code: "custom", message: (error as Error).message }); }
  });
type DispatchRequest = Omit<z.input<typeof dispatchSchema>, "ticket"> & { ticket: string };
// The scheduler's command for a dispatch request; it refuses options that do not go together.
function webDispatch({ ticket, reconcile, ticketKeyRevision: _, ...input }: DispatchRequest, requestId?: string) {
  const key = ticket.toUpperCase();
  return buildDispatchCommand({ ...input, requestId, ...reconcile ? { reconcile: key } : { ticket: key || undefined } });
}
const requestId = z.string().uuid();
// Toggle endpoints and the CLI commands for [off, on].
const toggles: Record<string, [string, string]> = {
  "/api/enabled": ["pause", "resume"],
  "/api/queue/enabled": ["queue-pause", "queue-resume"],
  "/api/upstream/enabled": ["upstream-pause", "upstream-resume"],
  "/api/repair/enabled": ["repair-pause", "repair-resume"],
  "/api/triage/enabled": ["triage-pause", "triage-resume"],
};

export function runFactory(args: string[], input?: unknown): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./main.ts", import.meta.url)), ...args],
      {
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let output = "",
      size = 0,
      exceeded = false;
    const append = (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4_000_000) {
        exceeded = true;
        child.kill();
      } else output += chunk.toString();
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      child.kill();
    }, 180_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (exceeded)
        return reject(
          new Error(
            "Forge response exceeded the size limit; check its status before retrying",
          ),
        );
      let data: any;
      try {
        data = JSON.parse(output);
      } catch {
        for (const line of output.trim().split("\n").toReversed()) {
          try {
            data = JSON.parse(line);
            break;
          } catch {}
        }
      }
      resolve({
        code: code ?? 1,
        data: data ?? {
          message:
            output.trim().slice(-1200) ||
            "Forge command ended without a response. Check status before retrying.",
        },
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

// Only commands the web server can issue. A catalog uses health for compatibility with older schedulers.
type WebCommand =
  | Extract<ControlCommand, { type: "dispatch" | "job-stop" | "session-dismiss" | "ticket" | "epic" | "triage-run" | "triage-report"
      | "plan-cancel" | "plan-dismiss" | "plan-order" | "plan-move" | "plan-override" | "plan-provider" | "cleanup" | "cleanup-cancel" }>
  | Required<Extract<ControlCommand, { type: "health" }>>;

type OfflineOwner = (command: Extract<WebCommand, { type: "dispatch" | "plan-override" | "plan-provider" }>) => Promise<Result>;

export async function runWebControl(dataDir: string, command: WebCommand, run = runFactory, offlineOwner?: OfflineOwner): Promise<Result> {
  const reply = await callControl(dataDir, command);
  // A legacy scheduler answers a catalog request with plain health. All other replies, including
  // failures and uncertain outcomes, are final. Only build CLI arguments for the fallback.
  if (reply && !(command.type === "health" && (reply.data as { ok?: boolean })?.ok)) return reply;
  // The web process cannot supply a signed-in owner's working directory to the CLI.
  if (offlineOwner && (command.type === "dispatch" || command.type === "plan-override" || command.type === "plan-provider"))
    return offlineOwner(command);
  const { type } = command;
  switch (type) {
    case "health": return run([command.catalog]);
    case "dispatch": return run([type, "-"], command.options);
    case "job-stop": return run([type, command.jobId]);
    case "session-dismiss": return run([type, command.taskId]);
    case "epic": return run([type, command.id]);
    case "ticket": return run([type, command.key]);
    case "triage-run": return run(command.ticketId ? [type, command.ticketId] : [type]);
    case "triage-report": {
      const { action, ticketId, confirmation, reason, override } = command;
      const args = [`triage-${action}`, ticketId];
      if (confirmation) args.push("--confirm-duplicate", confirmation.targetId, String(confirmation.version));
      else if (reason) args.push("--reason", reason);
      else if (override) args.push("--override-limits");
      return run(args);
    }
    case "plan-cancel": return run([type, command.planId]);
    case "plan-dismiss": return run([type, command.planId, command.taskId]);
    // Older schedulers and the CLI cannot compare the observed order. Never downgrade a move.
    case "plan-move": return { code: 1, data: { message: "Refresh the queue when the scheduler is connected." } };
    case "plan-order": return run([type, ...command.planIds]);
    case "plan-override": return run([type, command.planId, "-"], { overrideLimits: command.overrideLimits });
    case "plan-provider": {
      const { type, planId, ...selection } = command;
      return run([type, planId, "-"], selection);
    }
    case "cleanup": return run(command.operator ? [type, command.operator] : [type], command.input);
    case "cleanup-cancel": return run([type, command.inspectionId]);
  }
}

export function createFactoryWeb(options: WebAuthOptions & WebStreamOptions & {
  epicPins?: Pick<Store, "pinnedEpics" | "setEpicPin" | "importEpicPins">;
  ticketKeyRevision?: () => string | null | undefined;
  // `after` is a cursor in milliseconds: only jobs changed later, with the newest change they cover.
  history?: (after?: number, taskId?: string) => unknown;
  cleanupInventory?: (input: Extract<import("./cleanup.ts").CleanupRequest, { type: "inventory" }>) => unknown;
  report?: (id: string) => unknown;
  threadLink?: (id: string) => Promise<string>;
  projectIcon?: ReturnType<typeof createProjectIcons>;
  // CLI-only actions and the fallback when no scheduler can take a command.
  run?: typeof runFactory;
  offlineOwner?: OfflineOwner;
  assetDir?: string;
}) {
  const { dataDir, run = runFactory, now = Date.now } = options;
  const control = (command: WebCommand) => runWebControl(dataDir, command, run, options.offlineOwner);
  const catalog = async (catalog: "sources" | "model-catalog") => {
    const result = await control({ type: "health", catalog });
    return result.code ? undefined : result.data;
  };
  const auth = createWebAuth(options);
  const { epicPins } = options;
  const readState = () => {
    const state = options.readState();
    return epicPins ? { ...state, status: { ...state.status, pinnedEpics: epicPins.pinnedEpics() } } : state;
  };
  const archive = nativeHistory(options.history);
  const cleanupRead = async (input: import("./web-native-storage.ts").StorageRequest) =>
    input.type === "inventory" && options.cleanupInventory
      ? { code: 0, data: options.cleanupInventory(input) }
      : control({ type: "cleanup", input });
  const nativeAction = createNativeActions(readState, now, dataDir);
  const stream = createWebStream({ ...options, readState, signedIn: auth.signedIn });
  const serveStatic = createStaticHandler(options.assetDir);
  for (const saved of savedOperations(dataDir, true)) {
    if (saved.state === "running" && !saved.command)
      saveOperation(dataDir, {
        ...saved,
        state: "uncertain",
        result: {
          code: 1,
          data: {
            message:
              "Web server restarted during an operation. Inspect its result before submitting another request.",
          },
        },
      });
  }
  let settingsBusy = false;
  const server = createServer((req, res) => withDashboardVersion(req.headers["x-forge-dashboard"], async () => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      const address = await auth.authorize(req, res);
      if (!address) return;
      const path = address.pathname;
      if (path.startsWith("/api/")) {
        const query = address.searchParams;
        const apply = async (command: WebCommand) => {
          const result = await control(command);
          return json(res, result.code ? 409 : 200, result.data);
        };
        let toggle: { path: string; enabled: boolean } | undefined;
        if (path === "/api/native/operate" && req.method === "POST") {
          const payload = await body(req);
          if (!await auth.requireSession(req, res)) return;
          const ctx = startContext(readState(), dataDir);
          const change = ctx && dashboardChange(ctx, payload);
          if (!change) return json(res, 409, { message: "Changed since review. Refresh and try again." });
          if (change.type !== "switch") return await apply(change);
          toggle = change;
        }
        let pin: { id: string; pinned: boolean } | undefined;
        if (path === "/api/native/queue" && req.method === "POST") {
          const payload = await body(req);
          if (!await auth.requireSession(req, res)) return;
          const ctx = startContext(readState(), dataDir);
          const change = ctx && queueChange(ctx, payload);
          if (!change) return json(res, 409, { message: "Queue changed. Refresh and review it again." });
          if (change.type === "epic-pin") pin = { id: change.id, pinned: change.pinned };
          else if (change.type === "queue-switch") toggle = { path: "/api/queue/enabled", enabled: change.enabled };
          else return await apply(change);
        }
        if (path === "/api/native/screen" && req.method === "POST") {
          const projection = await nativeScreen(await body(req), readState, dataDir, {
            catalog,
            storage: async input => {
              if (res.destroyed) throw new Error("Inspection cancelled");
              const result = await cleanupRead(input);
              if (result.code) throw new Error("Cleanup read unavailable");
              return result.data;
            },
            epic: async id => {
              const result = await control({ type: "epic", id });
              return result.code ? undefined : result.data;
            },
            ticket: key => control({ type: "ticket", key }), history: options.history, archive, report: options.report,
          });
          return json(res, 200, req.headers["x-forge-data"] === "1" ? mobileData(projection) : projection);
        }
        if (path === "/api/state" && req.method === "GET") {
          const state = readState(), fields = query.has("fields") && sectionSet(query.get("fields")), held = query.has("with") && sectionSet(query.get("with"));
          if (fields === undefined || held === undefined) return json(res, 400, { message: `Sections are ${ON_DEMAND.join(", ")}` });
          if (fields) return json(res, 200, { status: Object.fromEntries([...fields].map(name => [name, (state.status as Record<string, unknown> | undefined)?.[name] ?? null])), now: state.now });
          return json(res, 200, held ? shown(state, held) : state);
        }
        if (path === "/api/events" && req.method === "GET") {
          const held = sectionSet(query.get("with"));
          if (!held) return json(res, 400, { message: `Sections are ${ON_DEMAND.join(", ")}` });
          return stream.subscribe(req, res, held, query.get("sessionMeta") === "1");
        }
        if (path === "/api/history" && req.method === "GET") {
          const after = query.get("after"), task = query.get("taskId");
          if (task !== null && (after !== null || !task.trim() || task.length > 256 || query.getAll("taskId").length !== 1))
            return json(res, 400, { message: "Use one task ID or a history cursor." });
          if (after === null) return json(res, 200, options.history?.(undefined, task ?? undefined) ?? []);
          const cursor = z.iso.datetime({ offset: true }).safeParse(after);
          if (!cursor.success) return json(res, 400, { message: "after must be an ISO time" });
          return json(res, 200, options.history?.(Date.parse(cursor.data)) ?? { jobs: [], cursor: after });
        }
        const thread = path.match(/^\/api\/threads\/([^/]{1,2048})\/open$/);
        if (thread && req.method === "GET" && options.threadLink) {
          const href = await options.threadLink(decodeURIComponent(thread[1]));
          res.writeHead(302, { Location: href, "Cache-Control": "no-store" });
          return res.end();
        }
        const project = path.match(/^\/api\/projects\/([^/]{1,256})\/icon$/);
        if (project && req.method === "GET" && options.projectIcon) {
          const icon = await options.projectIcon(decodeURIComponent(project[1]));
          if (!icon) return json(res, 404, { message: "Project not found" });
          // A repository's own SVG: opened as a page, it may run and load nothing.
          res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
          return sendTagged(req, res, icon, "private, max-age=600, stale-while-revalidate=86400");
        }
        const job = path.match(/^\/api\/jobs\/([\w-]{1,64})\/(report|stop)$/);
        if (job && job[2] === "report" && req.method === "GET") {
          const detail = options.report?.(job[1]);
          return detail ? json(res, 200, detail) : json(res, 404, { message: "Run not found" });
        }
        if (job && job[2] === "stop" && req.method === "POST") {
          return await apply({ type: "job-stop", jobId: job[1] });
        }
        if ((pin || path === "/api/epic-pins") && req.method === "POST" && epicPins) {
          const change = epicPinSchema.parse(pin ?? await body(req));
          if ("import" in change) epicPins.importEpicPins(change.import);
          else epicPins.setEpicPin(change.id, change.pinned);
          // SQLite's data_version only reports writes from other connections.
          stream.notify();
          return json(res, 200, { pinnedEpics: epicPins.pinnedEpics() });
        }
        const session = path.match(/^\/api\/session-tickets\/([\w-]{1,64})\/dismiss$/);
        if (session && req.method === "POST") {
          return await apply({ type: "session-dismiss", taskId: session[1] });
        }
        if (path === "/api/triage/run" && req.method === "POST") {
          return await apply({ type: "triage-run" });
        }
        // The scheduler owns workspace/project allowlists; this boundary shapes record IDs and errors.
        const record = path.match(/^\/api\/(tickets|epics)\/(\w[\w-]{0,63})$/);
        if (record && req.method === "GET" && (record[1] === "epics" || boundedTicketKeyPattern.test(record[2]))) {
          const epic = record[1] === "epics", noun = epic ? "Epic" : "Ticket";
          const result = await control(epic ? { type: "epic", id: record[2] } : { type: "ticket", key: record[2].toUpperCase() });
          const data = result.data as { id?: string; notFound?: boolean } | undefined;
          // A ticket opened outside Sessions still needs its own source links. Use
          // the same cached, filtered rows the Sessions list would receive.
          if (!result.code && !epic && data?.id) {
            const status = options.readState().status as { sessionTickets?: ReturnType<typeof import("./session-tickets.ts").sessionTicketStatus> } | undefined;
            const session = status?.sessionTickets?.rows.find(row => row.taskId === data.id);
            if (session) return json(res, 200, { ...data, sessionSources: session.sources });
          }
          return json(res, result.code === 0 ? 200 : data?.notFound ? 404 : 502, result.code === 0 ? data : { message: data?.notFound ? `${noun} not found` : `Could not read the ${epic ? "Epic" : "ticket"}` });
        }
        // `run` forces a pass for this report alone, past the same limits as Triage now; the others are the owner's decisions.
        const report = path.match(/^\/api\/triage\/reports\/([\w-]{1,64})\/(\w+)$/);
        const action = report?.[2];
        if (report && req.method === "POST" && (action === "run" || action === "retry" || action === "close" || action === "promote")) {
          const { override, confirmation, reason } = z.object({
            override: z.boolean().optional(), reason: z.enum(closeReasons).optional(),
            confirmation: z.object({ targetId: z.string().regex(/^\w[\w-]{0,63}$/), version: z.number().int().positive() }).optional(),
          }).parse(await body(req));
          const ticketId = report[1];
          return await apply(action === "run" ? { type: "triage-run", ticketId } : {
            type: "triage-report", ticketId, action,
            ...action === "close" && confirmation ? { confirmation }
              : action === "close" && reason ? { reason }
              : override ? { override: true } : {},
          });
        }
        const plan = path.match(/^\/api\/plans\/([\w-]{1,64})\/cancel$/);
        if (plan && req.method === "POST") {
          return await apply({ type: "plan-cancel", planId: plan[1] });
        }
        const planDismiss = path.match(/^\/api\/plans\/(\w[\w-]{0,63})\/dismiss$/);
        if (planDismiss && req.method === "POST") {
          const { taskId } = z.object({ taskId: z.string().regex(/^\w[\w-]{0,63}$/) }).strict().parse(await body(req));
          return await apply({ type: "plan-dismiss", planId: planDismiss[1], taskId });
        }
        if (path === "/api/plans/order" && req.method === "POST") {
          const { ids } = z.object({ ids: z.array(z.string().regex(/^\w[\w-]{0,63}$/)).min(1).max(200) }).strict().parse(await body(req));
          return await apply({ type: "plan-order", planIds: ids });
        }
        const limits = path.match(/^\/api\/plans\/([\w-]{1,64})\/overrides$/);
        if (limits && req.method === "POST") {
          const { overrideLimits } = z.object({ overrideLimits: overrideLimitsSchema }).strict().parse(await body(req));
          return await apply({ type: "plan-override", planId: limits[1], overrideLimits: overrideLimits || [] });
        }
        const planProvider = path.match(/^\/api\/plans\/(\w[\w-]{0,63})\/provider$/);
        if (planProvider && req.method === "POST") {
          const { provider, model } = z.object({
            model: z.string().regex(/^[a-z][a-z0-9-]*$/).default("auto"),
            provider: z.union([z.literal("auto"), dispatchProviderSchema]).optional(),
          }).strict().refine(input => !input.provider || input.provider === "auto" || input.model === "auto", "A provider choice requires automatic model selection").parse(await body(req));
          return await apply({
            type: "plan-provider", planId: planProvider[1],
            ...(model !== "auto" && { model }),
            ...(provider && provider !== "auto" && { provider }),
          });
        }
        if (path === "/api/cowtail/test" && req.method === "POST") {
          const result = await run(["cowtail-test"]);
          return json(res, result.code ? 502 : 200, result.data);
        }
        if ((path === "/api/models" || path === "/api/sources") && req.method === "GET") {
          const result = await control({ type: "health", catalog: path === "/api/models" ? "model-catalog" : "sources" });
          return json(res, result.code ? 503 : 200, result.data);
        }
        if (
          toggle !== undefined || (path === "/api/config" && req.method === "POST") ||
          (Object.hasOwn(toggles, path) && req.method === "POST")
        ) {
          const input = toggle ? { enabled: toggle.enabled } : await body(req);
          if (settingsBusy)
            return json(res, 409, {
              message: "Another settings change is being saved. Try again.",
            });
          settingsBusy = true;
          try {
            const native = path === "/api/config" && input && typeof input === "object" && Object.hasOwn(input, "native")
              ? z.strictObject({ native: screenRequest }).parse(input) : undefined;
            const draft = native && await settingsDraft(native.native, readState, catalog);
            if (native && !draft) return json(res, 409, { message: "Settings changed. Review your draft before reloading." });
            const result =
              path === "/api/config"
                ? await run(["config-save"], draft?.payload ?? input)
                : await run([
                    toggles[toggle?.path ?? path][
                      z.object({ enabled: z.boolean() }).strict().parse(input)
                        .enabled
                        ? 1
                        : 0
                    ],
                  ]);
            return json(
              res,
              result.code ? 409 : 200,
              native ? (result.code ? { message: "Could not save settings. Check the fields and reload if settings changed." } : { ok: true }) :
              result.code ? result.data : { ok: true, config: path === "/api/config" ? result.data : undefined },
            );
          } finally {
            settingsBusy = false;
          }
        }
        if (path === "/api/cleanup" && req.method === "GET") {
          const input = cleanupRequestSchema.parse({ type: "inventory", ...query.has("refresh") ? { refresh: z.enum(["true", "false"]).parse(query.get("refresh")) === "true" } : {}, offset: Number(query.get("offset") ?? 0), limit: Number(query.get("limit") ?? 50), ...Object.fromEntries(["query", "repository", "ownership", "state", "view", "sort", "inspectionId"].filter(k => query.has(k)).map(k => [k, query.get(k)])) });
          if (input.type !== "inventory") throw new Error("Invalid inventory");
          const result = await cleanupRead(input);
          if (!result.code && query.get("actions") === "0" && result.data && typeof result.data === "object") {
            const { actions, ...page } = result.data as Record<string, unknown>;
            return json(res, 200, page);
          }
          return json(res, result.code ? 503 : 200, result.data);
        }
        if (path === "/api/cleanup/cancel" && req.method === "POST") {
          const { inspectionId } = z.object({ inspectionId: z.uuid() }).strict().parse(await body(req));
          return await apply({ type: "cleanup-cancel", inspectionId });
        }
        if ((path === "/api/cleanup/inspect" || path === "/api/cleanup/review") && req.method === "POST") {
          const input = cleanupRequestSchema.parse({ ...z.record(z.string(), z.unknown()).parse(await body(req)), type: path.endsWith("review") ? "review" : "inspect" });
          return await apply({ type: "cleanup", input });
        }
        const reconcilePath = path.match(/^\/api\/tickets\/([^/]+)\/reconcile$/)?.[1] ?? "";
        const reconcileKey = boundedTicketKeyPattern.test(reconcilePath) ? reconcilePath : undefined;
        const isNativeAction = path === "/api/native/action";
        if ((path === "/api/dispatch" || reconcileKey || path === "/api/cleanup/actions" || isNativeAction) && req.method === "POST") {
          const id = requestId.parse(req.headers["idempotency-key"]);
          const payload = await body(req);
          // The session could have expired or been revoked while receiving the body.
          if (isNativeAction && !await auth.requireSession(req, res)) return;
          const native = isNativeAction ? nativeAction(payload, id, auth.operator(req)) : undefined;
          if (native?.status !== undefined) return json(res, native.status, native.data);
          const input = native?.stop ?? (path === "/api/cleanup/actions"
            ? cleanupRequestSchema.parse({ ...z.record(z.string(), z.unknown()).parse(payload), id })
            : dispatchSchema.parse(reconcileKey ? { ...z.record(z.string(), z.unknown()).parse(payload), ticket: reconcileKey, reconcile: true } : native ? native.dispatch : payload));
          const cleanup = "type" in input && input.type !== "job-stop";
          if (cleanup && !["retry", "remove", "force"].includes(input.type)) return json(res, 400, { message: "Expected a cleanup action" });
          const previous = readOperation(dataDir, id);
          if (previous) {
            if (JSON.stringify(previous.input) !== JSON.stringify(input))
              return json(res, 409, {
                message: "Request ID already belongs to another operation",
              });
            return json(res, 200, previous);
          }
          const operation: Operation = {
            id,
            input,
            state: "running",
            createdAt: new Date(now()).toISOString(),
          };
          const dispatch = !("type" in input);
          const revision = dispatch && input.ticket ? options.ticketKeyRevision?.() : undefined;
          if (dispatch && revision && input.ticketKeyRevision !== revision) {
            operation.state = "done";
            operation.result = { code: 1, data: { reason: "ticket-keys-changed", notLaunched: true, message: "Ticket numbers changed. Reload Forge and select the ticket again." } };
            saveOperation(dataDir, operation);
            return json(res, 202, operation);
          }
          saveOperation(dataDir, operation, true);
          const started = control(dispatch ? webDispatch(input, id)
            : input.type === "job-stop" ? input : { type: "cleanup", operator: auth.operator(req), input });
          const finish = (result: Result) => {
            const current = readOperation(dataDir, id) ?? operation;
            // A lost control response can precede the scheduler's eventual result. Never overwrite that result.
            if (current.command) {
              if (current.state === "running" && result.data?.uncertain) saveOperation(dataDir, { ...current, state: "uncertain", result });
              return;
            }
            saveOperation(dataDir, { ...current, state: cleanup ? cleanupOperationState(result) : result.data?.uncertain ? "uncertain" : "done", result });
          };
          void started.then(finish).catch(() => finish({ code: 1, data: {
            uncertain: true, message: "Operation response was lost. Inspect its result before submitting another request.",
          } }));
          return json(res, 202, operation);
        }
        if (path.startsWith("/api/operations/") && req.method === "GET") {
          const operation = readOperation(dataDir, requestId.parse(path.slice("/api/operations/".length)));
          return operation
            ? json(res, 200, operation)
            : json(res, 404, { message: "Dispatch request not found" });
        }
        return json(res, 404, { message: "Not found" });
      }
      if (req.method !== "GET")
        return json(res, 405, { message: "Method not allowed" });
      if (!serveStatic(req, res, path)) return json(res, 404, { message: "Not found" });
    } catch (error) {
      json(
        res,
        error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 503,
        {
          message:
            error instanceof z.ZodError
              ? error.issues
                  .map((i) => `${i.path.join(".")}: ${i.message}`)
                  .join("; ")
              : error instanceof SyntaxError
                ? "Invalid JSON"
                : "Request could not be completed. Check the Forge log.",
        },
      );
    }
  }));
  server.requestTimeout = 0; // event streams stay open; headersTimeout still bounds slow clients
  server.on("close", stream.close);
  server.headersTimeout = 15_000;
  server.maxConnections = 100;
  return server;
}
